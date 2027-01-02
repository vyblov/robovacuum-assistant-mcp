// Starting a clean: write the settings, send the command, and look until the robot moves. What the robot understands is in
// vacuum.ts; the one start at a time and what is remembered about it, in watchdog.ts.
import { hasProp, isUnfamiliar, needProfile, type Profile, SLEEPING } from "./models.ts";
import { itemOk, MIOT, type MiotClient, miotErrorText } from "./session.ts";
import {
  A,
  BUSY,
  CARPET_AVOID,
  CARPET_KEYS,
  type CleanMode,
  DEFAULT_WATER_CODES,
  DOCKED_IDLE,
  FLOOR,
  faultText,
  isIn,
  MODE_TEXT,
  num,
  P,
  parseFaultIds,
  pickSettings,
  PUT_BACK_FIRST,
  readSettings,
  requestProblem,
  ROOM_IDS_PIID,
  SETTING_KEYS,
  SETTING_LABEL,
  type SettingKey,
  settingText,
  type SettingValue,
  type SettingValues,
  statusText,
  str,
  valueOf,
  valueText,
  writeSettings,
} from "./vacuum.ts";
import { AuthError, ReloginRequired } from "./xiaomi.ts";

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
