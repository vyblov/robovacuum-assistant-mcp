// Talks to the robot directly in the home network: Xiaomi's local protocol (miIO) over UDP port 54321.
//
// A Worker cannot send UDP, so this part runs in Node.js. Two use it: local/server.ts gives it to the Worker as
// the binding ROBOT (HomeClient in src/session.ts calls it), and scripts/connection.ts tests with it whether the
// robot answers. Its answers carry the codes of Xiaomi's cloud, so the rest of the program does not have to know
// which way a command went.
//
// A packet: 32 bytes of head, then JSON encrypted with AES-128-CBC. The key is MD5(token), the first block
// MD5(key + token); the token is the robot's own key, which the cloud tells at the login. A head alone, filled
// with FF, is a "hello": it needs no key, and the robot answers with its id and its clock, which every other
// packet has to carry. (Learned from the descriptions of OpenMiHome and python-miio.)
//
// What this file has to take care of:
// - The robot answers one request at a time; asked for more at once it stays silent. So there is one queue.
// - It also stays silent, without an error, when an answer would be too long. So reads are split.
// - It may obey a command and not confirm it. So a start is sent once and never repeated here: startClean in
//   src/vacuum.ts looks at the robot first. Only what does no harm twice is repeated.
// - Its Wi-Fi does not like many questions: an X20 Max that was asked every second or more often dropped out of the
//   network for up to 40 seconds now and then; asked every 5 seconds, it did not. The panel asks every 15.
// - It was gone for longer too: in the quarter of an hour after a clean, on the dock and asked every 30 seconds, again
//   and again, once for almost 8 minutes. Why is not known. The check every 5 minutes simply tries again.
// - A stop must not wait, and a start that still waits here when a stop comes must not go out after it.
import { createCipheriv, createDecipheriv, createHash, randomInt } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { isIPv4 } from "node:net";
import { type ActionResult, MIOT, type PropRef, type PropSet, type PropValue, type RobotCall, type RobotReply } from "../src/session.ts";

/** `port`: another one only in tests. */
export type RobotAccess = { did: string; ip: string; token: string; port?: number };

/** Why this cannot be the robot's access data, or null. */
export function accessProblem(a: Partial<RobotAccess> | null | undefined): string | null {
  if (!a || !/^\d{1,19}$/.test(a.did ?? "")) return "the robot's id is missing";
  if (!isIPv4(a.ip ?? "")) return "the robot's address in the home network is missing";
  return /^[0-9a-f]{32}$/i.test(a.token ?? "") ? null : "the robot's key is missing";
}

/** The robot's own codes, said with those of Xiaomi's cloud. */
const PROPERTY_CODES: Record<number, number> = { [-4001]: MIOT.unreadable, [-4002]: MIOT.readOnly, [-4003]: MIOT.noProperty, [-4005]: MIOT.wrongValue };
const ACTION_CODES: Record<number, number> = { [-4003]: MIOT.noAction, [-4005]: MIOT.wrongInput, [-4006]: MIOT.wrongInput };
/** "user ack timeout": the robot's network part got the request, but the robot itself did not confirm it in time. */
const NO_ACK = -9999;

/** The robot is there, but gives no answer to what it is asked. The texts do not change, so the history says each once. */
export class SilentError extends Error {
  /** It has not answered for a while, or never, although it is there: the key may be an old one. */
  readonly key: boolean;
  constructor(key: boolean) {
    super(
      key
        ? "The robot is in the home network, but it does not answer with the saved key. After a reset or a new connection to Wi-Fi it has a new key: run the Xiaomi login again."
        : "The robot is in the home network, but it did not answer this time.",
    );
    this.key = key;
  }
}

const HELLO = Buffer.concat([Buffer.from("21310020", "hex"), Buffer.alloc(28, 0xff)]);
const md5 = (...parts: Buffer[]) => createHash("md5").update(Buffer.concat(parts)).digest();

/** Packs and unpacks messages for one token. */
export class Cipher {
  private readonly token: Buffer;
  private readonly key: Buffer;
  private readonly iv: Buffer;

  constructor(token: string) {
    this.token = Buffer.from(token, "hex");
    this.key = md5(this.token);
    this.iv = md5(this.key, this.token);
  }

  pack(did: string, stamp: number, message: unknown): Buffer {
    const c = createCipheriv("aes-128-cbc", this.key, this.iv);
    const body = Buffer.concat([c.update(`${JSON.stringify(message)}\0`), c.final()]);
    const head = Buffer.alloc(16);
    head.writeUInt16BE(0x2131, 0);
    head.writeUInt16BE(32 + body.length, 2);
    head.writeBigUInt64BE(BigInt(did), 4);
    head.writeUInt32BE(stamp >>> 0, 12);
    return Buffer.concat([head, md5(head, this.token, body), body]);
  }

  /** Null for anything that was not packed with this token. */
  unpack(packet: Buffer): unknown {
    const body = packet.subarray(32);
    if (!body.length || !md5(packet.subarray(0, 16), this.token, body).equals(packet.subarray(16, 32))) return null;
    try {
      const d = createDecipheriv("aes-128-cbc", this.key, this.iv);
      return JSON.parse(Buffer.concat([d.update(body), d.final()]).toString("utf8").replace(/\0+$/, ""));
    } catch {
      return null;
    }
  }
}

/** Milliseconds; tests use shorter ones. */
export type Times = {
  hello: number;
  read: number;
  /** All tries of one group of a read together. */
  readAll: number;
  set: number;
  halt: number;
  /** How long a command that is sent once may take to be confirmed. */
  once: number;
  /** A hello this old is asked for again. */
  clock: number;
  /** Between two searches for a robot that changed its address. Not much: after a restart of the router the first one finds nobody. */
  search: number;
  /** Between two packets of a search. */
  searchStep: number;
  /** What the running request still gets when a stop comes: the robot may lose a stop that comes while it answers. */
  grace: number;
  /** A start that has waited here this long is not wanted any more, for example because the computer was asleep. */
  late: number;
};
export const TIMES: Times = { hello: 1000, read: 2000, readAll: 8000, set: 3000, halt: 2500, once: 10_000, clock: 20_000, search: 60_000, searchStep: 5, grace: 300, late: 30_000 };

/** What came back. not_sent: no hello, so the robot never got it. overtaken: a stop came first. silent: it was sent. */
type Outcome = { result: unknown } | { error: number } | "not_sent" | "overtaken" | "silent";

/**
 * read, set: repeated until answered. halt (stop, pause, dock): goes first. once: anything that must not happen
 * twice. `starts`: sets the robot or the dock to work, so a stop that comes first cancels it.
 */
type Job = {
  kind: "read" | "set" | "halt" | "once";
  starts: boolean;
  method: string;
  params: unknown;
  tries: number;
  /** Has a packet of this job left? */
  sent: boolean;
  overtaken: boolean;
  /** A stop that cut in on a request without an answer: the robot may be busy with that one and lose this packet. */
  cutIn: boolean;
  atMs: number;
  /** Ends the present wait at once. */
  wake: (() => void) | null;
  answer: { result: unknown } | { error: number } | null;
  done: (o: Outcome) => void;
};

const same = (siid: number, aiid: number, list: string) => list.split(" ").includes(`${siid}.${aiid}`);
/** Stop, dock, pause, and stopping the washing (which is how a start is stopped before the robot leaves the dock). */
const HALTS = "2.2 2.3 2.7 2.31";
/** A second one of these changes nothing. */
const HALT_AGAIN = "2.2 2.3";
/** Whole home, vacuum only, rooms, resume, and what the dock does: emptying the dust, washing, drying. */
const STARTS = "2.1 2.4 2.5 2.6 2.8 2.16 2.18 2.19 2.20";
/** So many reads in a row without an answer, and the key is suspected. */
const SILENT_READS = 3;
/** The list of rooms (2.16) is long, and longer still with names that are not in Latin letters. */
const ALONE = "2.16";
/** An owner of an X20 Max got no answer to more than 8 at once; another robot took 12. */
const GROUP = 6;

export function groups<T extends PropRef>(props: T[]): T[][] {
  const out: T[][] = [];
  const rest = props.filter((p) => !same(p.siid, p.piid, ALONE));
  for (let i = 0; i < rest.length; i += GROUP) out.push(rest.slice(i, i + GROUP));
  for (const p of props) if (same(p.siid, p.piid, ALONE)) out.push([p]);
  return out;
}

export class Robot {
  /** Where the robot is now; a search may find it at another address than the saved one. */
  ip: string;
  readonly did: string;
  private readonly port: number;
  private readonly savedIp: string;
  private readonly cipher: Cipher;
  private readonly times: Times;
  private readonly log: (line: string) => void;
  private socket: Promise<Socket> | null = null;
  private closed = false;
  private queue: Job[] = [];
  private running: Job | null = null;
  /** The number of the next message; the robot ignores a number it has seen lately, so every try has a new one. */
  private id = randomInt(1, 1_000_000_000);
  /** Jobs by the numbers of their messages: a late answer to the first try counts too. */
  private readonly asked = new Map<number, Job>();
  /** The robot's clock: its seconds minus ours, and when it was read. */
  private clock: { offset: number; atMs: number } | null = null;
  private onHello: (() => void) | null = null;
  /** Reads in a row that got no answer although the robot was there. */
  private silent = SILENT_READS - 1;
  private searchedMs = -Infinity;
  /** When the last answer packed with the right key came. */
  private heardMs = -Infinity;
  private searching: Promise<void> | null = null;
  /** Who answered the search with the robot's id, and the number of the question that shows whether it has the key. */
  private readonly candidates = new Map<string, number>();

  constructor(access: RobotAccess, { times = {}, log = () => {} }: { times?: Partial<Times>; log?: (line: string) => void } = {}) {
    const problem = accessProblem(access);
    if (problem) throw new Error(problem);
    this.did = access.did;
    this.ip = this.savedIp = access.ip;
    this.port = access.port ?? 54321;
    this.cipher = new Cipher(access.token);
    this.times = { ...TIMES, ...times };
    this.log = log;
  }

  // ---- what the program asks for ----

  /** Every property that was asked for has an entry in the answer. All of them say "offline" when there is no robot. */
  async getProps(props: PropRef[]): Promise<PropValue[]> {
    const out: PropValue[] = [];
    for (const group of groups(props)) {
      const o = await this.add({ kind: "read", method: "get_properties", params: group.map(({ siid, piid }) => ({ did: this.did, siid, piid })), tries: 3 });
      if (o === "not_sent" || o === "overtaken") return props.map(({ siid, piid }) => ({ siid, piid, code: MIOT.offline }));
      if (o === "silent") throw new SilentError(this.silent >= SILENT_READS);
      if ("error" in o && !(o.error in PROPERTY_CODES)) throw new Error(`The robot refused to answer (code ${o.error}).`);
      out.push(...items(group, o, true));
    }
    return out;
  }

  async setProps(props: PropSet[]): Promise<PropValue[]> {
    const out: PropValue[] = [];
    for (const group of groups(props)) {
      const o = await this.add({ kind: "set", method: "set_properties", params: group.map(({ siid, piid, value }) => ({ did: this.did, siid, piid, value })), tries: 3 });
      if (o === "silent") throw new SilentError(this.silent >= SILENT_READS);
      out.push(...(typeof o === "string" ? group.map(({ siid, piid }) => ({ siid, piid, code: MIOT.offline })) : items(group, o, false)));
    }
    return out;
  }

  async action(siid: number, aiid: number, input: unknown[]): Promise<ActionResult> {
    const halt = same(siid, aiid, HALTS);
    const o = await this.add({
      kind: halt ? "halt" : "once",
      starts: same(siid, aiid, STARTS),
      method: "action",
      params: { did: this.did, siid, aiid, in: input },
      tries: same(siid, aiid, HALT_AGAIN) ? 4 : 1,
    });
    if (o === "not_sent") return { code: MIOT.offline };
    if (o === "overtaken") return { code: MIOT.overtaken };
    if (o === "silent") return { code: MIOT.unconfirmed };
    if ("error" in o) return { code: ACTION_CODES[o.error] ?? o.error };
    const r = (o.result ?? {}) as { code?: unknown; out?: unknown[] };
    // An answer without a code is no confirmation.
    const code = typeof r.code === "number" ? r.code : MIOT.unconfirmed;
    return { code: code === NO_ACK ? MIOT.unconfirmed : (ACTION_CODES[code] ?? code), out: r.out };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const job of this.queue.splice(0)) job.done("not_sent");
    this.running?.wake?.();
    this.onHello?.();
    const socket = await this.socket?.catch(() => null);
    if (socket) await new Promise<void>((ok) => socket.close(() => ok()));
  }

  // ---- one request at a time ----

  private add(what: Pick<Job, "kind" | "method" | "params" | "tries"> & { starts?: boolean }): Promise<Outcome> {
    return new Promise((done) => {
      if (this.closed) return done("not_sent");
      const job: Job = { starts: false, ...what, sent: false, overtaken: false, cutIn: false, atMs: Date.now(), wake: null, answer: null, done };
      if (job.kind !== "halt") this.queue.push(job);
      else {
        for (const w of this.queue.filter((x) => x.starts)) w.done("overtaken");
        this.queue = this.queue.filter((x) => !x.starts);
        // An older stop still goes out, but only once.
        for (const w of this.queue) if (w.kind === "halt") w.overtaken = true;
        // Behind an earlier stop, in front of everything else.
        this.queue.splice(this.queue.filter((x) => x.kind === "halt").length, 0, job);
        const now = this.running;
        if (now) {
          // A start that has not left yet stays here; what waits for its answer makes room for the stop.
          now.overtaken = true;
          // A pause is sent only once, so it waits longer for the robot to be free.
          const wait = job.tries > 1 ? this.times.grace : this.times.halt;
          setTimeout(() => {
            // Over by now, or already at its second turn after the stop.
            if (this.running !== now || !now.overtaken) return;
            job.cutIn = now.sent;
            now.wake?.();
          }, wait);
        }
      }
      if (!this.running) void this.work();
    });
  }

  private async work(): Promise<void> {
    for (let job = this.queue.shift(); job; job = this.queue.shift()) {
      this.running = job;
      let o: Outcome;
      try {
        o = await this.run(job);
      } catch (e) {
        // The socket: for example no network at all.
        if (!this.closed) this.log(`The robot: ${(e as Error).message}`);
        o = job.sent ? "silent" : "not_sent";
      }
      this.running = null;
      for (const [id, j] of this.asked) if (j === job) this.asked.delete(id);
      if (job.kind === "read" && typeof o !== "object") this.silent = o === "silent" ? this.silent + 1 : this.silent;
      if (o === "overtaken" && !job.starts && !this.closed) {
        // Only interrupted: its turn comes again after the stop.
        job.overtaken = false;
        this.queue.splice(this.queue.filter((x) => x.kind === "halt").length, 0, job);
        continue;
      }
      job.done(o);
      if (job.kind === "read" && (o === "not_sent" || (o === "silent" && this.silent >= SILENT_READS))) {
        // The others that wait would only find out the same, one after another.
        for (const w of this.queue.filter((x) => x.kind === "read")) w.done(o);
        this.queue = this.queue.filter((x) => x.kind !== "read");
      }
      // Also when somebody at a new address does not know the key: it may have been another device.
      if (o === "not_sent" || (o === "silent" && this.silent >= SILENT_READS && this.ip !== this.savedIp)) this.search();
    }
  }

  private async run(job: Job): Promise<Outcome> {
    const socket = await this.open();
    const wait = { read: this.times.read, set: this.times.set, halt: this.times.halt, once: this.times.once }[job.kind];
    const until = Date.now() + this.times.readAll;
    /** The last hello had no answer: the robot has gone since it was last heard. */
    let gone = false;
    // Next to a request that the robot is still busy with, the tries come sooner; so there are more, for the same time.
    const tries = job.cutIn && job.tries > 1 ? Math.ceil((job.tries * this.times.halt) / this.times.hello) : job.tries;
    // A command that is sent once gets three hellos, so that one lost packet does not keep it here.
    const hellos = Math.max(3, job.tries);
    let lost = 0;
    /** What has come by now; `receive` writes it. */
    const came = () => job.answer;
    const unsure = (a: { result: unknown } | { error: number }) => "error" in a && a.error === NO_ACK;
    const late = () => job.starts && Date.now() - job.atMs > this.times.late;
    for (let n = 0, packets = 0; packets < tries && !this.closed; n++) {
      if (n && job.kind === "read" && Date.now() >= until) break;
      // Before anything that is not only a look the robot has to be there now, not some seconds ago.
      const there = n === 0 && job.kind === "read" && this.clock && Date.now() - this.clock.atMs < this.times.clock;
      gone = !there && !(await this.hello(socket, job));
      if (gone) {
        if (++lost === hellos || (job.overtaken && job.kind !== "halt")) break;
        continue;
      }
      const early = came(); // to the packet before, while the hello was on its way
      if (early && !unsure(early)) break;
      job.answer = null;
      // The last look before the packet leaves. A stop itself goes out also when another one waits behind it.
      if (this.closed || late() || (job.overtaken && (job.kind !== "halt" || job.sent))) break;
      const id = this.id++;
      this.asked.set(id, job);
      packets++;
      job.sent = true;
      const packet = this.cipher.pack(this.did, Math.floor(Date.now() / 1000 + this.clock!.offset), { id, method: job.method, params: job.params });
      await this.send(socket, packet, this.ip);
      if (!came()) await this.pause(job, job.cutIn && packets < tries ? Math.min(wait, this.times.hello) : wait);
      const answer = came();
      if (answer && (!unsure(answer) || packets === tries)) break;
      job.answer = null;
      // A newer stop, pause or "to the dock" says what the robot has to do now: no second try of an older one.
      if (job.overtaken) break;
      if (job.kind === "read") this.clock = null;
    }
    const answer = came();
    if (answer) return unsure(answer) ? "silent" : answer;
    // A look and a setting do no harm twice, so they get another turn after the stop.
    if (job.overtaken && job.kind !== "halt" && (!job.sent || job.kind !== "once")) return "overtaken";
    // Whether a command arrived stays open. For the others "offline" is the whole truth.
    return job.sent && !(gone && (job.kind === "read" || job.kind === "set")) ? "silent" : "not_sent";
  }

  private pause(job: Job, ms: number): Promise<void> {
    return new Promise((ok) => {
      const end = () => {
        clearTimeout(timer);
        job.wake = null;
        ok();
      };
      const timer = setTimeout(end, ms);
      job.wake = end;
    });
  }

  /** Is the right robot there? Also reads its clock. A stop that comes meanwhile ends the wait. */
  private async hello(socket: Socket, job: Job): Promise<boolean> {
    this.clock = null as typeof this.clock; // the answer fills it while this function waits
    this.onHello = () => job.wake?.();
    await this.send(socket, HELLO, this.ip);
    // A robot that has been left alone for a while often misses the first one.
    const again = setInterval(() => void this.send(socket, HELLO, this.ip), this.times.hello * 0.4);
    if (!this.clock) await this.pause(job, this.times.hello);
    clearInterval(again);
    this.onHello = null;
    return !!this.clock;
  }

  // ---- packets ----

  private open(): Promise<Socket> {
    return (this.socket ??= new Promise<Socket>((ok, no) => {
      const socket = createSocket("udp4");
      socket.on("message", (packet, from) => this.receive(packet, from));
      socket.once("error", (e) => {
        this.socket = null;
        no(e);
      });
      socket.bind(0, () => {
        // An error of a later packet must not end the program.
        socket.removeAllListeners("error").on("error", () => {});
        ok(socket);
      });
    }));
  }

  /** A packet that cannot be sent is a lost packet. */
  private send(socket: Socket, packet: Buffer, ip: string): Promise<void> {
    return new Promise((ok) => socket.send(packet, this.port, ip, () => ok()));
  }

  private receive(packet: Buffer, from: RemoteInfo): void {
    if (packet.length < 32 || packet.readUInt16BE(0) !== 0x2131) return;
    if (packet.length === 32) {
      // Only the low half: robots differ in what they put into the other one.
      if (packet.readUInt32BE(8) !== Number(BigInt(this.did) & 0xffffffffn)) return;
      const offset = packet.readUInt32BE(12) - Date.now() / 1000;
      if (from.address !== this.ip) return this.candidate(from.address, offset);
      this.clock = { offset, atMs: Date.now() };
      this.onHello?.();
      return;
    }
    const m = this.cipher.unpack(packet) as { id?: number; result?: unknown; error?: { code?: unknown } } | null;
    if (from.address !== this.ip) {
      if (m && this.searching && this.candidates.get(from.address) === m.id) this.moveTo(from.address);
      return;
    }
    const job = m && typeof m.id === "number" ? this.asked.get(m.id) : undefined;
    if (!m || !job) return;
    this.silent = 0;
    this.heardMs = Date.now();
    job.answer = m.error ? { error: typeof m.error.code === "number" ? m.error.code : NO_ACK } : { result: m.result };
    job.wake?.();
  }

  /**
   * The router may have given the robot another address: says hello to every address of the same small network
   * (/24), one by one, which also works from a container; a broadcast mostly does not leave it.
   */
  private search(): void {
    if (this.closed || this.searching || Date.now() - this.searchedMs < this.times.search) return;
    this.searchedMs = Date.now();
    this.candidates.clear();
    const from = this.ip;
    this.searching = (async () => {
      const socket = await this.open();
      const going = () => !this.closed && this.ip === from;
      for (let n = 1; n < 255 && going(); n++) {
        if (`${this.net}${n}` !== from) await this.send(socket, HELLO, `${this.net}${n}`);
        if (this.times.searchStep) await new Promise((ok) => setTimeout(ok, this.times.searchStep));
      }
      for (const until = Date.now() + this.times.hello; going() && Date.now() < until; ) await new Promise((ok) => setTimeout(ok, 20));
      // Nobody has the key. A robot that was connected to Wi-Fi anew has a new one: found, it can at least be told.
      // But the robot may be back at its old address by now.
      const [other] = this.candidates.keys();
      if (going() && other && this.heardMs < this.searchedMs) this.moveTo(other);
    })()
      .catch(() => {})
      .finally(() => (this.searching = null));
  }

  /** Resolves when no search is running. */
  async searched(): Promise<void> {
    await this.searching;
  }

  /** The first three numbers of the saved address. */
  private get net(): string {
    return this.savedIp.slice(0, this.savedIp.lastIndexOf(".") + 1);
  }

  /** Anybody can answer a hello with the robot's id. So this one is asked for something that needs the key. */
  private candidate(ip: string, offset: number): void {
    if (!this.searching || this.candidates.has(ip) || !ip.startsWith(this.net)) return;
    const id = this.id++;
    this.candidates.set(ip, id);
    const message = { id, method: "get_properties", params: [{ did: this.did, siid: 2, piid: 2 }] };
    void this.open().then((socket) => this.send(socket, this.cipher.pack(this.did, Math.floor(Date.now() / 1000 + offset), message), ip), () => {});
  }

  private moveTo(ip: string): void {
    this.ip = ip;
    this.clock = null;
    this.log(`The robot has a new address in the home network: ${ip}. Give it a fixed one in the settings of your router, so that the program does not have to search for it.`);
  }
}

/** One entry for each property asked for: the robot answers in its own order and may leave one out. */
function items(asked: PropRef[], o: { result: unknown } | { error: number }, read: boolean): PropValue[] {
  const list = "error" in o || !Array.isArray(o.result) ? [] : (o.result as PropValue[]);
  const missing = "error" in o ? (PROPERTY_CODES[o.error] ?? o.error) : MIOT.unconfirmed;
  return asked.map(({ siid, piid }) => {
    const r = list.find((x) => Number(x?.siid) === siid && Number(x?.piid) === piid);
    if (!r || typeof r.code !== "number") return { siid, piid, code: missing };
    return { siid, piid, code: PROPERTY_CODES[r.code] ?? r.code, ...(read && r.code === 0 ? { value: r.value } : {}) };
  });
}

/** Never throws: an error in a function binding would reach the Worker as a page with the paths of this computer. */
export async function answerCall(robot: Robot, call: RobotCall): Promise<RobotReply> {
  try {
    if (call.do === "get") return { ok: true, value: await robot.getProps(call.props) };
    if (call.do === "set") return { ok: true, value: await robot.setProps(call.props) };
    return { ok: true, value: await robot.action(call.siid, call.aiid, call.input) };
  } catch (e) {
    return { ok: false, error: (e as Error).message, key: e instanceof SilentError && e.key };
  }
}
