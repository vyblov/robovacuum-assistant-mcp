// Starting a clean. A command is accepted before the robot has done anything, so the program looks until the robot moves.
//
// startClean does this in order:
//   1. look at the robot, and say why it must not start now, if so (whyNotNow);
//   2. write the settings (avoidCarpets, planSettings, writePlan);
//   3. send the command and look; send the other one, once, if nothing at all happened (sendAndWatch); if the robot seems to clean
//      in another mode than asked, look on for a while, which also shows when it leaves the floor again (settleMode);
//   4. say how it ended (endOf).
// What one look means is decided in judgeLook; only settleMode judges its own looks. What the robot understands is in vacuum.ts;
// the one start at a time and what is remembered about it, in watchdog.ts.
import { hasProp, isUnfamiliar, needProfile, type Profile, SLEEPING } from "./models.ts";
import { itemOk, MIOT, type MiotClient, miotErrorText, type PropValue } from "./session.ts";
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

/**
 * How far a start got, as far as the program saw:
 * `none`: no reaction. `reacted`: the robot or its dock took the command, so it is not sent again. `set_off`: the robot drove off and
 * came back or stopped before it was seen on the floor; only without a new fault does that mean that somebody stopped it
 * (stoppedByHand). `running`: it cleans. `left`: it was seen on the floor and has left it since, while the program was still
 * looking at its mode.
 */
export type Progress = "none" | "reacted" | "set_off" | "running" | "left";

export type StartResult = {
  /** "started", "accepted" (sent, but the robot does not clean yet, or not any more), "failed", "busy", or "cancelled" (the owner stopped the robot meanwhile). */
  outcome: "started" | "accepted" | "failed" | "busy" | "cancelled";
  /** Of a cancelled start: as far as it was seen before the stop. */
  progress: Progress;
  /** True once a start command was accepted, or the robot got one and did not confirm it; false means nothing was sent that could run. */
  sent: boolean;
  status: number | null;
  /** After the command the robot showed a status this program cannot judge, and no proof of a start. */
  unclear: boolean;
  /** The robot was on its way to the dock before the command: what the dock does next may belong to the clean before. */
  homeward: boolean;
  /** The robot took the start, but runs in another mode than asked: the status that shows that mode. */
  wrongMode?: number;
  detail: string;
  steps: string[];
  /** Requested settings the clean runs without (the robot refused them or their old value did not read). */
  notApplied: string[];
  previousMode: number | null;
  modeChanged: boolean;
  /** Last-job area/duration before the command, to recognise later that a job ran. */
  markBefore: JobMark;
};

/** The robot had set off, and somebody stopped it at the robot or in Mi Home. After a new fault the outcome is "failed". */
export const stoppedByHand = (r: StartResult) => r.outcome === "accepted" && r.progress === "set_off";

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

// ---- looking at the robot ----

/** One look. `config`: 2.40, read only for a room clean. `faults`: live faults (2.66), null when they did not read. */
export type Look = { status: number | null; faults: number[] | null; mark: JobMark; config: string | null };

function lookOf(r: PropValue[]): Look {
  const area = num(valueOf(r, P.area));
  return {
    status: num(valueOf(r, P.status)),
    faults: parseFaultIds(valueOf(r, P.faultIds)),
    mark: { area: area === null ? null : Math.round(area) / 100, timeS: num(valueOf(r, P.time)) },
    config: str(valueOf(r, P.cleaningConfig)),
  };
}

/** What the looks after the command are compared with. */
export type Baseline = {
  req: StartRequest;
  before: Look;
  /** The floor status this mode should show; empty (no wrong-mode note) for a model whose specification has none. */
  expected: readonly number[];
  allowSleeping: boolean;
};

/** What the looks since the command have shown, all together. */
export type Check = {
  progress: Progress;
  /** Reacted with station work. */
  station: boolean;
  /** A new unfamiliar status was seen. */
  odd: boolean;
  /** The status read and the dock was not busy: a second command disturbs nothing. */
  free: boolean;
  status: number | null;
  /** The mode the robot runs in instead of the requested one; `mode` when only 2.40 says so. */
  wrongMode: { text: string; status: number; mode?: number } | null;
  /** Live faults after a reaction that mean the start was refused (new ones, or any once the robot is back in error or idle on the dock after station work). */
  faults: number[];
  /** The owner stopped the robot meanwhile, so the look ended. */
  stopped?: boolean;
};

/** Before the first look. */
export const NO_LOOK: Check = { progress: "none", station: false, odd: false, free: false, status: null, wrongMode: null, faults: [] };

/** What one more look adds to `last`. Asks the robot nothing. */
export function judgeLook(now: Look, last: Check, { req, before, expected, allowSleeping }: Baseline): Check {
  const { status } = now;
  const rooms = req.rooms ?? [];
  const moved = isIn(status, FLOOR);
  // Station work only counts if the robot was not already doing it before the command.
  const station = isIn(status, STATION_START) && status !== before.status;
  // 2.40 may still hold the last room clean, or be filled when the command is accepted: it is
  // proof only when it changed to the requested rooms and the robot also left its starting status.
  const freshConfig = rooms.length > 0 && now.config !== before.config && roomsInConfig(now.config, rooms);
  const roomsOk = freshConfig && status !== null && status !== before.status && !isIn(status, DOCKED_IDLE) && status !== 15 && !isUnfamiliar(status);
  // Station work is how a start with the mop begins; for a dry whole-home start it is not a reaction to the command.
  // A new status this program cannot judge is not a proof of a start, but a second command could disturb the robot.
  const odd = last.odd || (isUnfamiliar(status) && status !== before.status && !(allowSleeping && status === SLEEPING));
  const stationStart = last.station || (station && (req.mode !== 1 || roomsOk));
  // A stop from Mi Home or the robot's own button: the last job is a new one, or the robot is on its way home.
  const newJob = markChanged(before.mark, now.mark);
  const cameBack = status !== null && !isIn(status, STATION_START) && !isUnfamiliar(status) && (newJob || (isIn(status, HOMEWARD) && !isIn(before.status, HOMEWARD)));

  let progress: Progress = last.progress;
  if (moved || (roomsOk && !station)) progress = "running";
  else if (cameBack) progress = "set_off";
  // A new job without a readable status: the robot has set off, whatever it does now.
  else if (odd || stationStart || (status === null && newJob)) progress = "reacted";

  const cm = freshConfig ? configMode(now.config) : null;
  let wrongMode = cm === req.mode ? null : last.wrongMode;
  if (moved && expected.length && !isIn(status, expected) && !isIn(status, ANY_MODE_FLOOR)) wrongMode = { text: statusText(status), status: status! };
  else if (cm !== null && cm !== req.mode && (moved || roomsOk)) wrongMode = { text: MODE_TEXT[cm]!, status: STATUS_OF_MODE[cm]!, mode: cm };

  // A live fault after station work: the start was refused (the watchdog reads station work the same way).
  // A fault listed before the command (or when that list did not read) may just not be cleared yet, e.g.
  // a refilled tank is checked during the pre-wash: it counts only once the station work is over and the
  // robot is back in error or idle on the dock with the fault still listed.
  // In an unfamiliar status a fault tells nothing: the clean may be running.
  const live = progress !== "none" && progress !== "running" && !isUnfamiliar(status) ? (now.faults ?? []) : [];
  const settled = status === 15 || isIn(status, DOCKED_IDLE);
  const faults = live.filter((f) => (settled && stationStart) || (before.faults !== null && !before.faults.includes(f)));
  // Without a reaction the dock may be busy with something else, e.g. a clean from the robot's own schedule that began just now.
  return { progress, station: stationStart, odd, free: status !== null && !station, status, wrongMode, faults };
}

/** From a stop on only the one who sent it looks at the robot (seeHalt), so that the robot is not asked twice as often. */
const stopCame = async (t: Timing) => (await t.cancelled?.().catch(() => null)) === "stopped";

/** Looks at the robot until it has started, came back or refused, the owner stops it, or the time is over. */
async function waitForStart(client: MiotClient, baseline: Baseline, t: Timing, untilMs: number, last: Check): Promise<Check> {
  const props = [P.status, P.faultIds, P.area, P.time, ...(baseline.req.rooms?.length ? [P.cleaningConfig] : [])];
  for (;;) {
    await t.sleep(Math.max(0, Math.min(t.pollMs, untilMs - t.now())));
    if (await stopCame(t)) return { ...last, stopped: true };
    // One failed poll says nothing about the robot: keep waiting.
    const r = await client.getProps(props).catch(() => null);
    // But then the look before it is too old to tell that a second command disturbs nothing.
    last = r ? judgeLook(lookOf(r), last, baseline) : { ...last, free: false };
    if (last.progress === "running" || last.progress === "set_off" || last.faults.length || t.now() >= untilMs) return last;
  }
}

/**
 * How long the program looks before it says that the robot runs in another mode than asked. Five seconds after an
 * X20 Max was sent to one room, 2.40 already listed that room, but with the mode the robot had before the start;
 * then it cleaned in the requested one.
 */
const MODE_SETTLES_MS = 15_000;

/** The robot has started, but as it seems in another mode than asked (`check.wrongMode`): does that stay so? Sends nothing. */
async function settleMode(client: MiotClient, { req, before, expected }: Baseline, check: Check, t: Timing, deadline: number): Promise<Check> {
  const profile = needProfile(client.model);
  const rooms = req.rooms ?? [];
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
    const look = await client.getProps([P.status, P.faultIds, ...(rooms.length ? [P.cleaningConfig] : [])]).then(lookOf, () => null);
    const seen = look?.status ?? null;
    if (!look || seen === null || isUnfamiliar(seen)) continue;
    const floor = isIn(seen, FLOOR);
    if (onFloor && !floor) {
      // Stopped, in error, or washing the mop. A mode that was seen only once is not judged.
      const settled = seen === 15 || isIn(seen, DOCKED_IDLE);
      const faults = (look.faults ?? []).filter((f) => settled || (before.faults !== null && !before.faults.includes(f)));
      return { ...check, status: seen, faults, progress: "left", wrongMode: fits || wrong < 2 ? null : wrongMode };
    }
    status = seen;
    onFloor ||= floor;
    const ours = rooms.length > 0 && roomsInConfig(look.config, rooms);
    fresh ||= ours && look.config !== before.config;
    const cm = ours && fresh ? configMode(look.config) : null;
    let told = true;
    if (floor && expected.length && !isIn(seen, expected) && !isIn(seen, ANY_MODE_FLOOR)) wrongMode = { text: statusText(seen), status: seen };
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

// ---- settings ----

/** What this clean wants the settings to be. */
function wantedSettings(profile: Profile, req: StartRequest): SettingValues {
  return {
    ...(req.carpets === "avoid" ? Object.fromEntries(CARPET_KEYS.filter((k) => hasProp(profile, P[k])).map((k) => [k, CARPET_AVOID[k]])) : {}),
    mode: req.mode,
    ...(req.suction !== undefined ? { suction: req.suction } : {}),
    ...(req.water !== undefined ? { water: req.water } : {}),
    ...(req.passes !== undefined ? { passes: req.passes } : {}),
  };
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

/** `next`: what this clean needs. `back`: what an earlier clean changed and this one does not ask for. `unread`: left alone, for they could not be put back. */
type SettingsPlan = { next: SettingValues; back: SettingValues; unread: SettingKey[] };

function planSettings(want: SettingValues, previous: SettingValues, { leftovers, earlier }: Timing): SettingsPlan {
  const plan: SettingsPlan = { next: {}, back: {}, unread: [] };
  for (const k of ["mode", "suction", "water", "passes"] as const) {
    if (want[k] === undefined) continue;
    if (previous[k] === undefined) plan.unread.push(k);
    else if (previous[k] !== want[k]) plan.next[k] = want[k];
  }
  for (const k of PUT_BACK_FIRST) {
    const left = leftovers?.[k];
    if (left && want[k] === undefined && previous[k] !== undefined && (previous[k] === left.set || previous[k] === earlier?.[k])) plan.back[k] = left.was;
  }
  return plan;
}

/** Writes the plan and adds to `log` what came of it. Returns why the clean must not start, or null. */
async function writePlan(client: MiotClient, mode: CleanMode, { next, back }: SettingsPlan, log: Log): Promise<string | null> {
  const codes = await writeSettings(client, { ...back, ...next });
  if (codes.mode !== undefined && !itemOk(codes.mode)) return `The mode could not be changed to "${MODE_TEXT[mode]}": ${miotErrorText(codes.mode)}.`;
  log.modeChanged = next.mode !== undefined;
  let step = `mode: ${MODE_TEXT[mode]}`;
  for (const k of ["suction", "water", "passes"] as const) {
    if (next[k] === undefined) continue;
    if (itemOk(codes[k]!)) step += `, ${SETTING_LABEL[k]} ${valueText(k, next[k])}`;
    else {
      step += `; ${SETTING_LABEL[k]} was not changed: ${miotErrorText(codes[k]!)}`;
      log.notApplied.push(`${settingText(k, next[k])}: ${miotErrorText(codes[k]!)}`);
    }
  }
  log.steps.push(step);
  for (const k of PUT_BACK_FIRST) {
    if (back[k] === undefined) continue;
    const done = itemOk(codes[k]!);
    log.steps.push(`${done ? "put back after the previous clean" : "could not be put back after the previous clean"}: ${settingText(k, back[k])}`);
    if (!done) log.notApplied.push(`${settingText(k, back[k])} (still changed after the previous clean): ${miotErrorText(codes[k]!)}`);
  }
  return null;
}

// ---- the start commands ----

type Command = { label: string; action: { siid: number; aiid: number }; input: unknown[] };

/** The command and the other one, sent once if the first brought no reaction. */
function commandsFor(client: MiotClient, { mode, rooms }: StartRequest): [Command, Command] {
  if (rooms?.length) {
    // The cloud takes the plain list; the robot itself was seen to take the tagged one. The other one is the second try.
    const list = rooms.join(",");
    const plain = [list];
    const tagged = [{ piid: ROOM_IDS_PIID, value: list }];
    return [
      { label: `room clean ${list}`, action: A.roomClean, input: client.direct ? tagged : plain },
      { label: "second try with another room format", action: A.roomClean, input: client.direct ? plain : tagged },
    ];
  }
  const start = { label: "start of the clean", action: A.start, input: [] };
  return [start, mode === 1 ? { label: 'fallback command "vacuum only"', action: A.startVacuumOnly, input: [] } : { ...start, label: "second start of the clean" }];
}

/**
 * What became of a start command, best first. `unconfirmed`: the robot got it and did not confirm it. `no_answer`: nobody knows
 * whether it arrived. After these three the robot may set off. `overtaken`: a stop came before the command left this computer.
 */
const ANSWERS = ["confirmed", "unconfirmed", "no_answer", "refused", "overtaken"] as const;
type Answer = (typeof ANSWERS)[number];
const arrived = (a: Answer) => a === "confirmed" || a === "unconfirmed";
const mayRun = (a: Answer) => arrived(a) || a === "no_answer";
const better = (a: Answer, b: Answer) => ANSWERS[Math.min(ANSWERS.indexOf(a), ANSWERS.indexOf(b))]!;

async function sendStart(client: MiotClient, { label, action, input }: Command, steps: string[]): Promise<Answer> {
  try {
    const { code } = await client.action(action.siid, action.aiid, input);
    steps.push(`${label}: ${itemOk(code) ? "accepted" : miotErrorText(code)}`);
    if (itemOk(code)) return "confirmed";
    return code === MIOT.unconfirmed ? "unconfirmed" : code === MIOT.overtaken ? "overtaken" : "refused";
  } catch (e) {
    steps.push(`${label}: error (${(e as Error).message})`);
    // These two are refused before they reach the robot.
    return e instanceof AuthError || e instanceof ReloginRequired ? "refused" : "no_answer";
  }
}

/**
 * How the sending went. `answer`: the better one of the two commands. `over`: a stop or "off" ended the start; what to tell the owner.
 * `off`: the automation was turned off; the robot may still act on the first command, so that one is followed up and no other is sent.
 */
type Watched = { answer: Answer; check: Check; over?: string; off?: boolean };

/** Sends the command and looks for the start. Without any reaction it sends the other command, once. */
async function sendAndWatch(client: MiotClient, baseline: Baseline, t: Timing, deadline: number, steps: string[]): Promise<Watched> {
  const [first, second] = commandsFor(client, baseline.req);
  let answer = await sendStart(client, first, steps);
  // Refused: the robot does nothing for it, so the other command may go out without a look.
  let check: Check = { ...NO_LOOK, free: !mayRun(answer), status: baseline.before.status };
  let off = false;
  const endedBy = (text: string): Watched => ({ answer, check, over: text });
  if (answer === "overtaken") return endedBy(CANCELLED_TEXT.stopped);
  if (mayRun(answer)) {
    // The stop is noted before it is sent: one that is not noted by now leaves after this start command.
    if (await stopCame(t)) return endedBy(recalledText(await t.stopAgain?.()));
    // Give the first command most of the time; keep a share for the fallback.
    check = await waitForStart(client, baseline, t, t.now() + Math.max(t.pollMs, Math.round((deadline - t.now()) * 0.6)), check);
    if (check.stopped) return endedBy(recalledText());
  }

  if (check.progress === "reacted" && !check.faults.length && t.now() < deadline) {
    // The station is working on the start: wait for the floor (or a fault), without a second command.
    check = await waitForStart(client, baseline, t, deadline, check);
  } else if (check.progress === "none" && t.now() < deadline) {
    // Also without a reaction: the owner may have stopped the robot before it was seen moving.
    const why = (await t.cancelled?.().catch((e) => {
      // The first command may be running: an error here would read as if nothing had been sent.
      if (mayRun(answer)) return "unknown" as const;
      throw e;
    })) ?? null;
    if (why === "stopped" && mayRun(answer)) return endedBy(recalledText());
    if (why === "stopped" || (why === "off" && !arrived(answer))) return endedBy(CANCELLED_TEXT[why]);
    if (why === "off") {
      off = true;
      steps.push("no second command: the automation was turned off");
    } else if (why || !check.free) {
      steps.push(`no second command: ${why ? "the database did not answer, so a stop may have come meanwhile" : "the robot's state could not be read, or the dock was busy"}`);
      check = await waitForStart(client, baseline, t, deadline, check);
    } else {
      const again = await sendStart(client, second, steps);
      answer = better(answer, again);
      if (again === "overtaken") return endedBy(CANCELLED_TEXT.stopped);
      if (mayRun(again)) {
        if (await stopCame(t)) return endedBy(recalledText(await t.stopAgain?.()));
        check = await waitForStart(client, baseline, t, deadline, check);
      }
    }
  }
  if (check.progress === "running" && check.wrongMode && t.now() < deadline) check = await settleMode(client, baseline, check, t, deadline);
  return check.stopped ? endedBy(recalledText()) : { answer, check, off };
}

// ---- how it ended ----

/** The part of the result that names the end. */
type End = Pick<StartResult, "outcome" | "detail"> & Partial<StartResult>;

/** Why the robot must not be started now, or null. */
function whyNotNow(status: number | null, { allowPaused, allowSleeping }: Timing): End | null {
  if (isIn(status, BUSY) && !(allowPaused && status === 5)) {
    return { outcome: "busy", detail: `The robot is already busy: ${statusText(status)}. Stop it first or wait until it finishes.` };
  }
  if (status === null) return failed("The clean was not started: the robot's state could not be read, so it is not clear whether the robot is free. Nothing was changed.");
  // Any unfamiliar status may be a job; asleep is no obstacle to a start the user asked for.
  if (isUnfamiliar(status) && !(allowSleeping && status === SLEEPING)) {
    return { outcome: "busy", detail: `The clean was not started: ${statusText(status)}. The program does not know whether the robot is free now. Look in Mi Home.` };
  }
  return null;
}

const failed = (detail: string): End => ({ outcome: "failed", detail });
const cancelledEnd = (why: Cancelled): End => ({ outcome: "cancelled", detail: CANCELLED_TEXT[why] });

/** Names the end of a start that was sent (or refused by the robot) and not cancelled. */
function endOf({ answer, check, off }: Watched, req: StartRequest): End {
  const { progress, status, faults } = check;
  const now = statusText(status);
  const wrongMode = check.wrongMode?.status;
  let wrong = "";
  if (check.wrongMode) {
    /** What it was seen doing on the floor; the mode in 2.40 alone does not tell that. */
    const did = check.wrongMode.mode === undefined ? check.wrongMode.status : status;
    const hint = req.mode !== 1 && did === 4 ? "Maybe the mop is not attached, or this is only the beginning of the clean." : "Maybe the rooms have their own settings saved in Mi Home.";
    wrong = `the mode ${progress === "left" ? "was" : "is"} "${check.wrongMode.text}", not "${MODE_TEXT[req.mode]}". ${hint}`;
  }
  if (progress === "left") {
    return { outcome: "started", wrongMode, detail: `The robot started, but it is no longer cleaning the floor (now: ${[now, ...faults.map(faultText)].join(", ")}).${wrong && ` Before that ${wrong}`}` };
  }
  if (progress === "running") return { outcome: "started", wrongMode, detail: wrong ? `The robot started, but ${wrong}` : `The robot started: ${now}.` };
  if (faults.length) {
    const water = faults.some((f) => DEFAULT_WATER_CODES.includes(f)) ? " Refill the water tank and try again." : "";
    // After "set_off" it may have driven, or only washed the mop on the dock: a short last job looks the same.
    return failed(`${progress === "set_off" ? "The start ended with an error" : "The robot did not start"}: ${faults.map(faultText).join(", ")} (now: ${now}).${water}`);
  }
  if (progress === "set_off") {
    return { outcome: "accepted", detail: `The robot set off, but it is no longer cleaning (now: ${now}): it looks like somebody stopped it. The command was not sent again.` };
  }
  if (progress === "reacted") {
    const dock = check.station && !check.odd;
    const what = dock ? `The dock began to work (now: ${now}), but the robot has not set off to clean yet` : `The robot reacted (now: ${now}), but it is not clear whether it is cleaning`;
    return { outcome: "accepted", wrongMode, detail: `${what}. The Worker will check whether the clean started.${wrong && ` Careful: ${wrong}`}` };
  }
  if (arrived(answer) && status === SLEEPING) {
    return {
      outcome: "accepted",
      detail: "The command was sent, but the robot is asleep and has not moved yet. The Worker will check whether it started. If the robot does not wake up, the command may not be sent again: then ask to start the clean once more.",
    };
  }
  if (arrived(answer)) {
    return {
      outcome: "accepted",
      detail: `The command was ${answer === "confirmed" ? "accepted, but" : "sent, but the robot did not confirm it, and"} the robot has not moved yet (now: ${now}). Sometimes it needs up to a minute and a half to wake up. The Worker will check again${off ? "" : " and repeat the command if needed"}.`,
    };
  }
  if (answer === "no_answer") {
    return failed(`There was no answer to the command, and the robot has not moved so far (now: ${now}). It is not clear whether the command arrived: watch whether the robot sets off.`);
  }
  return failed(`The robot did not accept the command (now: ${now}).`);
}

// ---- the whole start ----

/** What the steps leave for the answer. */
type Log = Pick<StartResult, "steps" | "notApplied" | "modeChanged">;

/**
 * Sets the mode, sends the start command and checks that the robot really started (any floor
 * status). If it did not react at all, tries the alternative command once (vacuum-only action for dry whole-home
 * cleans, piid-tagged room ids for room cleans). With `carpets: "avoid"` it starts only once the robot
 * shows the carpet settings. Throws when the robot or the database does not answer before a command that the robot may
 * act on. No error ends a start whose command is out.
 */
export async function startClean(client: MiotClient, req: StartRequest, t: Timing): Promise<StartResult> {
  const profile = needProfile(client.model);
  const lacking = requestProblem(profile, req);
  if (lacking) throw new Error(lacking);
  const deadline = t.now() + t.timeoutMs;
  const want = wantedSettings(profile, req);
  const carpetKeys = CARPET_KEYS.filter((k) => want[k] !== undefined);

  // Read only what this clean needs, so a plain start asks the robot for nothing new.
  const extra = PUT_BACK_FIRST.filter((k) => want[k] !== undefined || !!t.leftovers?.[k]);
  const head = await client.getProps([P.status, P.mode, P.suction, P.area, P.time, P.faultIds, ...(req.rooms?.length ? [P.cleaningConfig] : []), ...extra.map((k) => P[k])]);
  const before = lookOf(head);
  const previous = pickSettings(head, ["mode", "suction", ...extra]);
  const log: Log = { steps: [], notApplied: [], modeChanged: false };
  const end = (e: End): StartResult => ({
    progress: "none",
    sent: false,
    status: before.status,
    unclear: false,
    homeward: isIn(before.status, HOMEWARD),
    previousMode: (previous.mode as number | undefined) ?? null,
    markBefore: before.mark,
    ...log,
    ...e,
  });
  const cancelled = async () => (await t.cancelled?.()) ?? null;
  let why: Cancelled | null;

  const notNow = whyNotNow(before.status, t);
  if (notNow) return end(notNow);
  // A setting whose current value is unknown could never be put back: read it once more, else do not touch it.
  const unread = SETTING_KEYS.filter((k) => want[k] !== undefined && previous[k] === undefined);
  if (unread.length) Object.assign(previous, await readSettings(client, unread));
  if (previous.mode === undefined) return end(failed("The robot's current mode could not be read, so nothing was changed. Try again."));
  if (carpetKeys.some((k) => previous[k] === undefined)) {
    return end(failed("The clean was not started: the robot's current carpet settings could not be read, so there would be nothing to put back afterwards. Nothing was changed."));
  }

  if (req.carpets) {
    if ((why = await cancelled())) return end(cancelledEnd(why));
    // First of all, so that a refusal leaves the other settings alone.
    const problem = await avoidCarpets(client, carpetKeys, previous, t);
    if (problem) return end(failed(`The clean was not started because of the carpet settings: ${problem}.`));
    log.steps.push('carpets: the robot accepted the setting "leave alone"');
  }
  const plan = planSettings(want, previous, t);
  for (const k of plan.unread) {
    log.steps.push(`${SETTING_LABEL[k]} was not changed: the current value could not be read`);
    log.notApplied.push(`${settingText(k, want[k]!)}: the current value could not be read`);
  }
  if (Object.keys(plan.next).length || Object.keys(plan.back).length) {
    // The next start may already run: a mode written now would be the wrong one for it.
    if ((why = await cancelled())) return end(cancelledEnd(why));
    if (Object.keys(plan.next).length) await t.beforeChange?.(previous, plan.next);
    const problem = await writePlan(client, req.mode, plan, log);
    if (problem) return end(failed(problem));
  }

  await t.sending?.();
  // The last question before the command: whatever takes time between the two would let a stop go first and the start after it.
  if ((why = await cancelled())) return end(cancelledEnd(why));
  // Minutes or hours late: the computer was asleep, or the cloud hung. Nobody expects the robot to set off now.
  if (t.now() > deadline + 60_000) return end(failed("The clean was not started: getting ready took too long. Try again."));
  const baseline: Baseline = { req, before, expected: FLOOR_FOR_MODE[req.mode].filter(profile.hasStatus), allowSleeping: !!t.allowSleeping };
  const watched = await sendAndWatch(client, baseline, t, deadline, log.steps);
  const { answer, check, over } = watched;
  if (over) return end({ outcome: "cancelled", progress: check.progress, detail: over, sent: arrived(answer), status: check.status });
  return end({
    progress: check.progress,
    sent: check.progress !== "none" || arrived(answer),
    status: check.status,
    unclear: check.odd && check.progress !== "running" && check.progress !== "left",
    ...endOf(watched, req),
  });
}
