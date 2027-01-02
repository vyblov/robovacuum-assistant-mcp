// MIoT ids of the Xiaomi Robot Vacuum X20 Max (xiaomi.vacuum.d109gl), labels and the operations built on them.
// The other supported models share these ids; models.ts knows what each of them lacks.
//
// Ids come from the official spec urn:miot-spec-v2:device:vacuum:0000A006:xiaomi-d109gl:2
// (https://home.miot-spec.com/spec/xiaomi.vacuum.d109gl). This is Xiaomi's own vacuum layout,
// not Dreame and not Roborock. Code 0 means that a command was *accepted*, not that the robot runs it,
// so every start is checked by reading the status afterwards.
import { hasAction, hasProp, isUnfamiliar, modelLabel, type ModelRow, needProfile, OTHER_STATUS, type Profile, UNKNOWN_STATUS } from "./models.ts";
import { itemOk, MIOT, type MiotClient, miotErrorText, type PropRef, type PropValue } from "./session.ts";
import type { JobMark, StartRequest, Timing } from "./start.ts";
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

export function str(v: unknown): string | null {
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
export const CARPET_AVOID = { carpetAvoidance: true, carpetMethod: 1 } as const satisfies SettingValues;
export const CARPET_KEYS = ["carpetAvoidance", "carpetMethod"] as const;
/**
 * Put back before the next clean too, when an earlier one left them changed. The mode is set for every
 * clean anyway, and a changed suction stays until the restore, as it always did.
 */
export const PUT_BACK_FIRST = [...CARPET_KEYS, "water", "passes"] as const;

export const SETTING_LABEL: Record<SettingKey, string> = {
  carpetAvoidance: "carpet avoidance",
  carpetMethod: "carpet method",
  mode: "mode",
  suction: "suction",
  water: "water level",
  passes: "number of passes",
};

export function valueText(key: SettingKey, value: SettingValue): string {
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

export function pickSettings(results: PropValue[], keys: readonly SettingKey[]): SettingValues {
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

/** On the dock with the station free: idle (see DockState), charging, charged, or drying the mop. */
export const DUST_OK = [...DOCKED_IDLE, 14] as const;
/** On the dock, but the station is busy with the mop (pre-wash, washing). */
const STATION_BUSY = [7, 12] as const;

/** Where the kept history puts the robot (the watchdog's placeBefore), given the job mark read now; null when it does not tell. */
export type PlaceSeen = (live: JobMark) => Promise<"dock" | "away" | null>;

/**
 * The state a dock command is judged by. Two of them do not tell where the robot is, so the history is asked (`askHistory`):
 * - Idle (1): on the dock, or after a stop in the middle of a room. That clean is in the history, so without one (a new setup,
 *   or nothing but "idle" for days) it counts as on the dock.
 * - Error 15 with nothing but no-water faults: a refused wet start on the dock, or a job that ran out of water on the floor.
 *   It counts as on the dock only when the history says so. Any other error 15 never counts.
 */
type DockState = { status: number; faults: number[] | null; askHistory: boolean; onDock: boolean; why: string };

/** Null when the status does not read. */
async function readDockState(client: MiotClient, placeSeen: PlaceSeen, waterCodes: readonly number[]): Promise<DockState | null> {
  const r = await client.getProps([P.status, P.faultIds, P.area, P.time]);
  throwIfOffline(r);
  const status = num(valueOf(r, P.status));
  if (status === null) return null;
  const faults = parseFaultIds(valueOf(r, P.faultIds));
  const waterError = status === 15 && !!faults && faults.length > 0 && faults.every((f) => waterCodes.includes(f));
  const area = num(valueOf(r, P.area));
  const askHistory = status === 1 || waterError;
  const place = askHistory ? await placeSeen({ area: area === null ? null : Math.round(area) / 100, timeS: num(valueOf(r, P.time)) }) : null;
  const onDock = place === "dock" || (status === 1 && place === null);
  const why = status === 15 && faults?.length ? ` (${faults.map(faultText).join(", ")})` : "";
  return { status, faults, askHistory, onDock, why };
}

const STATUS_UNREAD = "The robot's state could not be read, so the command was not sent. Try again in a minute.";
const placeUnclear = (s: DockState) =>
  s.status === 1
    ? "The robot is idle, and the saved states do not show that it went back to the dock after its last clean. The command was not sent: send the robot to the dock first. If it is there already, use the Mi Home app."
    : `The robot reports an error${s.why}, and it is not clear whether it is on the dock: the saved states do not show it. The command was not sent.`;

/**
 * Has the dock empty the robot's dust bin into its bag (action 2.18 start-dust-arrest). Sent only
 * while the robot is surely on the dock: elsewhere it would still be accepted and nothing would happen.
 */
export async function emptyDust(
  client: MiotClient,
  placeSeen: PlaceSeen,
  waterCodes: readonly number[] = DEFAULT_WATER_CODES,
): Promise<CommandResult> {
  const profile = needProfile(client.model);
  if (!hasAction(profile, A.emptyDust)) return { ok: false, detail: `This is not possible. ${lacksText(profile, 'command "empty the dust bin into the dock"')}` };
  const s = await readDockState(client, placeSeen, waterCodes);
  if (!s) return { ok: false, detail: STATUS_UNREAD };
  if (isIn(s.status, STATION_BUSY)) {
    return { ok: false, detail: `The dock is busy now (${statusText(s.status)}). The command was not sent: try when it has finished.` };
  }
  if (s.askHistory && !s.onDock) return { ok: false, detail: placeUnclear(s) };
  if (!s.askHistory && !isIn(s.status, DUST_OK)) {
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
  placeSeen: PlaceSeen,
  waterCodes: readonly number[] = DEFAULT_WATER_CODES,
  beforeSend?: () => Promise<void>,
): Promise<CommandResult> {
  const { action, text } = MOP_COMMAND[command];
  const profile = needProfile(client.model);
  if (!hasAction(profile, action)) return { ok: false, detail: `This is not possible. ${lacksText(profile, `command "${text}"`)}` };
  const s = await readDockState(client, placeSeen, waterCodes);
  if (!s) return { ok: false, detail: STATUS_UNREAD };
  const now = `Now: ${statusText(s.status)}${s.why}.`;
  const no = (why: string) => ({ ok: false, detail: `${why} ${now} The command was not sent.` });
  if (command === "stop_wash" && !isIn(s.status, [...STATION_BUSY, 14])) return no("The mop is not being washed at the moment.");
  if (command === "stop_dry" && s.status !== 14) return no("The mop is not being dried at the moment.");
  if (command === "wash_mop" || command === "dry_mop") {
    if (isIn(s.status, [...STATION_BUSY, 14])) return no("The dock is already working on the mop: wait until it finishes or stop it first.");
    if (s.askHistory && !s.onDock) return { ok: false, detail: placeUnclear(s) };
    if (!s.askHistory && !isIn(s.status, DOCKED_IDLE)) return no("The mop can be washed and dried only while the robot is free and on the dock.");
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
