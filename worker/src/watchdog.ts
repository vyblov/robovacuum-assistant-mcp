// The cron job (every 5 minutes):
//   - reads the robot state and keeps a short history of it;
//   - logs new fault codes and changes of the robot's own schedule;
//   - finishes work started earlier: re-sends a start the robot did not act on, and puts the
//     cleaning mode back after a clean the Worker started;
//   - for every scheduled wet clean whose check time has come: if it did not start, starts a dry
//     clean of the whole home instead (once per scheduled slot).
//
// It errs on the side of doing nothing: a dry clean starts only when the history shows that the
// robot sat on the dock the whole time since the scheduled time.
import { forModel, isUnfamiliar, SLEEPING } from "./models.ts";
import { damagedLogin, itemOk, type MiotClient } from "./session.ts";
import { type AutoDryConfig, dueSlots, getConfig, type Slot } from "./schedule.ts";
import {
  addEvent,
  addObservation,
  claimStart,
  decideSlot,
  deleteSetting,
  getSetting,
  getSettings,
  getSlot,
  lastEventOfKind,
  lastObservationBefore,
  type Observation,
  observationsBetween,
  observationsSince,
  observationWithArea,
  prune,
  putClaimed,
  putSetting,
  reclaimSlot,
  releaseStart,
  sawStatusSince,
  type SlotRow,
  type StartInProgress,
  updateSlot,
  whyCancelled,
} from "./store.ts";
import { haltAgain } from "./halt.ts";
import { homeZone, timeZoneText } from "./time.ts";
import {
  ACTIVE,
  CANCELLED_TEXT,
  CLEANING,
  COMMAND_TEXT,
  DOCKED_IDLE,
  FLOOR,
  faultText,
  isIn,
  type JobMark,
  markChanged,
  type RobotState,
  readRooms,
  readSettings,
  readState,
  recalledText,
  SETTING_KEYS,
  type SettingKey,
  type SettingValue,
  type SettingValues,
  settingText,
  type StartRequest,
  type StartResult,
  startClean,
  statusText,
  type Timing,
  writeSettings,
} from "./vacuum.ts";

/** One changed setting: what it was before the clean and what the Worker wrote. */
type Changed = { was: SettingValue; set: SettingValue };
type ChangedSettings = Partial<Record<SettingKey, Changed>>;

/**
 * What the Worker changed and must put back after the clean (the "pending_restore" row). If the robot
 * later shows anything but the value the Worker wrote (`setMode`, `setSuction`, `set`), the owner changed
 * it and the Worker leaves it alone. `more` holds the settings other than mode and suction; rows saved by
 * an older version do not have it.
 */
export type PendingRestore = {
  mode: number | null;
  setMode: number | null;
  suction: number | null;
  setSuction: number | null;
  more?: Partial<Record<Exclude<SettingKey, "mode" | "suction">, Changed>>;
  /** What the Worker had written before `set`: a robot that still shows it did not take `set`, so the owner changed nothing. */
  earlier?: SettingValues;
  sinceMs: number;
  /** Refusals by a free robot, since `failingSinceMs`. */
  failures: number;
  /** The first and the last failed try of this contact with the robot; a row nobody has tried yet has neither. */
  failingSinceMs?: number;
  failedMs?: number;
};
/** What to start. `slotMs`: only for the automation's own dry clean, the time of the scheduled clean it replaces. */
type Plan = { req: StartRequest; label: string; slotMs?: number };
/**
 * `unclear`: after the command the robot showed a status this program cannot judge, so it may have cleaned.
 * `reacted`: the dock began to work for it. `ran`: it looked as if the robot was stopped by hand just after it set off, and
 * the owner was told so. None of them is sent again: a robot that did not set off then was stopped or refused.
 * `homeward`: the robot was on its way to the dock when the start was sent.
 */
export type PendingStart = Plan & { requestedMs: number; attempts: number; mark: JobMark | null; unclear?: boolean; reacted?: boolean; ran?: boolean; homeward?: boolean };

export type TickDeps = {
  client: MiotClient | null;
  /** Why there is no client although a secret exists (a damaged XIAOMI_SESSION). */
  seedError?: string | null;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** TIMEZONE as it is written (homeZone judges it). */
  tz: string;
  /** How long a start may take to show up in the robot status (cron runs can wait longer than tool calls). */
  startTimeoutMs: number;
  pollMs: number;
};

/** How long failed tries go on before the Worker gives up; days without contact are not tries. */
const RESTORE_GIVE_UP_MS = 3 * 86_400_000;
const RESTORE_MAX_FAILURES = 5;
/** So long after the last failed try the counting starts again: the computer or the robot was off meanwhile. */
const RESTORE_NEW_COUNT_MS = 86_400_000;
const PENDING_START_RETRY_MS = 2 * 60_000;
const PENDING_START_GIVE_UP_MS = 20 * 60_000;
/** On top of the time a start is checked for: reading the robot, changing its settings, slow answers. */
const START_IN_PROGRESS_EXTRA_MS = 60_000;
const ERROR_EVENT_REPEAT_MS = 6 * 3_600_000;
const LOW_BATTERY = 20;
/**
 * Longest gap between two observations that still counts as "watched the whole time": one missed
 * 5-minute tick is fine, because a job that ran in the gap still changes the last-job area/duration.
 */
const MAX_GAP_MS = 12 * 60_000;
const SLOT_MAX_ERRORS = 3;
/** The robot left the dock: a job ran (pause alone is not proof, 14 can be drying after an earlier job). */
const AWAY = [...FLOOR, 6, 13] as const;
/** The station worked mid-job (mop washing): proof of a job unless a no-water fault explains it. */
const STATION_JOB = [7, 12] as const;
/** Idle (standby): on the dock the robot shows 2 or 9, so after a stop in the middle of a room this may be the floor. */
const IDLE = 1;
/** Surely on the dock: charging, charged, station work, drying. (Error 15 can also mean stuck on the floor.) */
const AT_DOCK = [2, 9, 7, 12, 14] as const;
/** Statuses that do not tell whether the robot is on the dock: idle, pause, firmware update, error. */
const PLACE_UNKNOWN = [IDLE, 5, 11, 15] as const;

// ---- remembering what a start changed ----

/** The settings of a "pending_restore" row, whichever version wrote it. */
export function changedSettings(r: PendingRestore | null): ChangedSettings {
  if (!r) return {};
  return {
    ...(r.mode !== null && r.setMode !== null ? { mode: { was: r.mode, set: r.setMode } } : {}),
    ...(r.suction !== null && r.setSuction !== null ? { suction: { was: r.suction, set: r.setSuction } } : {}),
    ...r.more,
  };
}

/** The row to save, or null when nothing is left to put back. */
function restoreRow(changed: ChangedSettings, rest: Pick<PendingRestore, "earlier" | "sinceMs" | "failures" | "failingSinceMs" | "failedMs">): PendingRestore | null {
  const { mode, suction, ...more } = changed;
  if (!Object.keys(changed).length) return null;
  return {
    mode: (mode?.was as number | undefined) ?? null,
    setMode: (mode?.set as number | undefined) ?? null,
    suction: (suction?.was as number | undefined) ?? null,
    setSuction: (suction?.set as number | undefined) ?? null,
    ...(Object.keys(more).length ? { more } : {}),
    ...rest,
  };
}

/** 'mode "…" and suction "…"', or null when nothing waits to be put back. */
export function restoreText(changed: ChangedSettings): string | null {
  return (
    SETTING_KEYS.filter((k) => changed[k])
      .map((k) => settingText(k, changed[k]!.was))
      .join(" and ") || null
  );
}

/**
 * Saves what to put back. When starts follow each other the value from before the first one is kept,
 * unless the owner changed the setting in between: then the owner's value is the one to come back to.
 */
export async function rememberRestore(db: D1Database, previous: SettingValues, next: SettingValues, now: number): Promise<void> {
  const row = await getSetting<PendingRestore>(db, "pending_restore");
  const changed = changedSettings(row);
  const earlier = { ...row?.earlier };
  let any = false;
  for (const k of SETTING_KEYS) {
    const from = previous[k];
    const to = next[k];
    if (from === undefined || to === undefined || from === to) continue;
    any = true;
    const ex = changed[k];
    /** The robot shows what the Worker wrote, maybe before a write that failed. */
    const own = !!ex && (from === ex.set || from === earlier[k]);
    // Going back to the first value: the entry stays as it is, in case the robot refuses this write.
    if (own && to === ex.was) continue;
    changed[k] = { was: own ? ex.was : from, set: to };
    if (own) earlier[k] = from;
    else delete earlier[k];
  }
  if (any) await putSetting(db, "pending_restore", restoreRow(changed, { ...(Object.keys(earlier).length ? { earlier } : {}), sinceMs: now, failures: 0 }), now);
}

/**
 * Remembers an unconfirmed start, so the cron can confirm or re-send it. `id`: of its "start_in_progress"
 * row; `retry`: the saved start this one re-sent. Saves nothing when a stop came meanwhile.
 */
async function afterStart(db: D1Database, id: string, res: StartResult, { req, label, slotMs }: Plan, now: number, retry: PendingStart | null): Promise<void> {
  if (!res.sent && (res.status === null || isUnfamiliar(res.status))) {
    // Refused because the status was unclear: an earlier start stays under watch, but is not sent over such a status.
    const earlier = await getSetting<PendingStart>(db, "pending_start");
    if (earlier && res.status !== null) await putClaimed(db, id, "pending_start", { ...earlier, unclear: true }, now);
    return;
  }
  const p: PendingStart = {
    req,
    requestedMs: now,
    attempts: retry?.attempts ?? 0,
    label,
    mark: retry?.mark ?? res.markBefore,
    ...(slotMs !== undefined ? { slotMs } : {}),
    ...(res.unclear ? { unclear: true } : {}),
    ...(res.reacted ? { reacted: true } : {}),
    ...(res.ran ? { ran: true } : {}),
    ...(res.homeward ? { homeward: true } : {}),
  };
  await putClaimed(db, id, "pending_start", res.outcome === "accepted" ? p : null, now);
}

/** A stop came right after the last look: what that look saw is no result any more. */
const asCancelled = (res: StartResult): StartResult => ({ ...res, started: false, outcome: "cancelled", wrongMode: undefined, ran: undefined, detail: res.sent ? recalledText() : CANCELLED_TEXT.stopped });

/**
 * startClean that also records what to restore and what to confirm later. Used by the tools and the cron.
 * Only one start runs at a time, and a stop given while it runs cancels it (cancelStart). `plan` tells what to
 * start; it is called once the start is claimed, so a stop also counts while the rooms are still being read.
 * `retry`: the saved start to send again, with its new number of attempts; not sent if a stop removed it.
 */
export async function startAndRemember(db: D1Database, client: MiotClient, plan: () => Promise<Plan>, t: Timing, retry: PendingStart | null = null): Promise<StartResult> {
  const nothing = { started: false, status: null, previousMode: null, modeChanged: false, markBefore: { area: null, timeS: null }, sent: false, steps: [], notApplied: [] };
  const id = crypto.randomUUID();
  /** Of the automation's own start: nothing more is sent for it once the automation is turned off. */
  let slotMs: number | undefined;
  const cancelled = () => whyCancelled(db, id, slotMs);
  /** Two requests to the cloud may arrive in either order. Straight to the robot one queue keeps the order (local/robot.ts). */
  const stopAgain = async () => {
    const halt = client.direct ? null : await haltAgain(db, client, t.now).catch(() => null);
    if (!halt) return null;
    const again = COMMAND_TEXT[halt.again.command];
    // The cron writes its own line about its starts.
    if (!retry && slotMs === undefined) await addEvent(db, t.now(), "stop_repeated", `The command "${COMMAND_TEXT[halt.command]}" came while a start was on its way to the robot, so the program sent "${again}" after the start.`).catch(() => {});
    return again;
  };
  if (!(await claimStart(db, { id, untilMs: t.now() + t.timeoutMs + START_IN_PROGRESS_EXTRA_MS }, t.now()))) {
    return { ...nothing, outcome: "busy", detail: 'The clean was not started: another start is being sent right now, and it is not clear yet whether the robot has moved, or the program is just putting settings back after a clean or sending a stop once more. Wait half a minute (up to two minutes if the automation is starting a dry clean) or say "stop" first.' };
  }
  try {
    if (retry) {
      // After the claim: a stop given before it has removed the saved start (another one may be saved since), a later one removes the claim.
      const saved = await getSetting<PendingStart>(db, "pending_start");
      if (saved?.requestedMs !== retry.requestedMs) return { ...nothing, outcome: "cancelled", detail: CANCELLED_TEXT.stopped };
      await putClaimed(db, id, "pending_start", retry, t.now());
    }
    const what = await plan();
    slotMs = what.slotMs;
    const saved = await getSettings<{ pending_restore: PendingRestore; last_stop_ms: number }>(db, "pending_restore", "last_stop_ms");
    // A stop that came after handleSlot had looked for one and before the claim.
    if (slotMs !== undefined && (saved.last_stop_ms ?? 0) >= slotMs) return { ...nothing, outcome: "cancelled", detail: CANCELLED_TEXT.stopped };
    const leftovers = changedSettings(saved.pending_restore ?? null);
    const res = await startClean(client, what.req, {
      ...t,
      leftovers,
      earlier: saved.pending_restore?.earlier,
      beforeChange: (prev, next) => rememberRestore(db, prev, next, t.now()),
      cancelled,
      // This start is newer than the last stop: nobody may send that one again. Not before, for a start that is refused changes nothing.
      sending: () => putClaimed(db, id, "halt", null, t.now()),
      stopAgain,
    });
    // Seen between two ticks, so no observation has it (see handleSlot).
    if (res.unclear || isUnfamiliar(res.status)) await putSetting(db, "odd_seen_ms", t.now(), t.now());
    if (res.outcome === "cancelled") {
      // The answer says that nothing is sent again: also not after the automation is turned on once more.
      if (retry) await putClaimed(db, id, "pending_start", null, t.now());
      return res;
    }
    await afterStart(db, id, res, what, t.now(), retry);
    return (await cancelled()) === "stopped" ? asCancelled(res) : res;
  } catch (e) {
    // After a stop nobody should try again because of an error.
    const why = await cancelled();
    if (why) {
      if (retry) await putClaimed(db, id, "pending_start", null, t.now());
      return { ...nothing, outcome: "cancelled", detail: CANCELLED_TEXT[why] };
    }
    throw e;
  } finally {
    await releaseStart(db, id);
  }
}

function timing(deps: TickDeps): Timing {
  return { timeoutMs: deps.startTimeoutMs, pollMs: deps.pollMs, sleep: deps.sleep, now: deps.now };
}

// ---- bookkeeping ----

type CloudErrorNote = { message: string; sinceMs: number; lastEventMs: number };

async function noteError(db: D1Database, now: number, message: string): Promise<void> {
  const prev = await getSetting<CloudErrorNote>(db, "cloud_error");
  const repeat = prev && prev.message === message && now - prev.lastEventMs < ERROR_EVENT_REPEAT_MS;
  if (!repeat) await addEvent(db, now, "cloud_error", message);
  await putSetting(db, "cloud_error", { message, sinceMs: prev?.sinceMs ?? now, lastEventMs: repeat ? prev!.lastEventMs : now }, now);
}

async function clearError(db: D1Database, now: number, prev: CloudErrorNote | undefined): Promise<void> {
  if (!prev) return;
  await deleteSetting(db, "cloud_error");
  await addEvent(db, now, "cloud_ok", "The connection to the robot is back.");
}

async function noteFaults(db: D1Database, now: number, s: RobotState, prev: number[] = []): Promise<void> {
  if (s.faultsFromLatched) return; // the live list did not read, and the last stored fault may be long over
  const cur = [...s.faults].sort((a, b) => a - b);
  if (cur.join(",") === prev.join(",")) return;
  await putSetting(db, "last_faults", cur, now);
  const added = cur.filter((f) => !prev.includes(f));
  const gone = prev.filter((f) => !cur.includes(f));
  const parts = [];
  if (added.length) parts.push(`new faults: ${added.map(faultText).join("; ")}`);
  if (gone.length) parts.push(`gone: ${gone.map(faultText).join("; ")}`);
  await addEvent(db, now, "faults", `The robot (${statusText(s.status)}): ${parts.join(", ")}.`, { faults: cur, status: s.status });
}

/** `lastRead`: when 2.19 was last read before this tick (a tick that did not read it tells nothing about the schedule). */
async function noteSchedule(db: D1Database, now: number, s: RobotState, cfg: AutoDryConfig, prev: string | null = null, lastRead: number | null = null): Promise<void> {
  if (s.scheduleRaw === null) return;
  await putSetting(db, "robot_schedule_read_ms", now, now);
  if (prev === s.scheduleRaw) return;
  await putSetting(db, "robot_schedule_raw", s.scheduleRaw, now);
  if (prev === null) {
    await addEvent(db, now, "robot_schedule", "The program read the schedule stored in the robot itself (the raw data was saved).", { raw: s.scheduleRaw });
    return;
  }
  // The change happened after the last tick that read the old schedule. Times given or confirmed since
  // then may already be the new ones (the owner moved the clean in Mi Home and told Claude before
  // this tick saw it). When that read is more than one missed tick ago nobody knows when it changed:
  // then only a later confirmation counts.
  const confirmed = lastRead !== null && now - lastRead <= MAX_GAP_MS && cfg.timesConfirmedMs > lastRead;
  if (!confirmed) await putSetting(db, "robot_schedule_changed_ms", now, now);
  await addEvent(
    db,
    now,
    "robot_schedule",
    confirmed
      ? "The schedule in the robot itself changed right after the automation settings were updated, so the time in them counts as confirmed. Check whether it matches the new schedule."
      : "The schedule in the robot itself changed. Check whether the time of the wet clean in the automation settings still matches it. Until you confirm it (set_auto_dry), no dry clean will start instead of a scheduled clean.",
    { raw: s.scheduleRaw, previous: prev },
  );
}

/** The last-job area/duration an observation shows. */
const markOf = (o: Observation): JobMark => ({ area: o.area, timeS: o.clean_s });

/** Live faults that mean "no water" (the latched 2.3 never counts). */
function waterFaults(s: RobotState, cfg: AutoDryConfig): number[] {
  return s.faultsFromLatched ? [] : s.faults.filter((f) => cfg.waterCodes.includes(f));
}

/** Was any live fault reported now or since `fromMs`? (Observations keep live faults only.) */
function faultSince(observations: Observation[], fromMs: number, s: RobotState): boolean {
  if (!s.faultsFromLatched && s.faults.length > 0) return true;
  return observations.some((o) => o.at_ms >= fromMs && o.faults.length > 0);
}

type Evidence = "running" | "away" | "station" | "mark" | null;

/**
 * Did a job run since `fromMs`, judging by statuses seen and by the last-job area/duration?
 * `faultExplains`: a fault was reported meanwhile, so station work and a changed duration may be a
 * refused job; then only leaving the dock or a new cleaned area count. A pause alone never counts.
 */
function jobEvidence(observations: Observation[], fromMs: number, before: JobMark | null, s: RobotState, faultExplains: boolean): Evidence {
  if (isIn(s.status, FLOOR)) return "running";
  const seen = observations.filter((o) => o.at_ms >= fromMs);
  if (seen.some((o) => isIn(o.status, AWAY))) return "away";
  if (!faultExplains && seen.some((o) => isIn(o.status, STATION_JOB))) return "station";
  return markChanged(before, { area: s.areaM2, timeS: s.cleaningS }, !faultExplains) ? "mark" : null;
}

// ---- unfinished work ----

/** Returns true when it sent a command (the tick then stops: its robot state is out of date). */
async function handlePendingStart(db: D1Database, client: MiotClient, s: RobotState, cfg: AutoDryConfig, deps: TickDeps): Promise<boolean> {
  const p = await getSetting<PendingStart>(db, "pending_start");
  if (!p) return false;
  const now = deps.now();
  if (isIn(s.status, FLOOR)) {
    await deleteSetting(db, "pending_start");
    const what = p.ran ? `The start that looked stopped (${p.label}) went on after all, or this is another clean` : `The robot did start after all (${p.label})`;
    await addEvent(db, now, "start_confirmed", `${what}: ${statusText(s.status)}.`);
    return false;
  }
  const observations = await observationsSince(db, p.requestedMs);
  const fault = faultSince(observations, p.requestedMs, s);
  // For a start sent on the way home the rest of that way and the washing after it prove nothing: only a new last job does.
  if (!p.ran && jobEvidence(p.homeward ? [] : observations, p.requestedMs, p.mark, s, fault)) {
    // It ran (and maybe finished) between two ticks, or someone else took over: do not send it again.
    await deleteSetting(db, "pending_start");
    await addEvent(db, now, "start_confirmed", `It looks like the robot began the job (${p.label}); there is no need to repeat the command.`);
    return false;
  }
  // Off now, or off and on again since: turning it on does not bring back a start for an earlier slot.
  if (!p.ran && p.slotMs !== undefined && (!cfg.enabled || p.slotMs < cfg.turnedOnMs)) {
    await deleteSetting(db, "pending_start");
    await addEvent(db, now, "start_cancelled", `The automation was turned off, so the program will not send this start again (${p.label}).`);
    return false;
  }
  if (now - p.requestedMs < PENDING_START_RETRY_MS) return false;
  const odd = p.unclear || observations.some((o) => isUnfamiliar(o.status) && o.status !== SLEEPING);
  const giveUp = p.attempts >= 2 || now - p.requestedMs > PENDING_START_GIVE_UP_MS;
  if (odd || p.ran || p.reacted || observations.some((o) => o.status === SLEEPING)) {
    // It may have cleaned, or been stopped or sent home by the owner: a second command could undo that.
    if (!giveUp && !isIn(s.status, DOCKED_IDLE) && s.status !== 5) return false;
    await deleteSetting(db, "pending_start");
    // This was a stop at the robot or in Mi Home, and it counts for the scheduled cleans like a stop command (handleSlot).
    // A fault may explain why the robot did not leave the dock (a refused clean), not why it came back.
    // When the stop came is known only for `ran`; else it may have been just now.
    if ((p.ran || (p.reacted && !fault)) && !odd) await putSetting(db, "hand_stop_ms", p.ran ? p.requestedMs : now, now);
    if (p.ran) return false; // told when it was seen
    await addEvent(
      db,
      now,
      "start_unclear",
      odd
        ? `It is not clear whether the robot cleaned (${p.label}): it was in a state that the program cannot judge. It was not started again. Now: ${statusText(s.status)}.`
        : p.reacted
          ? `The dock had begun to work for this start (${p.label}), but the robot did not set off: somebody may have stopped it, or it refused the clean. It was not started again. Now: ${nowText(s)}.`
          : `The robot was asleep and, it seems, did not start (${p.label}). It was not started again. Now: ${statusText(s.status)}.`,
    );
    return false;
  }
  if (giveUp) {
    await deleteSetting(db, "pending_start");
    await addEvent(db, now, "start_failed", `In the end the robot did not start (${p.label}). Now: ${statusText(s.status)}.`);
    return false;
  }
  // Re-send from the dock, or when a start left it paused without ever moving (on the way home it was moving).
  const pausedNeverMoved = s.status === 5 && !p.homeward && !observations.some((o) => isIn(o.status, FLOOR));
  if (!isIn(s.status, DOCKED_IDLE) && !pausedNeverMoved) return false;
  if (p.req.rooms?.length && p.req.mapUid !== undefined && (await readRooms(client)).mapUid !== p.req.mapUid) {
    await deleteSetting(db, "pending_start");
    await addEvent(db, now, "start_failed", `The robot did not start (${p.label}), and the map has changed since then: the same room numbers may mean other rooms. It was not started again.`);
    return false;
  }
  const res = await startAndRemember(db, client, async () => p, { ...timing(deps), allowPaused: pausedNeverMoved }, { ...p, attempts: p.attempts + 1 });
  if (res.outcome === "cancelled") await addEvent(db, deps.now(), "start_cancelled", `The command was being repeated (${p.label}). ${res.detail}`, { steps: res.steps });
  else if (res.started) await addEvent(db, deps.now(), "start_confirmed", `The command was repeated (${p.label}), and the robot started.`, { steps: res.steps });
  else if (res.ran) await addEvent(db, deps.now(), "start_stopped", `The command was repeated (${p.label}). ${res.detail}`, { steps: res.steps });
  else if (!res.sent && (res.status === null || isUnfamiliar(res.status))) return true; // still under watch (afterStart), the next tick goes on
  else if (res.outcome === "failed" || res.outcome === "busy") {
    await addEvent(db, deps.now(), "start_failed", `The repeated command did not go through (${p.label}): ${res.detail}`, { steps: res.steps });
  }
  return true;
}

/**
 * Error 15 can mean stuck on the floor mid-job. It counts as "at the dock" only when the live error
 * is "no water" alone, or the last status before the error (since `sinceMs`) was on the dock.
 */
async function errorAtDock(db: D1Database, s: RobotState, waterCodes: number[], sinceMs: number): Promise<boolean> {
  if (!s.faultsFromLatched && s.faults.length > 0 && s.faults.every((f) => waterCodes.includes(f))) return true;
  const before = (await observationsSince(db, sinceMs)).reverse().find((o) => o.status !== null && o.status !== 15);
  return !!before && isIn(before.status, AT_DOCK);
}

/** `r`: the row as this tick read it; it is read again once the claim holds. */
async function handlePendingRestore(db: D1Database, client: MiotClient, s: RobotState, cfg: AutoDryConfig, deps: TickDeps, r: PendingRestore | undefined): Promise<void> {
  if (!r) return;
  const now = deps.now();
  if (now - r.sinceMs < 3 * 60_000) return;
  if (isIn(s.status, ACTIVE) || s.status === null || isUnfamiliar(s.status)) return;
  // Stuck in error on the floor: the job may still go on after the owner frees the robot.
  if (s.status === 15 && !(await errorAtDock(db, s, cfg.waterCodes, r.sinceMs))) return;
  const cleaned = await sawStatusSince(db, r.sinceMs, CLEANING);
  if (!cleaned && now - r.sinceMs < 15 * 60_000) return;
  // The same claim as for a start: one that begins now would read a setting just before it is put back.
  const id = crypto.randomUUID();
  if (!(await claimStart(db, { id, untilMs: now + START_IN_PROGRESS_EXTRA_MS, restore: true }, now))) return;
  try {
    const saved = await getSettings<{ pending_restore: PendingRestore; pending_start: PendingStart }>(db, "pending_restore", "pending_start");
    // Else a start came meanwhile.
    if (!saved.pending_start && saved.pending_restore?.sinceMs === r.sinceMs) await putBack(db, client, s, r, id, deps);
  } finally {
    await releaseStart(db, id);
  }
}

async function putBack(db: D1Database, client: MiotClient, s: RobotState, r: PendingRestore, id: string, deps: TickDeps): Promise<void> {
  const now = deps.now();
  const changed = changedSettings(r);
  const only = (keys: SettingKey[]) => Object.fromEntries(keys.map((k) => [k, changed[k]])) as ChangedSettings;
  const keys = SETTING_KEYS.filter((k) => changed[k]);
  const seen: SettingValues = { ...(s.mode !== null ? { mode: s.mode } : {}), ...(s.suction !== null ? { suction: s.suction } : {}) };
  const more = keys.filter((k) => k !== "mode" && k !== "suction");
  if (more.length) Object.assign(seen, await readSettings(client, more).catch(() => ({})));

  /** Not put back yet: the current value does not read, or the robot refused the write. */
  const left: SettingKey[] = [];
  const ownerChanged: SettingKey[] = [];
  const put: SettingValues = {};
  for (const k of keys) {
    const { was, set } = changed[k]!;
    if (seen[k] === undefined) left.push(k);
    else if (seen[k] === was) continue;
    else if (seen[k] === set || seen[k] === r.earlier?.[k]) put[k] = was;
    else ownerChanged.push(k);
  }
  const putKeys = keys.filter((k) => put[k] !== undefined);
  let refused: SettingKey[] = [];
  /** The cloud failed: tried again next tick, and no refusal by the robot. */
  let unanswered = false;
  if (putKeys.length) {
    try {
      const codes = await writeSettings(client, put);
      refused = putKeys.filter((k) => !itemOk(codes[k]!));
    } catch {
      refused = putKeys;
      unanswered = true;
    }
  }
  if (ownerChanged.length) await addEvent(db, now, "mode_restore_skipped", `The program did not put back ${restoreText(only(ownerChanged))}: already changed by hand.`);
  const done = putKeys.filter((k) => !refused.includes(k));
  if (done.length) await addEvent(db, now, "mode_restored", `The program put back ${restoreText(only(done))}, so that the next scheduled clean runs as usual.`);

  // Only real tries count, and only those of this contact: after days without the robot they start again.
  const counted = r.failedMs !== undefined && r.failingSinceMs !== undefined && now - r.failedMs <= RESTORE_NEW_COUNT_MS;
  let failures = counted ? r.failures : 0;
  const failingSinceMs = counted ? r.failingSinceMs! : now;
  if (refused.length) {
    // A robot in error (15) or with a live fault may refuse settings: keep trying until it is free (within RESTORE_GIVE_UP_MS).
    const liveFault = !s.faultsFromLatched && s.faults.length > 0;
    if (isIn(s.status, DOCKED_IDLE) && !liveFault && !unanswered) failures++;
    if (failures >= RESTORE_MAX_FAILURES) {
      await addEvent(db, now, "mode_restore_failed", `The program could not put back ${restoreText(only(refused))}. Check the settings in Mi Home.`);
      refused = [];
    }
  }
  let still = [...left, ...refused];
  if (still.length && now - failingSinceMs > RESTORE_GIVE_UP_MS) {
    await addEvent(db, now, "mode_restore_failed", `The program did not put back ${restoreText(only(still))}: it tried for several days without success. Check the settings in Mi Home.`);
    still = [];
  }
  // Not after a stop: it ended the claim, and the next start may have saved its own row since.
  await putClaimed(db, id, "pending_restore", restoreRow(only(still), { ...(r.earlier ? { earlier: r.earlier } : {}), sinceMs: r.sinceMs, failures, failingSinceMs, failedMs: now }), now);
}

// ---- scheduled slots ----

/**
 * Where the kept history puts the robot just before `atMs`: at the last status that tells the place
 * (pause 5, update 11 and error 15 do not), unless a later observation before `atMs` (or `live`, a mark
 * read just now) shows a new last-job area or duration. Then a job left the dock between two ticks and
 * may be paused or stuck on the floor. A new duration alone counts too (it may only be a refused job
 * that washed the mop): the safe side. Null when no kept status tells the place.
 */
async function placeBefore(db: D1Database, atMs: number, live: JobMark | null = null): Promise<"dock" | "away" | null> {
  const o = await lastObservationBefore(db, atMs, PLACE_UNKNOWN);
  if (!o) return null;
  if (!isIn(o.status, AT_DOCK)) return "away";
  const docked = markOf(o);
  const later = await observationsBetween(db, o.at_ms, atMs);
  if (later.some((x) => markChanged(docked, markOf(x))) || (live !== null && markChanged(docked, live))) return "away";
  return "dock";
}

/**
 * Was the robot surely on the dock just before `atMs`, judged from the kept observations? The last status
 * that tells the place was on the dock, and no observation after it (nor `live`, the mark read now by a
 * caller between two ticks) shows a new last-job mark. False when the history does not tell.
 */
export async function lastPlaceIsDock(db: D1Database, atMs: number, live: JobMark | null = null): Promise<boolean> {
  return (await placeBefore(db, atMs, live)) === "dock";
}

/** The live faults for the end of a sentence, or nothing. */
const andFaults = (s: RobotState) => (s.faultsFromLatched || !s.faults.length ? "" : `; the robot reports: ${s.faults.map(faultText).join("; ")}`);

/** What the robot does now, with its live faults. */
const nowText = (s: RobotState) => `${statusText(s.status)}${andFaults(s)}`;

function reasonText(water: number[], s: RobotState): string {
  if (water.length) return `no water: ${water.map(faultText).join("; ")}`;
  if (s.faultsFromLatched) return "the list of the robot's faults could not be read";
  if (s.faults.length) return `the robot reported: ${s.faults.map(faultText).join("; ")}`;
  return "the robot reported no faults";
}

/** Records the slot's outcome; a slot left for retry is taken over. Returns false if another run decided first. */
async function decide(db: D1Database, slot: Slot, existing: SlotRow | null, outcome: string, detail: string | null, now: number): Promise<boolean> {
  if (existing?.outcome === "retry") {
    if (!(await reclaimSlot(db, slot.key, "retry", outcome, now))) return false;
    await updateSlot(db, slot.key, outcome, detail, now);
    return true;
  }
  return decideSlot(db, { key: slot.key, at_ms: slot.atMs, outcome, detail }, now);
}

/** Do the observations cover the time from just before the slot until now without gaps? */
function coverage(observations: Observation[], atMs: number, now: number): boolean {
  const before = [...observations].reverse().find((o) => o.at_ms <= atMs);
  if (!before) return false;
  const times = observations.filter((o) => o.at_ms >= before.at_ms).map((o) => o.at_ms);
  times.push(now);
  for (let i = 1; i < times.length; i++) if (times[i]! - times[i - 1]! > MAX_GAP_MS) return false;
  return true;
}

const errorCount = (row: SlotRow | null) => Number.parseInt(row?.detail ?? "0", 10) || 0;

/**
 * A run that claimed the slot ("starting") and was cut off before writing the outcome leaves the
 * row stuck. Once it is clearly over, the slot goes back to "retry" (counted as an error).
 */
async function takeOverStuckStart(db: D1Database, slot: Slot, existing: SlotRow, deps: TickDeps): Promise<SlotRow | null> {
  const now = deps.now();
  if (now - existing.decided_ms < Math.max(2 * deps.startTimeoutMs, 4 * 60_000)) return existing;
  if (await getSetting<PendingStart>(db, "pending_start")) return existing; // the start went out and is being followed up
  if (!(await reclaimSlot(db, slot.key, "starting", "retry", now))) return await getSlot(db, slot.key);
  const errors = errorCount(existing) + 1;
  if (errors >= SLOT_MAX_ERRORS) {
    await updateSlot(db, slot.key, "dry_error", "the attempts to start were cut off", now);
    await addEvent(db, now, "auto_dry_failed", `The dry clean instead of the clean at ${slot.time} could not be started in the end: the attempts were cut off.`);
    return await getSlot(db, slot.key);
  }
  await updateSlot(db, slot.key, "retry", String(errors), now);
  return { ...existing, outcome: "retry", detail: String(errors), decided_ms: now };
}

/** What a slot is decided by, read in one statement. */
type SlotSettings = { odd_seen_ms: number; last_stop_ms: number; hand_stop_ms: number; pending_start: PendingStart; start_in_progress: StartInProgress; robot_schedule_changed_ms: number };

async function handleSlot(db: D1Database, client: MiotClient, s: RobotState, cfg: AutoDryConfig, slot: Slot, deps: TickDeps): Promise<boolean> {
  let existing = await getSlot(db, slot.key);
  if (existing?.outcome === "starting") existing = await takeOverStuckStart(db, slot, existing, deps);
  if (existing && existing.outcome !== "retry") return false;
  const now = deps.now();
  const lastChance = now + 5 * 60_000 > slot.atMs + cfg.windowMinutes * 60_000;
  const water = waterFaults(s, cfg);

  const observations = await observationsSince(db, slot.atMs - MAX_GAP_MS);
  const saved = await getSettings<SlotSettings>(db, "odd_seen_ms", "last_stop_ms", "hand_stop_ms", "pending_start", "start_in_progress", "robot_schedule_changed_ms");
  const oddMs = saved.odd_seen_ms ?? 0;
  /** Seen in a status this program cannot judge: maybe the scheduled clean itself. Then nothing, not even a no-water fault, shows that the robot stayed on the dock. */
  const odd = observations.some((o) => o.at_ms >= slot.atMs - 60_000 && isUnfamiliar(o.status)) || oddMs >= slot.atMs - 60_000;
  // A tick that did not learn a usable status watched nothing.
  const covered = coverage(observations.filter((o) => o.status !== null && !isUnfamiliar(o.status)), slot.atMs, now);
  // The last-job area/duration from before the slot, however old: it still shows a job that ran during an outage.
  const ref = observations.findLast((o) => o.at_ms <= slot.atMs && o.area !== null) ?? (await observationWithArea(db, slot.atMs));
  /** The reference was taken just before the slot (not before a long outage). */
  const refNear = !!ref && ref.at_ms >= slot.atMs - MAX_GAP_MS;
  /** With a fault in between only the area tells (see jobEvidence), so it must be known on both sides. */
  const comparable = !!ref && s.areaM2 !== null;
  const mark = ref ? markOf(ref) : null;
  const fromMs = slot.atMs - 60_000;
  const evidence = jobEvidence(observations, fromMs, mark, s, faultSince(observations, fromMs, s));
  if (evidence) {
    // Station work alone, while the live fault list did not read, may still be a refused clean: look again next tick.
    if (evidence === "station" && s.faultsFromLatched && !lastChance) return false;
    if (evidence === "mark" && !refNear) {
      // Only a changed last job against a reference from before an outage: some job ran during the outage,
      // maybe before the slot. Neither "started" nor a dry clean can be justified.
      if (await decide(db, slot, existing, "skipped", "the robot cleaned during a gap in the data", now)) {
        await addEvent(
          db,
          now,
          "auto_dry_skipped",
          `It is not clear whether the scheduled clean at ${slot.time} started: there is no data for that time, and the robot cleaned something during the gap. No dry clean was started.`,
        );
      }
      return false;
    }
    // Whose clean it was is not known: the scheduled one, one the owner started, or a dry clean of this program that the cloud did not confirm.
    const what = evidence === "station" ? "the dock was working, as it does when a wet clean begins" : "the robot was cleaning";
    if (await decide(db, slot, existing, "started", `${what}; it may have been another clean`, now)) {
      const then = existing ? "the program will not try again to start a dry clean" : "no dry clean was started";
      await addEvent(db, now, "schedule_ok", `At about ${slot.time} or later ${what}, so ${then} instead of the scheduled clean.`);
    }
    return false;
  }
  // The owner did not want the robot to clean then. Any stop since the scheduled time counts: what it was for is not known.
  const byCommand = (saved.last_stop_ms ?? 0) >= slot.atMs;
  if (byCommand || (saved.hand_stop_ms ?? 0) >= slot.atMs) {
    if (await decide(db, slot, existing, "skipped", byCommand ? "stopped by a command" : "the robot may have been stopped by hand", now)) {
      const what = byCommand ? `A stop command came at ${slot.time} or later` : `Somebody may have stopped the robot by hand at about ${slot.time} or later`;
      await addEvent(db, now, "auto_dry_skipped", `${what}, so no dry clean was started instead of the scheduled clean.`);
    }
    return false;
  }
  // A start (usually the owner's own) is being checked or waits to be confirmed: never send the dry clean over it.
  if (saved.pending_start || (saved.start_in_progress?.untilMs ?? 0) > now) {
    if (lastChance && (await decide(db, slot, existing, "skipped", "another start is not confirmed yet", now))) {
      await addEvent(db, now, "auto_dry_skipped", `The scheduled clean at ${slot.time} did not start, but no dry clean was started: the robot has not confirmed another start yet.`);
    }
    return false;
  }
  // The robot's own schedule changed after the automation was set: its times here may be out of date
  // (a moved wet clean would run as well). Wait until the owner confirms them with set_auto_dry; the slot
  // is decided only at the end of the window, so a confirmation made meanwhile still counts for it.
  if ((saved.robot_schedule_changed_ms ?? 0) > cfg.timesConfirmedMs) {
    if (lastChance && (await decide(db, slot, existing, "skipped", "the robot's schedule changed", now))) {
      await addEvent(
        db,
        now,
        "auto_dry_skipped",
        `The scheduled clean at ${slot.time} did not start, but no dry clean was started: the schedule in the robot itself changed (or another robot was connected) after the automation was set up. Check the time of the wet clean and confirm it (set_auto_dry).`,
      );
    }
    return false;
  }
  if (odd || (!covered && (water.length === 0 || !comparable))) {
    // No continuous history since the scheduled time (cloud trouble, fresh setup): do not guess.
    // Later ticks may still see the job; give up at the end of the window.
    if (lastChance && odd && (await decide(db, slot, existing, "skipped", "a state unknown to the program", now))) {
      await addEvent(db, now, "auto_dry_skipped", `It is not clear whether the scheduled clean at ${slot.time} started: the robot was in a state that the program cannot judge. No dry clean was started.`);
    } else if (lastChance && (await decide(db, slot, existing, "skipped", "no data", now))) {
      await addEvent(db, now, "auto_dry_skipped", `It is not clear whether the scheduled clean at ${slot.time} started: there is no data about the robot for that time. No dry clean was started.`);
    }
    return false;
  }

  // Paused while out of water, or in error 15: the refused scheduled job, waiting on the dock for a refill.
  // On the dock if it was there right before the slot, or if the last observation before the slot or the
  // live error is "no water" alone; in every case only when the last status before the slot that tells the
  // place was not away from the dock, with no new job mark after it. (A job paused or stuck on the floor
  // before the slot is the owner's: leave it. Error 15 with only 210024 can be a job whose tank ran dry
  // on the floor.) Nothing was seen moving since: `prior` is the last observation before the slot, the
  // rest are in jobEvidence.
  const prior = [...observations].reverse().find((o) => o.at_ms < slot.atMs) ?? null;
  // Error 15 can count as the dock only when the error was "no water" alone (stuck on the floor has its own code).
  const priorOnDock =
    !!prior && (isIn(prior.status, AT_DOCK) || (prior.status === 15 && prior.faults.length > 0 && prior.faults.every((f) => cfg.waterCodes.includes(f))));
  const waterOnlyNow = water.length > 0 && water.length === s.faults.length;
  // (When `prior` itself is at the dock, placeBefore finds it and says "dock".)
  let placeP: Promise<"dock" | "away" | null> | null = null;
  const place = () => (placeP ??= placeBefore(db, slot.atMs));
  const onDock = async () => (priorOnDock || waterOnlyNow) && (await place()) !== "away";
  // A pause is a job's state: unless the observation right before the slot already showed the dock, the
  // kept history must show the dock (no history at all, as after a first deploy or a prune, is not enough).
  const pausedNoJob =
    s.status === 5 && water.length > 0 && (priorOnDock ? (await place()) !== "away" : waterOnlyNow && (await place()) === "dock");
  const errorOnDock = s.status === 15 && (await onDock());
  // Idle with a fault that is not "no water", now or since the slot (or a fault list that did not read): it may
  // have left the dock and got stuck between two ticks, which jobEvidence does not tell from a refused job.
  const otherFault = s.faults.length > water.length || observations.some((o) => o.at_ms >= fromMs && o.faults.some((f) => !cfg.waterCodes.includes(f)));
  const idleOnDock = s.status === IDLE && !otherFault && (await place()) === "dock";
  const docked = isIn(s.status, [2, 9]) || idleOnDock || errorOnDock || pausedNoJob;
  // Quiet hours already on at the slot time do not hold the fallback back; only a reference from just before the slot can tell.
  const quietNow = s.dndActive === true && observations.findLast((o) => o.at_ms <= slot.atMs)?.dnd !== true;
  if (!docked || quietNow) {
    // The station is washing or drying, the robot is moving, updating or offline, or quiet hours began: decide later.
    const why = (quietNow ? "quiet hours began" : s.status === IDLE ? "the robot is idle, but it is not clear whether it is on the dock" : statusText(s.status)) + andFaults(s);
    if (lastChance && (await decide(db, slot, existing, "skipped", why, now))) {
      await addEvent(db, now, "auto_dry_skipped", `The scheduled clean at ${slot.time} did not start, but no dry clean was started: ${why}.`);
    }
    return false;
  }
  if (s.battery !== null && s.battery < LOW_BATTERY && !lastChance) return false; // let it charge first

  if (cfg.trigger === "water" && water.length === 0) {
    if (s.faultsFromLatched && !lastChance) return false; // the live fault list did not read: try next tick
    if (await decide(db, slot, existing, "not_started", s.faults.join(",") || null, now)) {
      await addEvent(
        db,
        now,
        "auto_dry_not_needed",
        `The scheduled clean at ${slot.time} did not start (${reasonText(water, s)}). No dry clean was started: the automation is set to "only when there is no water".`,
        { faults: s.faults, status: s.status },
      );
    }
    return false;
  }

  // Claim the slot before acting, so overlapping runs never start twice.
  if (!(await decide(db, slot, existing, "starting", existing?.detail ?? null, now))) return false;
  const req: StartRequest = { mode: 1, ...(cfg.suction ? { suction: cfg.suction } : {}) };
  /** Nothing reached the robot: try again on a later tick, a few times. */
  const retryLater = async (why: string, steps?: string[]) => {
    const errors = (existing?.outcome === "retry" ? errorCount(existing) : 0) + 1;
    const more = errors < SLOT_MAX_ERRORS && !lastChance;
    const reason = why.replace(/\.$/, "");
    // Not "starting" any more: the automation was turned off meanwhile (endRetries), so there is no other try to promise.
    const later = more && (await reclaimSlot(db, slot.key, "starting", "retry", deps.now(), String(errors)));
    if (!more) await updateSlot(db, slot.key, "dry_error", reason, deps.now());
    await addEvent(
      db,
      deps.now(),
      "auto_dry_failed",
      `The scheduled clean at ${slot.time} did not start, and the dry clean could not be started: ${reason}.${later ? " The program will try again in 5 minutes." : more ? " The program will not try again: the automation was turned off." : ""}`,
      steps ? { steps } : undefined,
    );
  };
  let res: StartResult;
  try {
    res = await startAndRemember(db, client, async () => ({ req, label: `dry clean instead of the clean at ${slot.time}`, slotMs: slot.atMs }), { ...timing(deps), allowPaused: pausedNoJob });
  } catch (e) {
    await retryLater((e as Error).message); // startClean throws only before any start command
    return true;
  }
  if (res.outcome === "cancelled") {
    await updateSlot(db, slot.key, "dry_cancelled", res.detail, deps.now());
    await addEvent(db, deps.now(), "auto_dry", `The scheduled clean at ${slot.time} did not start (${reasonText(water, s)}). The program was starting a dry clean instead. ${res.detail}`, { steps: res.steps });
    return true;
  }
  if (!res.sent && (res.outcome === "failed" || res.outcome === "busy")) {
    await retryLater(res.detail, res.steps);
    return true;
  }
  const after = deps.now();
  const outcome = res.outcome === "started" ? "dry_started" : res.outcome === "accepted" ? "dry_accepted" : "dry_failed";
  await updateSlot(db, slot.key, outcome, res.detail, after);
  const what = res.started
    ? "A dry clean of the whole home was started."
    : res.ran
      ? `The start of a dry clean of the whole home was sent. ${res.detail}`
      : res.outcome === "accepted"
        ? "The start of a dry clean of the whole home was sent; the robot has not moved yet, the program will check in a few minutes."
        : `The dry clean could not be started: ${res.detail}`;
  await addEvent(db, after, res.outcome === "failed" || res.outcome === "busy" ? "auto_dry_failed" : "auto_dry", `The scheduled clean at ${slot.time} did not start (${reasonText(water, s)}). ${what}`, {
    faults: s.faults,
    status_before: s.status,
    steps: res.steps,
  });
  return true;
}

type TickSettings = { cloud_error: CloudErrorNote; last_faults: number[]; robot_schedule_read_ms: number; robot_schedule_raw: string; pending_restore: PendingRestore };

export type TickReport = { ok: boolean; status: number | null; acted: boolean; error?: string };

export async function runTick(db: D1Database, deps: TickDeps): Promise<TickReport> {
  const now = deps.now();
  await prune(db, now);
  const zone = homeZone(deps.tz);
  const zoneText = timeZoneText(zone);
  // Every check finds the same: said once, and again when the value changed but is still no time zone.
  if (zoneText && (await lastEventOfKind(db, "timezone"))?.message !== zoneText) await addEvent(db, now, "timezone", zoneText);
  let client = deps.client;
  if (!client) {
    if (deps.seedError) await noteError(db, now, `The automation does not work. ${damagedLogin(deps.seedError)}`);
    return { ok: false, status: null, acted: false, error: deps.seedError ?? "no Xiaomi session" };
  }

  try {
    client = forModel(client);
    await client.prepare?.();
  } catch (e) {
    // Not a supported model (nothing is sent to it), or the saved login does not load.
    await noteError(db, now, `The automation does not work. ${(e as Error).message}`);
    return { ok: false, status: null, acted: false, error: (e as Error).message };
  }
  let state: RobotState;
  try {
    state = await readState(client);
  } catch (e) {
    await noteError(db, now, `The robot's state could not be read: ${(e as Error).message}`);
    return { ok: false, status: null, acted: false, error: (e as Error).message };
  }
  // One read for all of these: the free plan allows 50 statements in one run.
  const saved = await getSettings<TickSettings>(db, "cloud_error", "last_faults", "robot_schedule_read_ms", "robot_schedule_raw", "pending_restore");
  await clearError(db, now, saved.cloud_error);
  await addObservation(db, {
    at_ms: now,
    status: state.status,
    // Live faults only: the latched 2.3 stays set after a refill and would look like a fresh fault.
    faults: state.faultsFromLatched ? [] : state.faults,
    mode: state.mode,
    battery: state.battery,
    area: state.areaM2,
    clean_s: state.cleaningS,
    dnd: state.dndActive,
  });
  await noteFaults(db, now, state, saved.last_faults);

  try {
    const cfg = await getConfig(db);
    await noteSchedule(db, now, state, cfg, saved.robot_schedule_raw, saved.robot_schedule_read_ms);
    if (await handlePendingStart(db, client, state, cfg, deps)) return { ok: true, status: state.status, acted: true };
    await handlePendingRestore(db, client, state, cfg, deps, saved.pending_restore);
    if (!cfg.enabled || zone.problem) return { ok: true, status: state.status, acted: false };
    for (const slot of dueSlots(cfg, deps.now(), zone.tz)) {
      if (await handleSlot(db, client, state, cfg, slot, deps)) return { ok: true, status: state.status, acted: true };
    }
  } catch (e) {
    const message = `Error during the check: ${(e as Error).message}`;
    const last = await lastEventOfKind(db, "tick_error");
    if (last?.message !== message || deps.now() - last.at_ms >= ERROR_EVENT_REPEAT_MS) await addEvent(db, deps.now(), "tick_error", message);
    return { ok: false, status: state.status, acted: false, error: (e as Error).message };
  }
  return { ok: true, status: state.status, acted: false };
}
