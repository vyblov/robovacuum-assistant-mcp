// The simulated robot of the tests and of the demo (npm run demo).
import { type ActionResult, type Download, MIOT, type MiotClient, type PropRef, type PropSet, type PropValue } from "../src/session.ts";

const STATUS_FOR_MODE: Record<number, number> = { 1: 4, 2: 17, 3: 16, 4: 4 };

/** In-memory X20 Max that answers MIoT calls like the real one (as far as public sources tell). */
export class FakeRobot implements MiotClient {
  did = "123456789";
  model = "xiaomi.vacuum.d109gl";
  status = 9;
  mode = 3;
  suction = 2;
  water = 2;
  passes = 1;
  carpetAvoidance = false;
  carpetMethod = 0;
  /** Percent and hours left by service id; a missing entry is a property the robot does not report. */
  consumables: Record<number, [number?, number?]> = { 9: [80, 120], 12: [70, 210], 13: [60, 120], 14: [50, 75], 18: [40], 19: [30, 40] };
  /** Properties ("2.21") whose writes are acknowledged but change nothing. */
  ignoreSet = new Set<string>();
  battery = 100;
  faults: number[] = [];
  /** 2.66 as the robot sends it; overrides `faults` when set. */
  faultIdsRaw: unknown = undefined;
  lastFault = 0;
  /** Last job: area in 0.01 m² and duration in s (2.6 / 2.7). */
  area = 4500;
  cleanS = 2700;
  dnd = false;
  /** Calls that throw once, e.g. "setProps", "action 2.1", "getProps". */
  throwOnce = new Set<string>();
  /** Properties ("2.9") that answer with an item error until removed. */
  failProps = new Set<string>();
  /** Item code for every property write; non-zero = the robot refuses the write. */
  setCode = 0;
  /** Properties ("2.9") whose writes the robot refuses with -4001, whatever setCode says. */
  refuseSet = new Set<string>();
  /** Actions ("2.18") the robot refuses with -4001. */
  refuseActions = new Set<string>();
  /** Actions the robot carries out although the cloud answers with this code, or with no answer at all ("throw"). */
  unclearActions = new Map<string, number | "throw">();
  rooms: { id: number; name: string }[] = [
    { id: 3, name: "" },
    { id: 5, name: "" },
    { id: 7, name: "" },
  ];
  mapUid = 77;
  cleaningConfig = "{}";
  schedule = '{"id":[1],"on":[1],"week":[127],"time":[2560]}';
  offline = false;
  /** The next N start commands are acknowledged by the cloud but the robot ignores them. */
  ignoreStarts = 0;
  /** The next N commands to stop, pause or dock are acknowledged, and the robot does not obey them. */
  ignoreHalts = 0;
  /** getProps calls after a command to stop, pause or dock that still show the old status. */
  haltLag = 0;
  /** Room ids are only executed when sent piid-tagged ([{piid:15,value:"3,5"}]). */
  roomsNeedTagged = false;
  /** getProps calls after an accepted start before the status changes. */
  wakeAfterPolls = 1;
  /**
   * What the robot shows after an accepted start, one step every `wakeAfterPolls` polls (default: the
   * mode's usual status). cleanMode: clean_mode in 2.40 for a room clean (per-room settings in Mi Home).
   */
  startSteps: { status: number; cleanMode?: number; faults?: number[] }[] | null = null;
  mapBlob: Uint8Array = new Uint8Array();
  mapModifiedMs: number | null = null;
  log: string[] = [];
  /** Every property asked for or written ("2.2"). */
  asked = new Set<string>();
  /** 2.16 as the robot sends it; overrides `rooms` when set. */
  roomsRaw: unknown = undefined;
  private pending: { steps: { status: number; config?: string; faults?: number[] }[]; polls: number } | null = null;

  private value(p: PropRef): unknown {
    const k = `${p.siid}.${p.piid}`;
    switch (k) {
      case "2.2":
        return this.status;
      case "2.3":
        return this.lastFault;
      case "2.4":
        return this.mode;
      case "2.9":
        return this.suction;
      case "2.10":
        return this.water;
      case "2.8":
        return this.passes;
      case "2.21":
        return this.carpetAvoidance;
      case "2.73":
        return this.carpetMethod;
      case "2.66":
        return this.faultIdsRaw !== undefined ? this.faultIdsRaw : JSON.stringify({ ts: 1, fault: this.faults.length ? this.faults : [0] });
      case "3.1":
        return this.battery;
      case "2.6":
        return this.area;
      case "2.7":
        return this.cleanS;
      case "2.40":
        return this.cleaningConfig;
      case "11.3":
        return this.dnd;
      case "2.19":
        return this.schedule;
      case "2.16":
        return this.roomsRaw !== undefined ? this.roomsRaw : JSON.stringify({ rooms: this.rooms, map_uid: this.mapUid });
      case "10.1":
        return `1/${this.did}/0`;
      default:
        return this.consumables[p.siid]?.[p.piid - 1];
    }
  }

  private maybeThrow(key: string) {
    if (this.throwOnce.delete(key)) throw new Error(`fake cloud failure (${key})`);
  }

  async getProps(props: PropRef[]): Promise<PropValue[]> {
    for (const p of props) this.asked.add(`${p.siid}.${p.piid}`);
    this.maybeThrow("getProps");
    if (this.pending && --this.pending.polls <= 0) {
      const step = this.pending.steps.shift()!;
      this.status = step.status;
      if (step.config) this.cleaningConfig = step.config;
      if (step.faults) this.faults = step.faults;
      this.pending = this.pending.steps.length ? { steps: this.pending.steps, polls: this.wakeAfterPolls } : null;
    }
    if (this.offline) return props.map((p) => ({ ...p, code: MIOT.offline }));
    return props.map((p) => {
      if (this.failProps.has(`${p.siid}.${p.piid}`)) return { ...p, code: -704040003 };
      const value = this.value(p);
      return value === undefined ? { ...p, code: -704040003 } : { ...p, code: 0, value };
    });
  }

  async setProps(props: PropSet[]): Promise<PropValue[]> {
    this.maybeThrow("setProps");
    if (this.offline) return props.map((p) => ({ siid: p.siid, piid: p.piid, code: MIOT.offline }));
    const code = (p: PropSet) => (this.refuseSet.has(`${p.siid}.${p.piid}`) ? -4001 : this.setCode);
    for (const p of props) {
      this.asked.add(`${p.siid}.${p.piid}`);
      this.log.push(`set ${p.siid}.${p.piid}=${JSON.stringify(p.value)}`);
      if (code(p) !== 0) continue;
      if (p.siid === 2 && p.piid === 4) this.mode = Number(p.value);
      if (p.siid === 2 && p.piid === 9) this.suction = Number(p.value);
      if (p.siid !== 2 || this.ignoreSet.has(`2.${p.piid}`)) continue;
      if (p.piid === 8) this.passes = Number(p.value);
      if (p.piid === 10) this.water = Number(p.value);
      if (p.piid === 21) this.carpetAvoidance = p.value as boolean;
      if (p.piid === 73) this.carpetMethod = Number(p.value);
    }
    return props.map((p) => ({ siid: p.siid, piid: p.piid, code: code(p) }));
  }

  private startLater(status: number, rooms?: number[]) {
    if (this.ignoreStarts > 0) {
      this.ignoreStarts--;
      return;
    }
    const steps = (this.startSteps ?? [{ status }]).map((st) => ({
      status: st.status,
      config: rooms ? JSON.stringify({ rooms, clean_mode: st.cleanMode ?? this.mode }) : undefined,
      faults: st.faults,
    }));
    this.pending = { steps, polls: this.wakeAfterPolls };
  }

  /** A start that the robot has already taken shows at the next look, whatever `wakeAfterPolls` was when it came. */
  wake() {
    if (this.pending) this.pending.polls = 1;
  }

  async action(siid: number, aiid: number, input: unknown[]): Promise<ActionResult> {
    this.log.push(`action ${siid}.${aiid} ${JSON.stringify(input)}`);
    const k = `${siid}.${aiid}`;
    this.maybeThrow(`action ${k}`);
    if (this.offline) return { code: MIOT.offline };
    if (this.refuseActions.has(k)) return { code: -4001 };
    const answer = this.unclearActions.get(k);
    if (["2.2", "2.3", "2.7"].includes(k) && this.ignoreHalts > 0) {
      this.ignoreHalts--;
      return { code: typeof answer === "number" ? answer : 0 };
    }
    if (["2.2", "2.3", "2.7", "2.31"].includes(k)) this.pending = null; // stopped before it set off
    // Stopped in a room the real one is idle (1), on its dock it goes on charging.
    const halted = { "2.2": [3, 4, 5, 6, 16, 17, 19, 20].includes(this.status) ? 1 : 2, "2.3": 6, "2.7": 5 }[k];
    if (halted !== undefined && this.haltLag > 0) {
      this.pending = { steps: [{ status: halted }], polls: this.haltLag + 1 };
      return { code: typeof answer === "number" ? answer : 0 };
    }
    if (k === "2.1") this.startLater(STATUS_FOR_MODE[this.mode]!);
    else if (k === "2.4") this.startLater(4);
    else if (k === "2.16") {
      const arg = input[0];
      const tagged = typeof arg === "object" && arg !== null;
      const ids = String(tagged ? (arg as { value: string }).value : arg)
        .split(",")
        .map(Number);
      if (!this.roomsNeedTagged || tagged) {
        this.startLater(STATUS_FOR_MODE[this.mode]!, ids);
      }
    } else if (halted !== undefined) this.status = halted;
    else if (k === "2.8") this.status = STATUS_FOR_MODE[this.mode]!;
    else if (k === "2.19") this.status = 7;
    else if (k === "2.20") this.status = 14;
    else if (k === "2.31" || k === "2.32") this.status = 9;
    else if (aiid === 1 && this.consumables[siid]) this.consumables[siid]![0] = 100;
    if (answer === "throw") throw new Error("Xiaomi cloud did not answer in 15 s");
    return { code: answer ?? 0 };
  }

  async call(path: string, body: unknown): Promise<any> {
    this.log.push(`call ${path} ${JSON.stringify(body)}`);
    if (path === "/v2/home/get_interim_file_url_pro") return { code: 0, result: { url: "https://map.example/blob" } };
    return { code: -1, message: "unknown" };
  }

  async download(): Promise<Download> {
    return { bytes: this.mapBlob, modifiedMs: this.mapModifiedMs };
  }

  /** The robot finishes and docks; the last-job area and duration change. */
  finish() {
    this.status = 2;
    this.cleaningConfig = "{}";
    this.area += 1000;
    this.cleanS += 600;
  }
}
