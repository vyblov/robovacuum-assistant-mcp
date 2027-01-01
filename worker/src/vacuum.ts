// MIoT ids of the Xiaomi Robot Vacuum X20 Max (xiaomi.vacuum.d109gl), labels and the operations built on them.
// The other supported models share these ids; models.ts knows what each of them lacks.
//
// Ids come from the official spec urn:miot-spec-v2:device:vacuum:0000A006:xiaomi-d109gl:2
// (https://home.miot-spec.com/spec/xiaomi.vacuum.d109gl). This is Xiaomi's own vacuum layout,
// not Dreame and not Roborock. Code 0 means that a command was *accepted*, not that the robot runs it,
// so every start is checked by reading the status afterwards.
import { hasAction, hasProp, isUnfamiliar, modelLabel, type ModelRow, needProfile, OTHER_STATUS, type Profile, SLEEPING, UNKNOWN_STATUS } from "./models.ts";
import { itemOk, MIOT, type MiotClient, miotErrorText, type PropRef, type PropValue } from "./session.ts";
import { AuthError, ReloginRequired } from "./xiaomi.ts";

export const P = {
  status: { siid: 2, piid: 2 },
  fault: { siid: 2, piid: 3 }, // last fault code; latches, may stay after the cause is fixed
  mode: { siid: 2, piid: 4 }, // sweep-mop-type: 1 vacuum, 2 mop, 3 vacuum+mop, 4 vacuum then mop
  sweepType: { siid: 2, piid: 5 },
  area: { siid: 2, piid: 6 }, // 0.01 m²
  time: { siid: 2, piid: 7 }, // seconds
  passes: { siid: 2, piid: 8 }, // clean-times: 1 to 3
  suction: { siid: 2, piid: 9 },
  water: { siid: 2, piid: 10 },
  mopInstalled: { siid: 2, piid: 11 },
  rooms: { siid: 2, piid: 16 }, // {"rooms":[{"id":N,"name":""}],"map_uid":N}
  schedule: { siid: 2, piid: 19 }, // order-clean, format not documented for this model
  carpetAvoidance: { siid: 2, piid: 21 }, // bool
  cleaningConfig: { siid: 2, piid: 40 }, // {"rooms":[8],"clean_mode":3} while a room clean runs
  faultIds: { siid: 2, piid: 66 }, // live faults: {"ts":..,"fault":[codes]}, [0] = none
  carpetMethod: { siid: 2, piid: 73 }, // 0 self-adaption, 1 avoid, 2 ignore, 3 span
  battery: { siid: 3, piid: 1 },
  dndActive: { siid: 11, piid: 3 },
  mapObject: { siid: 10, piid: 1 },
} as const satisfies Record<string, PropRef>;

export const A = {
  start: { siid: 2, aiid: 1 }, // start with the current mode (2.4)
  stop: { siid: 2, aiid: 2 },
  dock: { siid: 2, aiid: 3 },
  startVacuumOnly: { siid: 2, aiid: 4 },
  startMop: { siid: 2, aiid: 5 },
  startVacuumMop: { siid: 2, aiid: 6 },
  pause: { siid: 2, aiid: 7 },
  resume: { siid: 2, aiid: 8 },
  roomClean: { siid: 2, aiid: 16 }, // in: piid 15 = "id,id"
  emptyDust: { siid: 2, aiid: 18 }, // start-dust-arrest: the dock sucks the robot's dust bin into its bag; no input
  washMop: { siid: 2, aiid: 19 }, // start-mop-wash
  dryMop: { siid: 2, aiid: 20 }, // start-dry
  stopWash: { siid: 2, aiid: 31 }, // stop-mop-wash
  stopDry: { siid: 2, aiid: 32 }, // stop-dry
  locate: { siid: 6, aiid: 1 },
} as const;

export const ROOM_IDS_PIID = 15;

export const STATUS_TEXT: Record<number, string> = {
  1: "idle",
  2: "charging",
  3: "charging to finish the clean",
  4: "vacuuming",
  5: "paused",
  6: "going to the dock",
  7: "washing the mop on the dock",
  8: "manual control",
  9: "charged, on the dock",
  10: "mapping",
  11: "updating its firmware",
  12: "the dock is working",
  13: "going to charge",
  14: "the dock is working (washing or drying the mop)",
  15: "error",
  16: "vacuuming and mopping",
  17: "mopping",
  18: "mapping is paused",
  19: "going to charge in the middle of a clean",
  20: "going to wash the mop in the middle of a clean",
  21: "going to the dock while mapping",
  // Other models; the labels follow the names in their specifications.
  [OTHER_STATUS.StationAssistingCleaning!]: "the dock is helping with the clean",
  [OTHER_STATUS.StationAssistingCleaned!]: "the dock has helped with the clean",
  [OTHER_STATUS.GoChargeInStationAssistingCleaning!]: "going to charge while the dock helps with the clean",
  [OTHER_STATUS.SelfChecking!]: "checking itself",
  [OTHER_STATUS.Summoning!]: "going where it was called",
  [OTHER_STATUS.SweepSummoning!]: "cleaning where it was called",
  [OTHER_STATUS.Sleeping!]: "asleep",
  [OTHER_STATUS.Relocation!]: "finding out where it is",
};

export type CleanMode = 1 | 2 | 3 | 4;

export const MODE_TEXT: Record<number, string> = {
  1: "dry (vacuum only)",
  2: "mop only",
  3: "vacuum and mop",
  4: "vacuum first, then mop",
};

export const SUCTION_TEXT: Record<number, string> = { 1: "quiet", 2: "normal", 3: "strong", 4: "max" };
export const WATER_TEXT: Record<number, string> = { 0: "off", 1: "low", 2: "medium", 3: "high" };
const CARPET_METHOD_TEXT: Record<number, string> = { 0: "adapt", 1: "avoid", 2: "ignore", 3: "drive over" };

/**
 * Fault codes. No table exists for the X20 Max itself; these come from the closely related
 * Mijia M30 Pro (openHAB, checked against the Mi Home plugin) and the Homey X20 Max driver,
 * so the descriptions may be imprecise. The Worker logs every code it sees.
 */
export const FAULT_TEXT: Record<number, string> = {
  100025: "not enough water, refill the tank",
  210009: "could not get back to the dock",
  210013: "the dust bin is missing",
  210024: "no water in the robot's tank",
  210026: "the mop holder is missing",
  210030: "little or no water in the clean water tank",
  210040: "the washing tray is missing",
  210050: "the clean water tank is missing",
  210060: "the dirty water tank is full",
  210070: "the dirty water tank is missing",
  210080: "the dust bag is missing",
};

/** Codes that mean "no clean water", as far as public sources tell. 210030 is the main one. */
export const DEFAULT_WATER_CODES = [210030, 210050, 210024, 100025];

/** Statuses that mean a cleaning job is running (including mid-job charging, pause and mop washing). */
export const CLEANING = [3, 4, 5, 16, 17, 19, 20] as const;
/** The robot is moving over the floor: proof that a job really runs (pause is not). */
export const FLOOR = [3, 4, 16, 17, 19, 20] as const;
/** On the dock and not doing anything that a new command would interrupt. */
export const DOCKED_IDLE = [1, 2, 9] as const;
/** A new start would interrupt something: a running job, mop washing mid-job, remote control, mapping, an update. */
export const BUSY = [...CLEANING, 7, 8, 10, 11, 12, 18, 21] as const;
/** Mid-job or special work during which the Worker must not touch the robot's settings (14, drying, is fine). */
export const ACTIVE = [...CLEANING, 6, 7, 8, 10, 11, 12, 13, 18, 20, 21] as const;

export const isIn = (status: number | null, list: readonly number[]) => status !== null && list.includes(status);

export function faultText(code: number): string {
  return FAULT_TEXT[code] ? `${FAULT_TEXT[code]} (${code})` : `code ${code}`;
}

export function statusText(status: number | null): string {
  if (status === null) return "unknown";
  if (status >= UNKNOWN_STATUS) return `unknown state ${status - UNKNOWN_STATUS}`;
  return STATUS_TEXT[status] ?? `state ${status}`;
}

/**
 * Live fault list from 2.66: '{"ts":..,"fault":[210030]}' -> [210030]. Zero means none.
 * Also accepts a bare number, an array, or a "210030,210050" string, as some firmware sends.
 */
export function parseFaultIds(value: unknown): number[] | null {
  if (value === undefined || value === null || value === "") return null;
  const clean = (list: unknown[]) => list.map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (typeof value === "number") return value > 0 ? [value] : [];
  let v: unknown = value;
  if (typeof v === "string") {
    const s = v.trim();
    if (/^\[?[\d\s,]*\]?$/.test(s)) return clean(s.replace(/[[\]\s]/g, "").split(",").filter(Boolean));
    try {
      v = JSON.parse(s);
    } catch {
      return null;
    }
  }
  const list = Array.isArray(v) ? v : (v as { fault?: unknown })?.fault;
  if (typeof list === "number") return list > 0 ? [list] : [];
  if (typeof list === "string") return parseFaultIds(list);
  if (!Array.isArray(list)) return null;
  return clean(list);
}

export type RobotState = {
  status: number | null;
  mode: number | null;
  suction: number | null;
  water: number | null;
  battery: number | null;
  /** Live faults from 2.66; falls back to the latched 2.3 when 2.66 is unreadable. */
  faults: number[];
  /** True when `faults` came from the latched 2.3 instead of the live list. */
  faultsFromLatched: boolean;
  lastFault: number | null;
  /** Area and duration of the current or last job. */
  areaM2: number | null;
  cleaningS: number | null;
  cleaningMin: number | null;
  cleaningConfig: string | null;
  dndActive: boolean | null;
  scheduleRaw: string | null;
};

const STATE_PROPS: PropRef[] = [
  P.status,
  P.mode,
  P.suction,
  P.water,
  P.battery,
  P.faultIds,
  P.fault,
  P.area,
  P.time,
  P.cleaningConfig,
  P.dndActive,
  P.schedule,
];

export function num(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  return typeof v === "string" ? v : JSON.stringify(v);
}

export function valueOf(results: { siid: number; piid: number; code: number; value?: unknown }[], p: PropRef): unknown {
  const r = results.find((x) => Number(x.siid) === p.siid && Number(x.piid) === p.piid);
  return r && Number(r.code) === 0 ? r.value : undefined;
}

/** The robot cannot be reached: Xiaomi's cloud says so, or it does not answer in the home network. */
export class OfflineError extends Error {
  constructor() {
    super("The robot is offline: it cannot be reached.");
  }
}

/** Throws when the robot is unreachable for everything asked. */
function throwIfOffline(results: PropValue[]): void {
  // Properties the model does not have (-704040003) are answered without asking the robot.
  const asked = results.filter((r) => Number(r.code) !== MIOT.noProperty);
  if (asked.length > 0 && asked.every((r) => Number(r.code) === MIOT.offline)) {
    throw new OfflineError();
  }
}

export async function readState(client: MiotClient): Promise<RobotState> {
  const results = await client.getProps(STATE_PROPS);
  throwIfOffline(results);
  const live = parseFaultIds(valueOf(results, P.faultIds));
  const lastFault = num(valueOf(results, P.fault));
  const area = num(valueOf(results, P.area));
  const time = num(valueOf(results, P.time));
  const dnd = valueOf(results, P.dndActive);
  return {
    status: num(valueOf(results, P.status)),
    mode: num(valueOf(results, P.mode)),
    suction: num(valueOf(results, P.suction)),
    water: num(valueOf(results, P.water)),
    battery: num(valueOf(results, P.battery)),
    faults: live ?? (lastFault && lastFault > 0 ? [lastFault] : []),
    faultsFromLatched: live === null && !!lastFault && lastFault > 0,
    lastFault: lastFault && lastFault > 0 ? lastFault : null,
    areaM2: area === null ? null : Math.round(area) / 100,
    cleaningS: time,
    cleaningMin: time === null ? null : Math.round(time / 60),
    cleaningConfig: str(valueOf(results, P.cleaningConfig)),
    dndActive: dnd === undefined ? null : dnd === true || dnd === 1 || dnd === "true",
    scheduleRaw: str(valueOf(results, P.schedule)),
  };
}

/** Human summary of the robot state for the status tool. */
export function describeState(s: RobotState) {
  return {
    status: statusText(s.status),
    status_code: isUnfamiliar(s.status) ? null : s.status,
    battery_percent: s.battery,
    mode: s.mode === null ? null : (MODE_TEXT[s.mode] ?? `mode ${s.mode}`),
    suction: s.suction === null ? null : (SUCTION_TEXT[s.suction] ?? s.suction),
    water_level: s.water === null ? null : (WATER_TEXT[s.water] ?? s.water),
    faults: s.faults.map(faultText),
    faults_note: s.faultsFromLatched ? "the live list of faults could not be read; the last stored fault is shown" : undefined,
    do_not_disturb_now: s.dndActive,
    current_job: isIn(s.status, CLEANING) ? { area_m2: s.areaM2, minutes: s.cleaningMin, config: s.cleaningConfig } : null,
  };
}

// ---- settings a clean may change ----

/** Settings changed for one clean and put back after it. This is also the order in which they are written. */
export const SETTING_KEYS = ["carpetAvoidance", "carpetMethod", "mode", "suction", "water", "passes"] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];
export type SettingValue = number | boolean;
/** Known values only: a key is missing where the value is unknown or not concerned. */
export type SettingValues = Partial<Record<SettingKey, SettingValue>>;

/**
 * "Leave the carpets alone". The spec does not say which of the two properties the robot obeys, nor
 * whether they work in vacuum-only mode, so both are set. Not yet tried on a real robot.
 */
const CARPET_AVOID = { carpetAvoidance: true, carpetMethod: 1 } as const satisfies SettingValues;
const CARPET_KEYS = ["carpetAvoidance", "carpetMethod"] as const;
/**
 * Put back before the next clean too, when an earlier one left them changed. The mode is set for every
 * clean anyway, and a changed suction stays until the restore, as it always did.
 */
const PUT_BACK_FIRST = [...CARPET_KEYS, "water", "passes"] as const;

const SETTING_LABEL: Record<SettingKey, string> = {
  carpetAvoidance: "carpet avoidance",
  carpetMethod: "carpet method",
  mode: "mode",
  suction: "suction",
  water: "water level",
  passes: "number of passes",
};

function valueText(key: SettingKey, value: SettingValue): string {
  if (key === "carpetAvoidance") return Number(value) ? "on" : "off";
  const texts: Record<number, string> = { carpetMethod: CARPET_METHOD_TEXT, mode: MODE_TEXT, suction: SUCTION_TEXT, water: WATER_TEXT, passes: {} }[key];
  return texts[Number(value)] ?? String(value);
}

export const settingText = (key: SettingKey, value: SettingValue) => `${SETTING_LABEL[key]} "${valueText(key, value)}"`;

function settingValue(key: SettingKey, raw: unknown): SettingValue | null {
  if (key !== "carpetAvoidance") return num(raw);
  if (raw === true || raw === 1 || raw === "true" || raw === "1") return true;
  if (raw === false || raw === 0 || raw === "false" || raw === "0") return false;
  return null;
}

function pickSettings(results: PropValue[], keys: readonly SettingKey[]): SettingValues {
  const out: SettingValues = {};
  for (const k of keys) {
    const v = settingValue(k, valueOf(results, P[k]));
    if (v !== null) out[k] = v;
  }
  return out;
}

/** Current values; a setting the robot does not report is left out. */
export async function readSettings(client: MiotClient, keys: readonly SettingKey[]): Promise<SettingValues> {
  return keys.length ? pickSettings(await client.getProps(keys.map((k) => P[k])), keys) : {};
}

/** Writes the settings in one call and returns the item code of each: 0 or 1 is accepted (itemOk). One missing from the answer counts as accepted. */
export async function writeSettings(client: MiotClient, values: SettingValues): Promise<Partial<Record<SettingKey, number>>> {
  const keys = SETTING_KEYS.filter((k) => values[k] !== undefined);
  if (!keys.length) return {};
  const r = await client.setProps(keys.map((k) => ({ ...P[k], value: values[k] })));
  const codeOf = (p: PropRef) => Number(r.find((x) => Number(x.piid) === p.piid)?.code ?? 0); // all of them are in service 2
  return Object.fromEntries(keys.map((k) => [k, codeOf(P[k])]));
}

// ---- starting a clean ----

/** `carpets`: leave them alone in this clean. Rows saved in D1 by an older version have only mode, rooms and suction. */
export type StartRequest = { mode: CleanMode; rooms?: number[]; /** The map `rooms` belong to. */ mapUid?: string | null; suction?: number; water?: number; passes?: number; carpets?: "avoid" };

/** Area (m²) and duration (s) of the current or last job: they change when a job runs. */
export type JobMark = { area: number | null; timeS: number | null };

export type StartResult = {
  started: boolean;
  /** "started", "accepted" (sent, but the robot does not move yet), "failed", "busy", or "cancelled" (the owner stopped the robot meanwhile). */
  outcome: "started" | "accepted" | "failed" | "busy" | "cancelled";
  status: number | null;
  previousMode: number | null;
  modeChanged: boolean;
  /** Last-job area/duration before the command, to recognise later that a job ran. */
  markBefore: JobMark;
  /** True once a start command was accepted, or the robot got one and did not confirm it; false means nothing was sent that could run. */
  sent: boolean;
  detail: string;
  steps: string[];
  /** After the command the robot showed a status this program cannot judge, and no proof of a start. */
  unclear?: boolean;
  /** The robot or its dock took the command, but no start was seen: it is not sent again. */
  reacted?: boolean;
  /** The robot was on its way to the dock before the command: what the dock does next may belong to the clean before. */
  homeward?: boolean;
  /** The robot set off and was stopped at the robot or in Mi Home before it was seen on the floor. */
  ran?: boolean;
  /** Requested settings the clean runs without (the robot refused them or their old value did not read). */
  notApplied: string[];
  /** The robot took the start, but runs in another mode than asked: the status that shows that mode. */
  wrongMode?: number;
  /** The robot started and has left the floor since, while the program was still looking at its mode. */
  gone?: boolean;
};

export type Timing = {
  timeoutMs: number;
  pollMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Called right before the robot's settings are changed, so the old values can be restored even if a later step fails. */
  beforeChange?: (previous: SettingValues, next: SettingValues) => Promise<void>;
  /**
   * Settings an earlier clean changed that are not back yet, with what they were (`was`) and what the
   * Worker set (`set`): put back first where this clean does not ask for them, so they do not carry over.
   */
  leftovers?: Partial<Record<SettingKey, { was: SettingValue; set: SettingValue }>>;
  /** What the Worker had written before `set`: the robot still shows it when it refused `set`. */
  earlier?: SettingValues;
  /** The user asked for this start: a sleeping robot is no obstacle then. The cron never sets it. */
  allowSleeping?: boolean;
  /** Re-fire a start that left the robot paused without moving (status 5 is otherwise "busy"). */
  allowPaused?: boolean;
  /** Has the owner stopped the robot since this start began, or turned off the automation it belongs to? Asked before settings are written and right before every start command. */
  cancelled?: () => Promise<Cancelled | null>;
  /** Called when the first start command is about to go out; `cancelled` is asked once more after it. */
  sending?: () => Promise<void>;
  /** A stop came while a start command was on its way: sends that stop once more if it is needed, and returns what was sent. */
  stopAgain?: () => Promise<string | null>;
};

export type Cancelled = "stopped" | "off";
export const CANCELLED_TEXT: Record<Cancelled, string> = {
  stopped: "The start was cancelled: a stop command came while the program was sending the start and checking whether the robot had moved. The start will not be sent again.",
  off: "The start was cancelled: the automation was turned off. The start will not be sent again.",
};

/**
 * A stop that came after a start command had left. Nobody looks at the robot for this start any more: the one who sent
 * the stop does (seeHalt). `again`: the command that the program sent once more.
 */
export const recalledText = (again: string | null = null) =>
  `${CANCELLED_TEXT.stopped} ${again ? `The stop may have reached the robot before the start, so the program sent "${again}" after the start.` : "It had been sent already."} If the robot sets off all the same, say "stop" again.`;

/**
 * Floor statuses that match each mode. Any FLOOR status proves a start; another one only adds a
 * wrong-mode note. 3, 19 and 20 (mid-job trips to the dock) fit every mode.
 */
const FLOOR_FOR_MODE: Record<CleanMode, readonly number[]> = { 1: [4], 2: [17], 3: [16], 4: [4, 16, 17] };
const ANY_MODE_FLOOR = [3, 19, 20] as const;
/** The status that shows a mode known only from 2.40, for a robot that is still at the station. */
const STATUS_OF_MODE: Record<number, number> = { 1: 4, 2: 17, 3: 16, 4: 16 };

function roomsInConfig(config: unknown, rooms: number[]): boolean {
  let c: unknown = config;
  if (typeof c === "string") {
    try {
      c = JSON.parse(c);
    } catch {
      return false;
    }
  }
  const list = (c as { rooms?: unknown })?.rooms;
  return Array.isArray(list) && rooms.every((r) => list.map(Number).includes(r));
}

/** clean_mode in 2.40 when it is one of the known modes (assumed to use the same numbers as 2.4). */
function configMode(config: unknown): number | null {
  let c: unknown = config;
  if (typeof c === "string") {
    try {
      c = JSON.parse(c);
    } catch {
      return null;
    }
  }
  const m = num((c as { clean_mode?: unknown })?.clean_mode);
  return m !== null && MODE_TEXT[m] ? m : null;
}

/**
 * True when the last-job area/duration changed to a new non-zero value: a job ran meanwhile.
 * `timeCounts`: false when a fault explains a short duration (a refused job that only washed the mop).
 */
export function markChanged(before: JobMark | null, now: JobMark, timeCounts = true): boolean {
  if (!before) return false;
  const areaNew = before.area !== null && now.area !== null && now.area > 0 && now.area !== before.area;
  const timeNew = before.timeS !== null && now.timeS !== null && now.timeS > 0 && now.timeS !== before.timeS;
  return areaNew || (timeCounts && timeNew);
}

/** Station work a wet start begins with (pre-wash, mop washing): the robot reacted, but has not started yet. */
export const STATION_START = [7, 12, 14] as const;
/** On the way to the dock: after a start from the dock this means that somebody sent the robot home. */
export const HOMEWARD = [6, 13] as const;

/** What the robot showed before the command. faults: live faults (2.66), null when they did not read. */
type Before = { status: number | null; config: string | null; faults: number[] | null };

/**
 * ok: the job is under way. reacted: the robot took the command (ok, or station work), so it is not
 * sent again. faults: live faults after that station work that mean the start was refused (new ones, or
 * any once the robot is back in error or idle on the dock).
 * wrongMode: the mode the robot runs in instead of the requested one; `mode` when only 2.40 says so.
 */
type Check = { ok: boolean; reacted: boolean; /** Reacted with station work. */ station: boolean; /** A new unfamiliar status was seen. */ odd: boolean; /** The status read and the dock was not busy: a second command disturbs nothing. */ free: boolean; /** It drove off and was stopped or sent home before it was seen on the floor. */ ran: boolean; status: number | null; wrongMode: { text: string; status: number; mode?: number } | null; faults: number[]; /** See StartResult. */ gone?: boolean; /** The owner stopped the robot meanwhile, so the look ended. */ stopped?: boolean };

/** The floor status this mode should show; empty (no wrong-mode note) for a model whose specification has none. */
const expectedFloor = (p: Profile, mode: CleanMode) => FLOOR_FOR_MODE[mode].filter(p.hasStatus);

/** From a stop on only the one who sent it looks at the robot (seeHalt), so that the robot is not asked twice as often. */
const stopCame = async (t: Timing) => (await t.cancelled?.().catch(() => null)) === "stopped";

async function waitForStart(client: MiotClient, req: StartRequest, before: Before, mark: JobMark, t: Timing, untilMs: number, last: Check): Promise<Check> {
  const rooms = req.rooms ?? [];
  const expected = expectedFloor(needProfile(client.model), req.mode);
  const homeward = isIn(before.status, HOMEWARD);
  for (;;) {
    await t.sleep(Math.max(0, Math.min(t.pollMs, untilMs - t.now())));
    if (await stopCame(t)) return { ...last, stopped: true };
    const props = [P.status, P.faultIds, P.area, P.time, ...(rooms.length ? [P.cleaningConfig] : [])];
    let r: { siid: number; piid: number; code: number; value?: unknown }[];
    try {
      r = await client.getProps(props);
    } catch {
      // One failed poll says nothing about the robot: keep waiting.
      if (t.now() >= untilMs) return last;
      continue;
    }
    const status = num(valueOf(r, P.status));
    // Station work only counts if the robot was not already doing it before the command.
    const station = isIn(status, STATION_START) && status !== before.status;
    const moved = isIn(status, FLOOR);
    // 2.40 may still hold the last room clean, or be filled when the command is accepted: it is
    // proof only when it changed to the requested rooms and the robot also left its starting status.
    const config = rooms.length ? str(valueOf(r, P.cleaningConfig)) : null;
    const freshConfig = rooms.length > 0 && config !== before.config && roomsInConfig(config, rooms);
    const left = status !== null && status !== before.status && !isIn(status, DOCKED_IDLE) && status !== 15 && !isUnfamiliar(status);
    const roomsOk = freshConfig && left;
    const cm = freshConfig ? configMode(config) : null;
    let wrongMode: Check["wrongMode"] = null;
    if (moved && expected.length && !isIn(status, expected) && !isIn(status, ANY_MODE_FLOOR)) wrongMode = { text: statusText(status), status: status! };
    else if (cm !== null && cm !== req.mode && (moved || roomsOk)) wrongMode = { text: MODE_TEXT[cm]!, status: STATUS_OF_MODE[cm]!, mode: cm };
    const ok = moved || (roomsOk && !station);
    // Station work is how a start with the mop begins; for a dry whole-home start it is not a reaction to the command.
    // A new status this program cannot judge is not a proof of a start, but a second command could disturb the robot.
    const odd = last.odd || (isUnfamiliar(status) && status !== before.status && !(t.allowSleeping && status === SLEEPING));
    const stationStart = last.station || (station && (req.mode !== 1 || roomsOk));
    // A stop from Mi Home or the robot's own button: the last job is a new one, or the robot is on its way home.
    const area = num(valueOf(r, P.area));
    const newJob = markChanged(mark, { area: area === null ? null : Math.round(area) / 100, timeS: num(valueOf(r, P.time)) });
    const ran = status !== null && !moved && !isIn(status, STATION_START) && !isUnfamiliar(status) && (newJob || (isIn(status, HOMEWARD) && !homeward));
    // A new job without a readable status: the robot has set off, whatever it does now.
    const reacted = last.reacted || ok || odd || stationStart || ran || (status === null && newJob);
    // A live fault after station work: the start was refused (the watchdog reads station work the same way).
    // A fault listed before the command (or when that list did not read) may just not be cleared yet, e.g.
    // a refilled tank is checked during the pre-wash: it counts only once the station work is over and the
    // robot is back in error or idle on the dock with the fault still listed.
    // In an unfamiliar status a fault tells nothing: the clean may be running.
    const live = reacted && !ok && !isUnfamiliar(status) ? (parseFaultIds(valueOf(r, P.faultIds)) ?? []) : [];
    const settled = status === 15 || isIn(status, DOCKED_IDLE);
    const faults = live.filter((f) => (settled && stationStart) || (before.faults !== null && !before.faults.includes(f)));
    // Without `reacted` the dock may be busy with something else, e.g. a clean from the robot's own schedule that began just now.
    const free = status !== null && !station;
    last = { ok, reacted, station: stationStart, odd, free, ran, status, wrongMode: wrongMode ?? (cm === req.mode ? null : last.wrongMode), faults };
    if (ok || ran || faults.length || t.now() >= untilMs) return last;
  }
}

/**
 * How long the program looks before it says that the robot runs in another mode than asked. Five seconds after an
 * X20 Max was sent to one room, 2.40 already listed that room, but with the mode the robot had before the start;
 * then it cleaned in the requested one.
 */
const MODE_SETTLES_MS = 15_000;

/** The robot has started, but as it seems in another mode than asked (`check.wrongMode`): does that stay so? Sends nothing. */
async function settleMode(client: MiotClient, req: StartRequest, before: Before, check: Check, t: Timing, deadline: number): Promise<Check> {
  const profile = needProfile(client.model);
  const rooms = req.rooms ?? [];
  const expected = expectedFloor(profile, req.mode);
  const untilMs = Math.min(deadline, t.now() + MODE_SETTLES_MS);
  let { status, wrongMode } = check;
  let onFloor = isIn(status, FLOOR);
  /** 2.40 was already seen to belong to this start. Then it counts also when it goes back to the value from before it. */
  let fresh = wrongMode!.mode !== undefined;
  /**
   * What the robot does on the floor fits the requested mode and speaks against `wrongMode`. "Vacuum first, then mop"
   * begins like a dry clean, and a model without a status for mopping shows the same one for every mode.
   */
  const floorFits = () => {
    if (!isIn(status, expected)) return false;
    const other = wrongMode!.mode as CleanMode | undefined;
    return other === undefined || (profile.hasStatus(STATUS_OF_MODE[other]!) && !isIn(status, FLOOR_FOR_MODE[other]));
  };
  /** Looks in a row at a floor that fits: two of them count more than 2.40. */
  let fits = floorFits() ? 1 : 0;
  /** Looks that showed another mode. */
  let wrong = fits ? 0 : 1;
  while (t.now() < untilMs) {
    await t.sleep(Math.min(t.pollMs, untilMs - t.now()));
    if (await stopCame(t)) return { ...check, stopped: true };
    const r = await client.getProps([P.status, P.faultIds, ...(rooms.length ? [P.cleaningConfig] : [])]).catch(() => []);
    const seen = num(valueOf(r, P.status));
    if (seen === null || isUnfamiliar(seen)) continue;
    const floor = isIn(seen, FLOOR);
    if (onFloor && !floor) {
      // Stopped, in error, or washing the mop. A mode that was seen only once is not judged.
      const settled = seen === 15 || isIn(seen, DOCKED_IDLE);
      const faults = (parseFaultIds(valueOf(r, P.faultIds)) ?? []).filter((f) => settled || (before.faults !== null && !before.faults.includes(f)));
      return { ...check, status: seen, faults, gone: true, wrongMode: fits || wrong < 2 ? null : wrongMode };
    }
    status = seen;
    onFloor ||= floor;
    const config = rooms.length ? str(valueOf(r, P.cleaningConfig)) : null;
    const ours = rooms.length > 0 && roomsInConfig(config, rooms);
    fresh ||= ours && config !== before.config;
    const cm = ours && fresh ? configMode(config) : null;
    let told = true;
    if (floor && expected.length && !isIn(seen, expected) && !isIn(seen, ANY_MODE_FLOOR)) wrongMode = { text: statusText(seen), status: seen! };
    else if (cm === req.mode) return { ...check, status, wrongMode: null };
    else if (cm !== null) wrongMode = { text: MODE_TEXT[cm]!, status: STATUS_OF_MODE[cm]!, mode: cm };
    else told = false;
    if (floorFits()) {
      if (++fits > 1) return { ...check, status, wrongMode: null };
    } else {
      fits = 0;
      if (told) wrong++;
    }
  }
  return { ...check, status, wrongMode: fits ? null : wrongMode };
}

/**
 * Has the robot leave the carpets alone and reads the settings back. Returns why that failed, or null.
 * The clean must not start then: the owner asked for the carpets not to be touched.
 */
async function avoidCarpets(client: MiotClient, carpetKeys: readonly (typeof CARPET_KEYS)[number][], now: SettingValues, t: Timing): Promise<string | null> {
  const next: SettingValues = {};
  for (const k of carpetKeys) if (now[k] !== CARPET_AVOID[k]) next[k] = CARPET_AVOID[k];
  const keys = carpetKeys.filter((k) => next[k] !== undefined);
  if (!keys.length) return null;
  await t.beforeChange?.(now, next);
  const codes = await writeSettings(client, next);
  const bad = keys.filter((k) => !itemOk(codes[k]!));
  if (bad.length) return `the robot did not accept ${bad.map((k) => `${settingText(k, next[k]!)} (${miotErrorText(codes[k]!)})`).join(", ")}`;
  // An accepted write is not yet an applied one (code 1): look at the robot, a few times.
  for (let i = 0; i < 3; i++) {
    if (i) await t.sleep(t.pollMs);
    const seen: SettingValues = await readSettings(client, keys).catch(() => ({}));
    if (keys.every((k) => seen[k] === next[k])) return null;
  }
  return "the carpet settings were accepted, but the robot does not show that they changed";
}

/**
 * Sets the mode, sends the start command and checks that the robot really started (any floor
 * status). If it did not react at all, tries the alternative command once (vacuum-only action for dry whole-home
 * cleans, piid-tagged room ids for room cleans). With `carpets: "avoid"` it starts only once the robot
 * shows the carpet settings. Throws only before any start command was
 * sent (reading the robot or changing its mode failed); after that, errors become steps.
 */
export async function startClean(client: MiotClient, req: StartRequest, t: Timing): Promise<StartResult> {
  const profile = needProfile(client.model);
  const lacking = requestProblem(profile, req);
  if (lacking) throw new Error(lacking);
  const steps: string[] = [];
  const notApplied: string[] = [];
  const carpetKeys = req.carpets === "avoid" ? CARPET_KEYS.filter((k) => hasProp(profile, P[k])) : [];
  const deadline = t.now() + t.timeoutMs;
  const want: SettingValues = {
    ...Object.fromEntries(carpetKeys.map((k) => [k, CARPET_AVOID[k]])),
    mode: req.mode,
    ...(req.suction !== undefined ? { suction: req.suction } : {}),
    ...(req.water !== undefined ? { water: req.water } : {}),
    ...(req.passes !== undefined ? { passes: req.passes } : {}),
  };
  // Read only what this clean needs, so a plain start asks the robot for nothing new.
  const extra = PUT_BACK_FIRST.filter((k) => want[k] !== undefined || !!t.leftovers?.[k]);
  const head = await client.getProps([
    P.status,
    P.mode,
    P.suction,
    P.area,
    P.time,
    P.faultIds,
    ...(req.rooms?.length ? [P.cleaningConfig] : []),
    ...extra.map((k) => P[k]),
  ]);
  const status = num(valueOf(head, P.status));
  const before: Before = {
    status,
    config: req.rooms?.length ? str(valueOf(head, P.cleaningConfig)) : null,
    faults: parseFaultIds(valueOf(head, P.faultIds)),
  };
  const previous = pickSettings(head, ["mode", "suction", ...extra]);
  const area = num(valueOf(head, P.area));
  const markBefore: JobMark = { area: area === null ? null : Math.round(area) / 100, timeS: num(valueOf(head, P.time)) };
  const base = { previousMode: (previous.mode as number | undefined) ?? null, modeChanged: false, markBefore, sent: false, steps, notApplied };
  const refuse = (detail: string): StartResult => ({ ...base, started: false, outcome: "failed", status, detail });
  const cancelled = async () => (await t.cancelled?.()) ?? null;
  const stopped = (why: Cancelled): StartResult => ({ ...base, started: false, outcome: "cancelled", status, detail: CANCELLED_TEXT[why] });

  if (isIn(status, BUSY) && !(t.allowPaused && status === 5)) {
    return { ...base, started: false, outcome: "busy", status, detail: `The robot is already busy: ${statusText(status)}. Stop it first or wait until it finishes.` };
  }
  if (status === null) return refuse("The clean was not started: the robot's state could not be read, so it is not clear whether the robot is free. Nothing was changed.");
  // Any unfamiliar status may be a job; asleep is no obstacle to a start the user asked for.
  if (isUnfamiliar(status) && !(t.allowSleeping && status === SLEEPING)) {
    return { ...base, started: false, outcome: "busy", status, detail: `The clean was not started: ${statusText(status)}. The program does not know whether the robot is free now. Look in Mi Home.` };
  }
  // A setting whose current value is unknown could never be put back: read it once more, else do not touch it.
  const unread = SETTING_KEYS.filter((k) => want[k] !== undefined && previous[k] === undefined);
  if (unread.length) Object.assign(previous, await readSettings(client, unread));
  if (previous.mode === undefined) return refuse("The robot's current mode could not be read, so nothing was changed. Try again.");
  base.previousMode = previous.mode as number;
  if (carpetKeys.some((k) => previous[k] === undefined)) {
    return refuse("The clean was not started: the robot's current carpet settings could not be read, so there would be nothing to put back afterwards. Nothing was changed.");
  }

  let why: Cancelled | null;
  if (req.carpets) {
    if ((why = await cancelled())) return stopped(why);
    // First of all, so that a refusal leaves the other settings alone.
    const problem = await avoidCarpets(client, carpetKeys, previous, t);
    if (problem) return refuse(`The clean was not started because of the carpet settings: ${problem}.`);
    steps.push('carpets: the robot accepted the setting "leave alone"');
  }

  const next: SettingValues = {};
  for (const k of ["mode", "suction", "water", "passes"] as const) {
    if (want[k] === undefined) continue;
    if (previous[k] === undefined) {
      steps.push(`${SETTING_LABEL[k]} was not changed: the current value could not be read`);
      notApplied.push(`${settingText(k, want[k])}: the current value could not be read`);
    } else if (previous[k] !== want[k]) next[k] = want[k];
  }
  const back: SettingValues = {};
  for (const k of PUT_BACK_FIRST) {
    const left = t.leftovers?.[k];
    if (left && want[k] === undefined && previous[k] !== undefined && (previous[k] === left.set || previous[k] === t.earlier?.[k])) back[k] = left.was;
  }

  let modeChanged = false;
  if (Object.keys(next).length || Object.keys(back).length) {
    // The next start may already run: a mode written now would be the wrong one for it.
    if ((why = await cancelled())) return stopped(why);
    if (Object.keys(next).length) await t.beforeChange?.(previous, next);
    const codes = await writeSettings(client, { ...back, ...next });
    if (codes.mode !== undefined && !itemOk(codes.mode)) {
      return refuse(`The mode could not be changed to "${MODE_TEXT[req.mode]}": ${miotErrorText(codes.mode)}.`);
    }
    modeChanged = next.mode !== undefined;
    let step = `mode: ${MODE_TEXT[req.mode]}`;
    for (const k of ["suction", "water", "passes"] as const) {
      if (next[k] === undefined) continue;
      if (itemOk(codes[k]!)) step += `, ${SETTING_LABEL[k]} ${valueText(k, next[k])}`;
      else {
        step += `; ${SETTING_LABEL[k]} was not changed: ${miotErrorText(codes[k]!)}`;
        notApplied.push(`${settingText(k, next[k])}: ${miotErrorText(codes[k]!)}`);
      }
    }
    steps.push(step);
    for (const k of PUT_BACK_FIRST) {
      if (back[k] === undefined) continue;
      const done = itemOk(codes[k]!);
      steps.push(`${done ? "put back after the previous clean" : "could not be put back after the previous clean"}: ${settingText(k, back[k])}`);
      if (!done) notApplied.push(`${settingText(k, back[k])} (still changed after the previous clean): ${miotErrorText(codes[k]!)}`);
    }
  }

  /** A start command was taken, or the robot got it and did not confirm it: then it may still set off. */
  let accepted = false;
  let confirmed = false;
  /** There was no answer at all to a start command: the robot may have got it all the same. */
  let unanswered = false;
  /** A stop came before the command left this computer. */
  let overtaken = false;
  /** Returns whether the robot may be starting now, so that it is worth watching before anything else is sent. */
  const send = async (label: string, siid: number, aiid: number, input: unknown[]) => {
    try {
      const r = await client.action(siid, aiid, input);
      steps.push(`${label}: ${itemOk(r.code) ? "accepted" : miotErrorText(r.code)}`);
      if (itemOk(r.code)) confirmed = true;
      overtaken = r.code === MIOT.overtaken;
      const may = itemOk(r.code) || r.code === MIOT.unconfirmed;
      accepted ||= may;
      return may;
    } catch (e) {
      steps.push(`${label}: error (${(e as Error).message})`);
      if (e instanceof AuthError || e instanceof ReloginRequired) return false; // refused before it reached the robot
      unanswered = true;
      return true;
    }
  };

  const rooms = req.rooms ?? [];
  const roomsArg = rooms.join(",");
  const recalled = (status: number | null, again: string | null = null): StartResult => ({ ...stopped("stopped"), modeChanged, sent: accepted, status, detail: recalledText(again) });
  await t.sending?.();
  // The last question before the command: whatever takes time between the two would let a stop go first and the start after it.
  if ((why = await cancelled())) return { ...stopped(why), modeChanged };
  // Minutes or hours late: the computer was asleep, or the cloud hung. Nobody expects the robot to set off now.
  if (t.now() > deadline + 60_000) return { ...refuse("The clean was not started: getting ready took too long. Try again."), modeChanged };
  // The cloud takes the plain list; the robot itself was seen to take the tagged one. The other one is the second try.
  const roomInput: [unknown, unknown] = [roomsArg, { piid: ROOM_IDS_PIID, value: roomsArg }];
  if (client.direct) roomInput.reverse();
  const first = rooms.length
    ? await send(`room clean ${roomsArg}`, A.roomClean.siid, A.roomClean.aiid, [roomInput[0]])
    : await send("start of the clean", A.start.siid, A.start.aiid, []);
  if (overtaken) return { ...stopped("stopped"), modeChanged };
  // The stop is noted before it is sent: one that is not noted by now leaves after this start command.
  if (first && (await stopCame(t))) return recalled(status, await t.stopAgain?.());

  // Give the first command most of the time; keep a share for the fallback.
  const firstUntil = t.now() + Math.max(t.pollMs, Math.round((deadline - t.now()) * 0.6));
  const none: Check = { ok: false, reacted: false, station: false, odd: false, free: !first, ran: false, status, wrongMode: null, faults: [] };
  let check = first ? await waitForStart(client, req, before, markBefore, t, firstUntil, none) : none;

  if (check.reacted) {
    // The station is working on the start: wait for the floor (or a fault), without a second command.
    if (!check.ok && !check.ran && !check.faults.length && !check.stopped && t.now() < deadline) check = await waitForStart(client, req, before, markBefore, t, deadline, check);
  } else if (t.now() < deadline) {
    // Also without a reaction: the owner may have stopped the robot before it was seen moving.
    why = await cancelled();
    if (why === "stopped" && first) return recalled(check.status);
    if (why === "stopped" || (why && !accepted)) return { ...stopped(why), modeChanged, sent: accepted, status: check.status };
    let second = false;
    // The automation was turned off: the robot may still act on the first command, so that one is followed up.
    if (why) {
      steps.push("no second command: the automation was turned off");
    } else if (!check.free) {
      steps.push("no second command: the robot's state could not be read, or the dock was busy");
      check = await waitForStart(client, req, before, markBefore, t, deadline, check);
    } else if (rooms.length) {
      second = await send("second try with another room format", A.roomClean.siid, A.roomClean.aiid, [roomInput[1]]);
    } else if (req.mode === 1) {
      second = await send('fallback command "vacuum only"', A.startVacuumOnly.siid, A.startVacuumOnly.aiid, []);
    } else {
      second = await send("second start of the clean", A.start.siid, A.start.aiid, []);
    }
    if (overtaken) return { ...stopped("stopped"), modeChanged, sent: accepted, status: check.status };
    if (second && (await stopCame(t))) return recalled(check.status, await t.stopAgain?.());
    if (second) check = await waitForStart(client, req, before, markBefore, t, deadline, check);
  }

  if (check.ok && check.wrongMode && t.now() < deadline) check = await settleMode(client, req, before, check, t, deadline);
  if (check.stopped) return recalled(check.status);

  const sent = check.reacted || accepted;
  // Washing after the way home is how the clean before ends: no reason to give this start up (see handlePendingStart).
  const homeward = isIn(before.status, HOMEWARD);
  const res = { ...base, modeChanged, sent, status: check.status, unclear: check.odd && !check.ok, reacted: check.reacted && !check.ok && !homeward, homeward, ...(check.gone ? { gone: true } : {}) };
  const wrongMode = check.wrongMode?.status;
  /** What it was seen doing on the floor; the mode in 2.40 alone does not tell that. */
  const did = check.wrongMode && check.wrongMode.mode === undefined ? check.wrongMode.status : check.status;
  const hint =
    req.mode !== 1 && did === 4
      ? "Maybe the mop is not attached, or this is only the beginning of the clean."
      : "Maybe the rooms have their own settings saved in Mi Home.";
  const wrong = check.wrongMode ? `the mode ${check.gone ? "was" : "is"} "${check.wrongMode.text}", not "${MODE_TEXT[req.mode]}". ${hint}` : "";
  if (check.gone) {
    const now = [statusText(check.status), ...check.faults.map(faultText)].join(", ");
    return { ...res, started: true, outcome: "started", wrongMode, detail: `The robot started, but it is no longer cleaning the floor (now: ${now}).${wrong ? ` Before that ${wrong}` : ""}` };
  }
  if (check.ok && wrong) {
    return { ...res, started: true, outcome: "started", wrongMode, detail: `The robot started, but ${wrong}` };
  }
  if (check.ok) {
    return { ...res, started: true, outcome: "started", detail: `The robot started: ${statusText(check.status)}.` };
  }
  if (check.faults.length) {
    const water = check.faults.some((f) => DEFAULT_WATER_CODES.includes(f)) ? " Refill the water tank and try again." : "";
    return {
      ...res,
      started: false,
      outcome: "failed",
      detail: `The robot did not start: ${check.faults.map(faultText).join(", ")} (now: ${statusText(check.status)}).${water}`,
    };
  }
  if (check.ran) {
    return { ...res, started: false, outcome: "accepted", ran: true, detail: `The robot set off, but it is no longer cleaning (now: ${statusText(check.status)}): it looks like somebody stopped it. The command was not sent again.` };
  }
  if (sent && check.reacted) {
    const dock = check.station && !check.odd;
    return {
      ...res,
      started: false,
      outcome: "accepted",
      wrongMode,
      detail: `${dock ? "The dock began to work" : "The robot reacted"} (now: ${statusText(check.status)}), but ${dock ? "the robot has not set off to clean yet" : "it is not clear whether it is cleaning"}. The Worker will check whether the clean started.${wrong ? ` Careful: ${wrong}` : ""}`,
    };
  }
  if (sent && check.status === SLEEPING) {
    return {
      ...res,
      started: false,
      outcome: "accepted",
      detail: "The command was sent, but the robot is asleep and has not moved yet. The Worker will check whether it started. If the robot does not wake up, the command may not be sent again: then ask to start the clean once more.",
    };
  }
  if (sent) {
    return {
      ...res,
      started: false,
      outcome: "accepted",
      detail: `The command was ${confirmed ? "accepted, but" : "sent, but the robot did not confirm it, and"} the robot has not moved yet (now: ${statusText(check.status)}). Sometimes it needs up to a minute and a half to wake up. The Worker will check again${why ? "" : " and repeat the command if needed"}.`,
    };
  }
  if (unanswered) {
    return { ...res, started: false, outcome: "failed", detail: `There was no answer to the command, and the robot has not moved so far (now: ${statusText(check.status)}). It is not clear whether the command arrived: watch whether the robot sets off.` };
  }
  return { ...res, started: false, outcome: "failed", detail: `The robot did not accept the command (now: ${statusText(check.status)}).` };
}

// ---- what the model can do ----

export const hasCarpets = (p: ModelRow) => CARPET_KEYS.some((k) => hasProp(p, P[k]));

/** English names of the functions the model's specification does not have: for the status tool and the table in docs/models.md. */
export function missingFunctions(p: ModelRow): string[] {
  const no: string[] = [];
  if (!p.modes.includes(2)) no.push("mop only");
  if (!p.passes.includes(3)) no.push("3 passes");
  if (!hasCarpets(p)) no.push("carpets");
  if (!hasAction(p, A.emptyDust)) no.push("empty dust");
  for (const [k, c] of Object.entries(MOP_COMMAND)) if (!hasAction(p, c.action)) no.push(k.replace("_", " "));
  for (const id of CONSUMABLE_IDS) {
    const part = id.replace("_", " ");
    if (!hasConsumable(p, id)) no.push(`${part} counter`);
    else {
      if (CONSUMABLES[id].hours && !hasProp(p, { siid: CONSUMABLES[id].siid, piid: 2 })) no.push(`${part} hours`);
      if (!hasAction(p, { siid: CONSUMABLES[id].siid, aiid: 1 })) no.push(`${part} reset`);
    }
  }
  return no;
}

const NOT_SENT = "Nothing was sent to the robot.";
const lacksText = (p: Profile, what: string) => `The ${p.verified ? "" : "specification of the "}model ${modelLabel(p)} has no ${what}. ${NOT_SENT}`;

/** Why the model cannot do this clean, or null. Asks the robot for nothing. */
export function requestProblem(p: Profile, req: StartRequest): string | null {
  if (!p.modes.includes(req.mode)) return lacksText(p, `mode "${MODE_TEXT[req.mode]}"`);
  if (req.passes !== undefined && !p.passes.includes(req.passes)) {
    return p.passes.length ? `The model ${modelLabel(p)} makes at most ${Math.max(...p.passes)} passes. ${NOT_SENT}` : lacksText(p, "setting for the number of passes");
  }
  if (req.carpets && !hasCarpets(p)) return lacksText(p, "carpet settings");
  return null;
}

export type SimpleCommand = "stop" | "pause" | "resume" | "dock" | "locate";

export const COMMAND_TEXT: Record<SimpleCommand, string> = {
  stop: "stop the clean",
  pause: "pause",
  resume: "resume",
  dock: "to the dock",
  locate: "where are you? (make a sound)",
};

/** Why a command has no confirmation. */
const notDone = (what: string, code: number) =>
  code === MIOT.unconfirmed ? `The command "${what}" was sent, but the robot did not confirm it in time: look whether it obeys.` : `The command "${what}" did not go through: ${miotErrorText(code)}.`;

/**
 * `unconfirmed`: it was sent, and the robot may have obeyed. The rest is there only after stop, pause and dock, when the
 * program has looked at the robot (halt.ts). `obeyed`: what the robot showed (`status`) says so; null when it does not tell.
 * `newer`: also after a "resume" that a stop overtook.
 */
export type CommandResult = { ok: boolean; detail: string; unconfirmed?: boolean; obeyed?: boolean | null; status?: number | null; starting?: boolean; again?: "stop" | "dock"; late?: boolean; newer?: boolean };
const failedCommand = (what: string, code: number): CommandResult => ({ ok: false, detail: notDone(what, code), ...(code === MIOT.unconfirmed ? { unconfirmed: true } : {}) });

export async function simpleCommand(client: MiotClient, command: SimpleCommand): Promise<CommandResult> {
  const a = { stop: A.stop, pause: A.pause, resume: A.resume, dock: A.dock, locate: A.locate }[command];
  const r = await client.action(a.siid, a.aiid, []);
  return itemOk(r.code)
    ? { ok: true, detail: `The command "${COMMAND_TEXT[command]}" was accepted.` }
    : failedCommand(COMMAND_TEXT[command], r.code);
}

// ---- the dock ----

/** On the dock with the station free: idle, charging, charged, or drying the mop. */
export const DUST_OK = [...DOCKED_IDLE, 14] as const;
/** On the dock, but the station is busy with the mop (pre-wash, washing). */
const STATION_BUSY = [7, 12] as const;

/** Tells from the kept history whether the robot was on the dock (the watchdog's lastPlaceIsDock), given the job mark read now. */
export type DockBefore = (live: JobMark) => Promise<boolean>;

/**
 * The state a dock command is judged by. Error 15 with nothing but no-water faults (`waterError`) can be
 * a refused wet start on the dock, but also a job that ran out of water or was paused on the floor: it
 * counts as on the dock (`waterOnDock`) only when `dockBefore` says so. Any other error 15 never counts.
 */
type DockState = { status: number; faults: number[] | null; waterError: boolean; waterOnDock: boolean; why: string };

/** Null when the status does not read. */
async function readDockState(client: MiotClient, dockBefore: DockBefore, waterCodes: readonly number[]): Promise<DockState | null> {
  const r = await client.getProps([P.status, P.faultIds, P.area, P.time]);
  throwIfOffline(r);
  const status = num(valueOf(r, P.status));
  if (status === null) return null;
  const faults = parseFaultIds(valueOf(r, P.faultIds));
  const waterError = status === 15 && !!faults && faults.length > 0 && faults.every((f) => waterCodes.includes(f));
  const area = num(valueOf(r, P.area));
  const waterOnDock = waterError && (await dockBefore({ area: area === null ? null : Math.round(area) / 100, timeS: num(valueOf(r, P.time)) }));
  const why = status === 15 && faults?.length ? ` (${faults.map(faultText).join(", ")})` : "";
  return { status, faults, waterError, waterOnDock, why };
}

const STATUS_UNREAD = "The robot's state could not be read, so the command was not sent. Try again in a minute.";
const placeUnclear = (s: DockState) =>
  `The robot reports an error${s.why}, and it is not clear whether it is on the dock: the saved states do not show it. The command was not sent.`;

/**
 * Has the dock empty the robot's dust bin into its bag (action 2.18 start-dust-arrest). Sent only
 * while the robot is surely on the dock: elsewhere it would still be accepted and nothing would happen.
 */
export async function emptyDust(
  client: MiotClient,
  dockBefore: DockBefore,
  waterCodes: readonly number[] = DEFAULT_WATER_CODES,
): Promise<CommandResult> {
  const profile = needProfile(client.model);
  if (!hasAction(profile, A.emptyDust)) return { ok: false, detail: `This is not possible. ${lacksText(profile, 'command "empty the dust bin into the dock"')}` };
  const s = await readDockState(client, dockBefore, waterCodes);
  if (!s) return { ok: false, detail: STATUS_UNREAD };
  if (isIn(s.status, STATION_BUSY)) {
    return { ok: false, detail: `The dock is busy now (${statusText(s.status)}). The command was not sent: try when it has finished.` };
  }
  if (s.waterError && !s.waterOnDock) return { ok: false, detail: placeUnclear(s) };
  if (!s.waterError && !isIn(s.status, DUST_OK)) {
    return { ok: false, detail: `The dust bin is emptied only while the robot is on the dock. Now: ${statusText(s.status)}${s.why}. The command was not sent.` };
  }
  const a = await client.action(A.emptyDust.siid, A.emptyDust.aiid, []);
  return itemOk(a.code)
    ? { ok: true, detail: 'The command "empty the dust bin into the dock" was accepted. The dock should hum while it takes the dust.' }
    : failedCommand("empty the dust bin into the dock", a.code);
}

export type MopCommand = "wash_mop" | "stop_wash" | "dry_mop" | "stop_dry";

export const MOP_COMMAND: Record<MopCommand, { action: { siid: number; aiid: number }; text: string }> = {
  wash_mop: { action: A.washMop, text: "wash the mop" },
  stop_wash: { action: A.stopWash, text: "stop washing the mop" },
  dry_mop: { action: A.dryMop, text: "dry the mop" },
  stop_dry: { action: A.stopDry, text: "stop drying the mop" },
};

/**
 * Mop washing and drying on the dock (actions 2.19, 2.20, 2.31, 2.32). A start is sent only while the
 * robot is surely on the dock and the station is free; a stop only while the station works. Status 14
 * covers both washing and drying, so either stop is sent then. Tried on the X20 Max:
 * washing shows 7, drying 14. `beforeSend` runs once the command is sure to be sent.
 */
export async function mopCommand(
  client: MiotClient,
  command: MopCommand,
  dockBefore: DockBefore,
  waterCodes: readonly number[] = DEFAULT_WATER_CODES,
  beforeSend?: () => Promise<void>,
): Promise<CommandResult> {
  const { action, text } = MOP_COMMAND[command];
  const profile = needProfile(client.model);
  if (!hasAction(profile, action)) return { ok: false, detail: `This is not possible. ${lacksText(profile, `command "${text}"`)}` };
  const s = await readDockState(client, dockBefore, waterCodes);
  if (!s) return { ok: false, detail: STATUS_UNREAD };
  const now = `Now: ${statusText(s.status)}${s.why}.`;
  const no = (why: string) => ({ ok: false, detail: `${why} ${now} The command was not sent.` });
  if (command === "stop_wash" && !isIn(s.status, [...STATION_BUSY, 14])) return no("The mop is not being washed at the moment.");
  if (command === "stop_dry" && s.status !== 14) return no("The mop is not being dried at the moment.");
  if (command === "wash_mop" || command === "dry_mop") {
    if (isIn(s.status, [...STATION_BUSY, 14])) return no("The dock is already working on the mop: wait until it finishes or stop it first.");
    if (s.waterError && !s.waterOnDock) return { ok: false, detail: placeUnclear(s) };
    if (!s.waterError && !isIn(s.status, DOCKED_IDLE)) return no("The mop can be washed and dried only while the robot is free and on the dock.");
  }
  await beforeSend?.();
  const a = await client.action(action.siid, action.aiid, []);
  if (!itemOk(a.code)) return failedCommand(text, a.code);
  // A no-water fault may be left from before a refill, so it does not hold the washing back.
  const dry = command === "wash_mop" ? (s.faults ?? []).filter((f) => waterCodes.includes(f)) : [];
  const water = dry.length ? ` But the robot reports: ${dry.map(faultText).join(", ")}. If the water has not been refilled, the washing will not start.` : "";
  return { ok: true, detail: `The command "${text}" was accepted.${water}` };
}

// ---- consumables ----

type Consumable = { title: string; siid: number; hours: boolean };

/** Percent left is piid 1 and hours left piid 2 of each service; action 1 resets the counter. */
export const CONSUMABLES = {
  mop: { title: "mop", siid: 9, hours: true },
  main_brush: { title: "main brush", siid: 12, hours: true },
  side_brush: { title: "side brush", siid: 13, hours: true },
  filter: { title: "filter", siid: 14, hours: true },
  dust_bag: { title: "dust bag", siid: 19, hours: true },
  detergent: { title: "detergent", siid: 18, hours: false },
} as const satisfies Record<string, Consumable>;
export type ConsumableId = keyof typeof CONSUMABLES;
export const CONSUMABLE_IDS = Object.keys(CONSUMABLES) as [ConsumableId, ...ConsumableId[]];

/** Does the model report what is left of this part? */
export const hasConsumable = (p: Pick<ModelRow, "lacks">, id: ConsumableId) => hasProp(p, { siid: CONSUMABLES[id].siid, piid: 1 });

export type ConsumableLeft = { percent: number | null; /** Undefined for a part that has no hour counter. */ hours?: number | null };

/** What is left of each part the model has; null where the robot does not report it (or reports nonsense). */
export async function readConsumables(client: MiotClient, only: readonly ConsumableId[] = CONSUMABLE_IDS): Promise<Partial<Record<ConsumableId, ConsumableLeft>>> {
  const profile = needProfile(client.model);
  const ids = only.filter((id) => hasConsumable(profile, id));
  if (!ids.length) return {};
  const percent = (id: ConsumableId): PropRef => ({ siid: CONSUMABLES[id].siid, piid: 1 });
  const hours = (id: ConsumableId): PropRef => ({ siid: CONSUMABLES[id].siid, piid: 2 });
  const withHours = (id: ConsumableId) => CONSUMABLES[id].hours && hasProp(profile, hours(id));
  const r = await client.getProps(ids.flatMap((id) => (withHours(id) ? [percent(id), hours(id)] : [percent(id)])));
  throwIfOffline(r);
  const within = (p: PropRef, max: number) => {
    const n = num(valueOf(r, p));
    return n !== null && n >= 0 && n <= max ? n : null;
  };
  return Object.fromEntries(
    ids.map((id) => [id, { percent: within(percent(id), 100), ...(withHours(id) ? { hours: within(hours(id), 9999) } : {}) }]),
  );
}

export type ResetResult = { result: "reset" | "not_reset" | "unclear"; before: number | null; detail: string };
/** How often the counter is read again after an unclear answer. */
const RESET_READS = 3;
const rose = (was: number | null | undefined, now: number | null | undefined) => was != null && now != null && now > was;

/** Resets one counter to "new" (action 1 of its service). The old value cannot be brought back. */
export async function resetConsumable(client: MiotClient, id: ConsumableId, t: Pick<Timing, "sleep" | "pollMs">): Promise<ResetResult> {
  const { title, siid } = CONSUMABLES[id];
  const profile = needProfile(client.model);
  if (!hasAction(profile, { siid, aiid: 1 })) return { result: "not_reset", before: null, detail: `This is not possible. ${lacksText(profile, `reset for the counter "${title}"`)}` };
  if (!hasConsumable(profile, id)) return { result: "not_reset", before: null, detail: `This is not possible. ${lacksText(profile, `counter "${title}", so there is nothing to reset`)}` };
  const old = (await readConsumables(client, [id]))[id]!;
  const before = old.percent;
  const was = before === null ? "the previous value could not be read" : `it was ${before}%`;
  let problem: string;
  try {
    const a = await client.action(siid, 1, []);
    if (itemOk(a.code)) return { result: "reset", before, detail: `The reset of the counter "${title}" was accepted (${was}).` };
    problem = miotErrorText(a.code);
  } catch (e) {
    if (e instanceof AuthError || e instanceof ReloginRequired) throw e; // refused before it reached the robot
    problem = (e as Error).message.replace(/\.$/, "");
  }
  // Not a clear success, but the robot may have done it all the same (seen live with -704083036): the counter itself tells.
  let now: ConsumableLeft | null = null;
  for (let i = 0; i < RESET_READS; i++) {
    if (i) await t.sleep(t.pollMs);
    try {
      now = (await readConsumables(client, [id]))[id]!;
    } catch {
      now = null; // an older value may be out of date by now
      continue;
    }
    // It only ever goes down by itself.
    if (rose(old.percent, now.percent) || rose(old.hours, now.hours)) {
      return { result: "reset", before, detail: `The counter "${title}" was reset: now ${now.percent === null ? "unknown" : `${now.percent}%`} (${was}). The answer was not clear (${problem}), so the value was read again.` };
    }
  }
  if (now && now.percent !== null && now.percent < 100) {
    return { result: "not_reset", before, detail: `The counter "${title}" was not reset: it is still ${now.percent}%. Reason: ${problem}.` };
  }
  const seen = now?.percent == null ? "the new value could not be read" : `now ${now.percent}%`;
  return { result: "unclear", before, detail: `It is not clear whether the counter "${title}" was reset (${was}, ${seen}). The answer: ${problem}. Look in Mi Home.` };
}

// ---- rooms ----

export type RobotRoom = { id: number; name: string };

/** Room list from 2.16. Names are often empty there; the map file has them. `listed`: entries in the list, null when there is no list. */
export function parseRooms(value: unknown): { rooms: RobotRoom[]; mapUid: string | null; listed: number | null } {
  let v: unknown = value;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return { rooms: [], mapUid: null, listed: null };
    }
  }
  const list = (v as { rooms?: unknown })?.rooms;
  const rooms = Array.isArray(list)
    ? list
        .map((r) => ({ id: Number((r as { id?: unknown } | null)?.id), name: String((r as { name?: unknown } | null)?.name ?? "").trim() }))
        .filter((r) => Number.isInteger(r.id) && r.id > 0)
    : [];
  const uid = (v as { map_uid?: unknown })?.map_uid;
  return { rooms, mapUid: uid === undefined || uid === null ? null : String(uid), listed: Array.isArray(list) ? list.length : null };
}

/** Room ids from the robot. Throws when the property cannot be read (robot offline, item error), never returns a made-up empty list. */
export async function readRooms(client: MiotClient): Promise<{ rooms: RobotRoom[]; mapUid: string | null }> {
  const r = await client.getProps([P.rooms]);
  const item = r.find((x) => Number(x.siid) === P.rooms.siid && Number(x.piid) === P.rooms.piid);
  const code = item ? Number(item.code) : null;
  if (code !== 0) {
    if (code === MIOT.offline) throw new OfflineError();
    throw new Error(`The robot's rooms could not be read (${code === null ? "no answer" : miotErrorText(code)}).`);
  }
  const value = item!.value;
  const parsed = parseRooms(value);
  // Never clean by ids that were not understood: a model nobody has tried may write the list in another way.
  const empty = value === undefined || value === null || value === "";
  // Without a map id a rebuilt map would go unnoticed, and old names would point at other rooms.
  const understood = parsed.listed === parsed.rooms.length && (parsed.listed === 0 || !!parsed.mapUid);
  if (!needProfile(client.model).verified && !empty && !understood) {
    throw new Error("The robot sent the list of rooms in an unknown format, so cleaning by rooms will not work. The whole home can be cleaned.");
  }
  return { rooms: parsed.rooms, mapUid: parsed.mapUid };
}

export async function readMapObjectName(client: MiotClient): Promise<string | null> {
  const r = await client.getProps([P.mapObject]);
  const v = valueOf(r, P.mapObject);
  if (typeof v !== "string" || !v) return null;
  try {
    const j = JSON.parse(v) as { obj_name?: unknown } | null;
    if (j && typeof j === "object" && typeof j.obj_name === "string") return j.obj_name;
  } catch {
    // plain "<uid>/<did>/0"
  }
  return v;
}
