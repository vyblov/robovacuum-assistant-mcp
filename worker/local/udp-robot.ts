// The simulated robot of the tests (test/fake-robot.ts) behind the local protocol, on this computer only.
// It packs and unpacks by itself, without robot.ts, so that a mistake there does not hide itself.
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import type { PropRef, PropSet } from "../src/session.ts";
import { FakeRobot } from "../test/fake-robot.ts";

export const TOKEN = "00112233445566778899aabbccddeeff";
const md5 = (b: Buffer) => createHash("md5").update(b).digest();
const LOCAL_CODES: Record<number, number> = { [-704040003]: -4003, [-704042011]: -4004 };

type Request = { id: number } & (
  | { method: "action"; params: { siid: number; aiid: number; in: unknown[] } }
  | { method: "get_properties"; params: PropRef[] }
  | { method: "set_properties"; params: PropSet[] }
);

export class UdpRobot {
  robot = new FakeRobot();
  /** Every request that was understood: "get 2.2 3.1", "set 2.4", "action 2.1". */
  seen: string[] = [];
  hellos = 0;
  /** Which hellos get lost. */
  deaf: (n: number) => boolean = () => false;
  /** Off, or at another address. */
  away = false;
  /** What becomes of a request. drop: it never came. mute: the robot does it, and the answer is lost. Or the code of an error. */
  fate: (what: string, n: number) => "answer" | "drop" | "mute" | { error: number } = () => "answer";
  delayMs = 0;
  /** An answer longer than this is not sent, as on the real robot. */
  maxAnswer = 1300;
  /** Requests that came while another one was in work: the real robot stays silent then. */
  collisions = 0;
  token = TOKEN;
  /** Off: the checksum of every answer is wrong, as from somebody who does not have the key. */
  signs = true;
  private busy = false;
  private readonly ids = new Set<number>();
  private socket: Socket | null = null;
  port = 0;

  async open(port = 0, address = "127.0.0.1"): Promise<this> {
    const s = (this.socket = createSocket("udp4"));
    s.on("message", (m, from) => void this.got(m, (b) => s.send(b, from.port, from.address)).catch((e) => console.error(e)));
    await new Promise<void>((ok, no) => s.once("error", no).bind(port, address, ok));
    this.port = s.address().port;
    return this;
  }

  close(): Promise<void> {
    return new Promise((ok) => (this.socket ? this.socket.close(() => ok()) : ok()));
  }

  private head(length: number): Buffer {
    const h = Buffer.alloc(32, 0);
    h.write("2131", 0, "hex");
    h.writeUInt16BE(length, 2);
    h.writeUInt32BE(Number(this.robot.did), 8);
    h.writeUInt32BE(777, 12);
    return h;
  }

  private keys(): [Buffer, Buffer] {
    const token = Buffer.from(this.token, "hex");
    const key = md5(token);
    return [key, md5(Buffer.concat([key, token]))];
  }

  private async got(m: Buffer, reply: (b: Buffer) => void): Promise<void> {
    if (this.away) return;
    if (m.length === 32 && m.subarray(4).every((x) => x === 0xff)) {
      if (this.deaf(++this.hellos)) return;
      return reply(Buffer.concat([this.head(32).subarray(0, 16), Buffer.alloc(16, 0)]));
    }
    const token = Buffer.from(this.token, "hex");
    const sum = md5(Buffer.concat([m.subarray(0, 16), token, m.subarray(32)]));
    if (!sum.equals(m.subarray(16, 32))) return; // another key: silence
    if (m.readUInt32BE(8) !== Number(this.robot.did) || Math.abs(m.readUInt32BE(12) - 777) > 30 || m.readUInt16BE(2) !== m.length) throw new Error("a wrong head");
    const [key, iv] = this.keys();
    const d = createDecipheriv("aes-128-cbc", key, iv);
    const text = Buffer.concat([d.update(m.subarray(32)), d.final()]).toString("utf8");
    if (!text.endsWith("\0")) throw new Error("no zero at the end");
    const r = JSON.parse(text.slice(0, -1)) as Request;
    if (this.ids.has(r.id)) return; // the real one ignores a number it has seen lately
    this.ids.add(r.id);
    const names = (list: PropRef[]) => list.map((p) => `${p.siid}.${p.piid}`).join(" ");
    const what = r.method === "action" ? `action ${r.params.siid}.${r.params.aiid}` : r.method === "get_properties" ? `get ${names(r.params)}` : `set ${names(r.params)}`;
    this.seen.push(what);
    if (this.busy) return void this.collisions++;
    const fate = this.fate(what, this.seen.filter((x) => x === what).length);
    if (fate === "drop") return;
    this.busy = true;
    if (this.delayMs) await new Promise((ok) => setTimeout(ok, this.delayMs));
    const body = typeof fate === "object" ? { error: { code: fate.error, message: "x" } } : { result: await this.answer(r) };
    this.busy = false;
    if (fate === "mute") return;
    const c = createCipheriv("aes-128-cbc", key, iv);
    const packed = Buffer.concat([c.update(JSON.stringify({ id: r.id, ...body, exe_time: 1 })), c.final()]);
    if (packed.length + 32 > this.maxAnswer) return;
    const head = this.head(32 + packed.length);
    md5(Buffer.concat([head.subarray(0, 16), token, packed])).copy(head, 16);
    if (!this.signs) head[16]! ^= 1;
    reply(Buffer.concat([head, packed]));
  }

  /** As the real one: its own did in every entry, and its own codes. */
  private async answer({ method, params }: Request): Promise<unknown> {
    const own = <T extends { code: number }>(r: T) => ({ did: this.robot.did, ...r, code: LOCAL_CODES[r.code] ?? r.code });
    if (method === "action") return own(await this.robot.action(params.siid, params.aiid, params.in));
    const got = method === "get_properties" ? await this.robot.getProps(params) : await this.robot.setProps(params);
    return got.map(({ siid, piid, code, value }) => own({ siid, piid, code, ...(value === undefined ? {} : { value }) })).reverse();
  }
}
