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
import { type AutoDryConfig, dueSlots, getConfig, type Slot, unconfirmedChangeMs } from "./schedule.ts";
import { ASKS_HISTORY, AT_DOCK, closingOf, faultSince, jobEvidence, judge, markOf, MAX_GAP_MS, missedText, nowText, PLACE_UNKNOWN, type SlotFacts, type SlotSigns, slotSigns } from "./slot.ts";
import {
  addEvent,
  addObservation,
  type Alert,
  claimStart,
  decideSlot,
  deleteSetting,
  endSetting,
  getSetting,
  getSettings,
  getSlot,
  lastEventOfKind,
  lastObservationBefore,
  moveSlot,
  observationsBetween,
  observationsSince,
  observationWithArea,
  prune,
  putClaimed,
  putSetting,
  releaseStart,
  sawStatusSince,
  type SlotOutcome,
  type SlotRow,
  twice,
  updateSlot,
  whyCancelled,
} from "./store.ts";
import { haltAfter } from "./halt.ts";
import { CANCELLED_TEXT, type JobMark, markChanged, recalledText, startClean, type StartRequest, type StartResult, stoppedByHand, type Timing } from "./start.ts";
import { homeZone, timeZoneText } from "./time.ts";
import {
  ACTIVE,
  CLEANING,
  DOCKED_IDLE,
  FLOOR,
  faultText,
  isIn,
  type RobotState,
  readRooms,
  readSettings,
  readState,
  SETTING_KEYS,
  type SettingKey,
  type SettingValue,
  type SettingValues,
  settingText,
  statusText,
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
const SLOT_MAX_TRIES = 3;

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
  const row = await getSetting(db, "pending_restore");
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
  if (any) await putSetting(db, "pending_restore", restoreRow(changed, { ...(Object.keys(earlier).length ? { earlier } : {}), sinceMs: now, failures: 0 })!, now);
}

/**
 * Remembers an unconfirmed start, so the cron can confirm or re-send it. `id`: of its "start_in_progress"
 * row; `retry`: the saved start this one re-sent. Saves nothing when a stop came meanwhile.
 */
async function afterStart(db: D1Database, id: string, res: StartResult, { req, label, slotMs }: Plan, now: number, retry: PendingStart | null): Promise<void> {
  if (!res.sent && (res.status === null || isUnfamiliar(res.status))) {
    // Refused because the status was unclear: an earlier start stays under watch, but is not sent over such a status.
    const earlier = await getSetting(db, "pending_start");
    if (earlier && res.status !== null) await putClaimed(db, id, "pending_start", { ...earlier, unclear: true }, now);
    return;
  }
  // Nothing was sent, because the robot or the dock is busy, maybe with the start before this one: that stays under watch.
  if (res.outcome === "busy" && !retry) return;
  const p: PendingStart = {
    req,
    requestedMs: now,
    attempts: retry?.attempts ?? 0,
    label,
    mark: retry?.mark ?? res.markBefore,
    ...(slotMs !== undefined ? { slotMs } : {}),
    ...(res.unclear ? { unclear: true } : {}),
    // Not for a start sent on the way home: washing after that is how the clean before ends, no reason to give this start up (handlePendingStart).
    ...(res.progress !== "none" && !res.homeward ? { reacted: true } : {}),
    ...(res.progress === "set_off" ? { ran: true } : {}),
    ...(res.homeward ? { homeward: true } : {}),
  };
  await putClaimed(db, id, "pending_start", res.outcome === "accepted" ? p : null, now);
}

/** For the answer to a start that was refused as busy: the start before it may be another clean than the one asked for now. */
async function mayRepeat(db: D1Database): Promise<string> {
  const p = await getSetting(db, "pending_start");
  return !p || p.ran || p.reacted || p.unclear ? "" : ` The program may still send the start before this one again (${p.label}): say "stop" if you do not want that.`;
}

/** A stop came right after the last look: what that look saw is no result any more. */
const asCancelled = (res: StartResult): StartResult => ({ ...res, outcome: "cancelled", wrongMode: undefined, detail: res.sent ? recalledText() : CANCELLED_TEXT.stopped });

/**
 * startClean that also records what to restore and what to confirm later. Used by the tools and the cron.
 * Only one start runs at a time, and a stop given while it runs cancels it (cancelStart). `plan` tells what to
 * start; it is called once the start is claimed, so a stop also counts while the rooms are still being read.
 * `retry`: the saved start to send again, with its new number of attempts; not sent if a stop removed it.
 */
export async function startAndRemember(db: D1Database, client: MiotClient, plan: () => Promise<Plan>, t: Timing, retry: PendingStart | null = null): Promise<StartResult> {
  const nothing: Omit<StartResult, "outcome" | "detail"> = { progress: "none", sent: false, status: null, unclear: false, homeward: false, steps: [], notApplied: [], previousMode: null, modeChanged: false, markBefore: { area: null, timeS: null } };
  const id = crypto.randomUUID();
  /** Of the automation's own start: nothing more is sent for it once the automation is turned off. */
  let slotMs: number | undefined;
  /** Once the command is out. */
  let out: StartResult | null = null;
  const cancelled = () => whyCancelled(db, id, slotMs);
  // The cron writes its own line about its starts.
  const stopAgain = async () => (await haltAfter(db, client, t.now, "the start", !retry && slotMs === undefined))?.again ?? null;
  if (!(await claimStart(db, { id, untilMs: t.now() + t.timeoutMs + START_IN_PROGRESS_EXTRA_MS }, t.now()))) {
    if ((await getSetting(db, "start_in_progress"))?.halt) return { ...nothing, outcome: "busy", detail: "The clean was not started: the stop is just being sent once more. Try again in a few seconds." };
    return { ...nothing, outcome: "busy", detail: 'The clean was not started: another start is being sent right now, and it is not clear yet whether the robot has moved, or the program is just putting settings back after a clean. Wait half a minute (up to two minutes if the automation is starting a dry clean) or say "stop" first.' };
  }
  try {
    if (retry) {
      // After the claim: a stop given before it has removed the saved start (another one may be saved since), a later one removes the claim.
      const saved = await getSetting(db, "pending_start");
      if (saved?.requestedMs !== retry.requestedMs) return { ...nothing, outcome: "cancelled", detail: CANCELLED_TEXT.stopped };
      await putClaimed(db, id, "pending_start", retry, t.now());
    }
    const what = await plan();
    slotMs = what.slotMs;
    const saved = await getSettings(db, "pending_restore", "last_stop_ms");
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
    if (res.sent) out = res;
    // Seen between two ticks, so no observation has it (see slotSigns).
    if (res.unclear || isUnfamiliar(res.status)) await twice(() => putSetting(db, "odd_seen_ms", t.now(), t.now()));
    if (res.outcome === "cancelled") {
      // The answer says that nothing is sent again: also not after the automation is turned on once more.
      if (retry) await twice(() => putClaimed(db, id, "pending_start", null, t.now()));
      return res;
    }
    await twice(() => afterStart(db, id, res, what, t.now(), retry));
    // Saved by now: an error here changes nothing.
    if ((await twice(cancelled).catch(() => null)) === "stopped") return asCancelled(res);
    return res.outcome === "busy" ? { ...res, detail: res.detail + (await mayRepeat(db).catch(() => "")) } : res;
  } catch (e) {
    // Only saving it failed. An error would read as if nothing had been sent, and the automation would send it again. That is right
    // only for its own first start on which the robot did nothing: no saved start follows that one up, and the next check looks
    // whether the robot has cleaned before it sends another.
    const nobodyFollows = slotMs !== undefined && !retry && out?.outcome === "accepted" && out.progress === "none";
    if (out && !nobodyFollows) return { ...out, detail: `${out.detail} This could not be saved (${(e as Error).message}), so the program may not check this start again: look at the robot.` };
    // After a stop nobody should try again because of an error.
    const why = await cancelled();
    if (why) {
      if (retry) await putClaimed(db, id, "pending_start", null, t.now());
      return { ...nothing, outcome: "cancelled", detail: CANCELLED_TEXT[why] };
    }
    throw e;
  } finally {
    await twice(() => releaseStart(db, id)).catch(() => {}); // the claim ends by itself too (untilMs)
  }
}

function timing(deps: TickDeps): Timing {
  return { timeoutMs: deps.startTimeoutMs, pollMs: deps.pollMs, sleep: deps.sleep, now: deps.now };
}

// ---- bookkeeping ----

export type CloudErrorNote = { message: string; sinceMs: number; lastEventMs: number };

async function noteError(db: D1Database, now: number, message: string): Promise<void> {
  const prev = await getSetting(db, "cloud_error");
  const repeat = prev && prev.message === message && now - prev.lastEventMs < ERROR_EVENT_REPEAT_MS;
  if (!repeat) await addEvent(db, now, "cloud_error", message);
  await putSetting(db, "cloud_error", { message, sinceMs: prev?.sinceMs ?? now, lastEventMs: repeat ? prev!.lastEventMs : now }, now);
}

async function clearError(db: D1Database, now: number, prev: CloudErrorNote | undefined): Promise<void> {
  if (!prev) return;
  await endSetting(db, "cloud_error", now, "cloud_ok", "The connection to the robot is back.");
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
    // Without a time there is no dry clean that this could hold back. Whether the times are confirmed is looked at when the message goes out.
    { raw: s.scheduleRaw, previous: prev, alert: cfg.enabled && cfg.times.length ? "schedule" : undefined },
  );
}

// ---- unfinished work ----

/** What speaks against the automation's own start now, though it did not at the first try (RULES in slot.ts). The rest of those rules handlePendingStart checks itself. */
async function newObstacle(db: D1Database, s: RobotState, cfg: AutoDryConfig, slotMs: number): Promise<string | null> {
  if (s.dndActive === true && (await lastObservationBefore(db, slotMs + 1, []))?.dnd !== true) return "quiet hours have begun";
  return (await unconfirmedChangeMs(db, cfg)) === null ? null : "the schedule in the robot itself has changed";
}

/** Returns true when it sent a command (the tick then stops: its robot state is out of date). */
async function handlePendingStart(db: D1Database, client: MiotClient, s: RobotState, cfg: AutoDryConfig, deps: TickDeps): Promise<boolean> {
  const p = await getSetting(db, "pending_start");
  if (!p) return false;
  const now = deps.now();
  /** The owner got an answer about a start of their own, and none about one of the automation. */
  const [never, recalled] = p.slotMs === undefined ? [] : (["dry", "moving"] as const);
  const end = (kind: string, message: string, alert?: Alert) => endSetting(db, "pending_start", now, kind, message, alert && { alert });
  if (isIn(s.status, FLOOR)) {
    const what = p.ran ? `The start that looked stopped (${p.label}) went on after all, or this is another clean` : `The robot did start after all (${p.label})`;
    await end("start_confirmed", `${what}: ${statusText(s.status)}.`);
    return false;
  }
  const observations = await observationsSince(db, p.requestedMs);
  const fault = faultSince(observations, p.requestedMs, s);
  // For a start sent on the way home the rest of that way and the washing after it prove nothing: only a new last job does.
  if (!p.ran && jobEvidence(p.homeward ? [] : observations, p.requestedMs, p.mark, s, fault)) {
    // It ran (and maybe finished) between two ticks, or someone else took over: do not send it again.
    await end("start_confirmed", `It looks like the robot began the job (${p.label}); there is no need to repeat the command.`);
    return false;
  }
  // Off now, or off and on again since: turning it on does not bring back a start for an earlier slot.
  if (!p.ran && p.slotMs !== undefined && (!cfg.enabled || p.slotMs < cfg.turnedOnMs)) {
    await end("start_cancelled", `The automation was turned off, so the program will not send this start again (${p.label}).`);
    return false;
  }
  if (now - p.requestedMs < PENDING_START_RETRY_MS) return false;
  const odd = p.unclear || observations.some((o) => isUnfamiliar(o.status) && o.status !== SLEEPING);
  const giveUp = p.attempts >= 2 || now - p.requestedMs > PENDING_START_GIVE_UP_MS;
  if (odd || p.ran || p.reacted || observations.some((o) => o.status === SLEEPING)) {
    // It may have cleaned, or been stopped or sent home by the owner: a second command could undo that.
    if (!giveUp && !isIn(s.status, DOCKED_IDLE) && s.status !== 5) return false;
    // This was a stop at the robot or in Mi Home, and it counts for the scheduled cleans like a stop command (slotSigns).
    // A fault may explain why the robot did not leave the dock (a refused clean), not why it came back.
    // When the stop came is known only for `ran`; else it may have been just now.
    if ((p.ran || (p.reacted && !fault)) && !odd) await putSetting(db, "hand_stop_ms", p.ran ? p.requestedMs : now, now);
    if (p.ran) {
      await deleteSetting(db, "pending_start"); // told when it was seen
      return false;
    }
    await end(
      "start_unclear",
      odd
        ? `It is not clear whether the robot cleaned (${p.label}): it was in a state that the program cannot judge. It was not started again. Now: ${statusText(s.status)}.`
        : p.reacted
          ? `The dock had begun to work for this start (${p.label}), but the robot did not set off: somebody may have stopped it, or it refused the clean. It was not started again. Now: ${nowText(s)}.`
          : `The robot was asleep and, it seems, did not start (${p.label}). It was not started again. Now: ${statusText(s.status)}.`,
      odd ? undefined : never,
    );
    return false;
  }
  if (giveUp) {
    await end("start_failed", `In the end the robot did not start (${p.label}). Now: ${statusText(s.status)}.`, never);
    return false;
  }
  // Re-send from the dock, or when a start left it paused without ever moving (on the way home it was moving).
  const pausedNeverMoved = s.status === 5 && !p.homeward && !observations.some((o) => isIn(o.status, FLOOR));
  if (!isIn(s.status, DOCKED_IDLE) && !pausedNeverMoved) return false;
  if (p.req.rooms?.length && p.req.mapUid !== undefined && (await readRooms(client)).mapUid !== p.req.mapUid) {
    await end("start_failed", `The robot did not start (${p.label}), and the map has changed since then: the same room numbers may mean other rooms. It was not started again.`);
    return false;
  }
  const against = p.slotMs === undefined ? null : await newObstacle(db, s, cfg, p.slotMs);
  if (against) {
    await end("start_failed", `The robot did not start (${p.label}), and ${against} since then. It was not started again.`, never);
    return false;
  }
  const res = await startAndRemember(db, client, async () => p, { ...timing(deps), allowPaused: pausedNeverMoved }, { ...p, attempts: p.attempts + 1 });
  if (res.outcome === "cancelled") await addEvent(db, deps.now(), "start_cancelled", `The command was being repeated (${p.label}). ${res.detail}`, { steps: res.steps, alert: res.sent ? recalled : undefined });
  else if (res.outcome === "started") await addEvent(db, deps.now(), "start_confirmed", `The command was repeated (${p.label}), and the robot started.`, { steps: res.steps });
  else if (stoppedByHand(res)) await addEvent(db, deps.now(), "start_stopped", `The command was repeated (${p.label}). ${res.detail}`, { steps: res.steps });
  else if (!res.sent && (res.status === null || isUnfamiliar(res.status))) return true; // still under watch (afterStart), the next tick goes on
  else if (res.outcome === "failed" || res.outcome === "busy") {
    await addEvent(db, deps.now(), "start_failed", `The repeated start came to nothing (${p.label}): ${res.detail}`, { steps: res.steps, alert: never });
  }
  return true;
}

/** The robot's own tank: it also runs dry in the middle of a room. What the dock lacks, the robot learns on the dock. */
const OWN_TANK_EMPTY = 210024;

/**
 * Error 15 can mean stuck on the floor mid-job. It counts as "at the dock" only when nothing but the dock's water is
 * missing, or when the history puts the robot there and the last-job mark does not show that it has left since.
 */
async function errorAtDock(db: D1Database, s: RobotState, waterCodes: number[], now: number): Promise<boolean> {
  if (!s.faultsFromLatched && s.faults.some((f) => f !== OWN_TANK_EMPTY) && s.faults.every((f) => waterCodes.includes(f))) return true;
  return lastPlaceIsDock(db, now, { area: s.areaM2, timeS: s.cleaningS });
}

/** Is the clean that changed the settings over, so that they may go back? A robot stuck in error on the floor may still go on after the owner frees it. */
async function mayPutBack(db: D1Database, s: RobotState, cfg: AutoDryConfig, now: number): Promise<boolean> {
  if (isIn(s.status, ACTIVE) || s.status === null || isUnfamiliar(s.status)) return false;
  return s.status !== 15 || errorAtDock(db, s, cfg.waterCodes, now);
}

/** `r`: the row as this tick read it; it is read again once the claim holds, and so is the robot. */
async function handlePendingRestore(db: D1Database, client: MiotClient, s: RobotState, cfg: AutoDryConfig, deps: TickDeps, r: PendingRestore | undefined): Promise<void> {
  if (!r) return;
  const now = deps.now();
  if (now - r.sinceMs < 3 * 60_000) return;
  if (!(await mayPutBack(db, s, cfg, now))) return;
  const cleaned = await sawStatusSince(db, r.sinceMs, CLEANING);
  if (!cleaned && now - r.sinceMs < 15 * 60_000) return;
  // The same claim as for a start: one that begins now would read a setting just before it is put back.
  const id = crypto.randomUUID();
  if (!(await claimStart(db, { id, untilMs: now + START_IN_PROGRESS_EXTRA_MS, restore: true }, now))) return;
  try {
    const saved = await getSettings(db, "pending_restore", "pending_start");
    if (saved.pending_start || saved.pending_restore?.sinceMs !== r.sinceMs) return; // a start came meanwhile
    // One in the same mode changes nothing in the row, and one from Mi Home or the button never does. A look that fails is no
    // error of the check: the row stays for the next one.
    const fresh = await readState(client).catch(() => null);
    if (fresh && (await mayPutBack(db, fresh, cfg, now))) await putBack(db, client, fresh, r, id, deps);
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
export async function placeBefore(db: D1Database, atMs: number, live: JobMark | null = null): Promise<"dock" | "away" | null> {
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

/** Records the slot's outcome; a slot left for retry is taken over. Returns false if another run decided first. */
async function decide(db: D1Database, slot: Slot, existing: SlotRow | null, outcome: SlotOutcome, detail: string | null, now: number): Promise<boolean> {
  if (existing?.outcome === "retry") return moveSlot(db, existing, "retry", outcome, detail, now);
  return decideSlot(db, { key: slot.key, at_ms: slot.atMs, outcome, detail }, now);
}

/**
 * A run that claimed the slot ("starting") and was cut off before writing the outcome leaves the
 * row stuck. Once it is clearly over, the slot goes back to "retry" (counted as a failed try).
 */
async function takeOverStuckStart(db: D1Database, slot: Slot, existing: SlotRow, deps: TickDeps): Promise<SlotRow | null> {
  const now = deps.now();
  if (now - existing.decided_ms < Math.max(2 * deps.startTimeoutMs, 4 * 60_000)) return existing;
  if (await getSetting(db, "pending_start")) return existing; // the start went out and is being followed up
  const tries = existing.tries + 1;
  const over = tries >= SLOT_MAX_TRIES;
  const moved = await moveSlot(db, { ...existing, tries }, "starting", over ? "dry_error" : "retry", over ? "the attempts to start were cut off" : "the last attempt to start was cut off", now);
  if (moved && over) await addEvent(db, now, "auto_dry_failed", `The dry clean instead of the clean at ${slot.time} could not be started in the end: the attempts were cut off.`, { alert: "dry" });
  return getSlot(db, slot.key);
}

async function readSlotFacts(db: D1Database, s: RobotState, cfg: AutoDryConfig, slot: Slot, triedBefore: boolean, now: number): Promise<SlotFacts> {
  const observations = await observationsSince(db, slot.atMs - MAX_GAP_MS);
  const saved = await getSettings(db, "odd_seen_ms", "last_stop_ms", "hand_stop_ms", "pending_start", "start_in_progress", "robot_schedule_changed_ms");
  const lastJob = observations.findLast((o) => o.at_ms <= slot.atMs && o.area !== null) ?? (await observationWithArea(db, slot.atMs));
  const place = isIn(s.status, ASKS_HISTORY) ? await placeBefore(db, slot.atMs) : null;
  return { slot, now, triedBefore, cfg, robot: s, observations, lastJob, place, saved };
}

/** Decides about one scheduled clean (the rules are in slot.ts) and carries it out. Returns true when it tried to start the dry clean. */
async function handleSlot(db: D1Database, client: MiotClient, s: RobotState, cfg: AutoDryConfig, slot: Slot, deps: TickDeps): Promise<boolean> {
  let existing = await getSlot(db, slot.key);
  if (existing?.outcome === "starting") existing = await takeOverStuckStart(db, slot, existing, deps);
  if (existing && existing.outcome !== "retry") return false;
  const facts = await readSlotFacts(db, s, cfg, slot, !!existing, deps.now());
  const signs = slotSigns(facts);
  const decision = judge(signs);
  if (decision === "wait") return false;
  if (decision === "start") return startInstead(db, client, facts, signs, existing, deps);
  const { outcome, detail, kind, message, data } = closingOf(decision, facts);
  /** An earlier try did not go out, and there is no other one: the robot cannot go any more, or the checks were missing until it was too late. */
  const gaveUp = facts.triedBefore && ["not_on_dock", "quiet_hours", "not_watched", "unknown_state"].includes(decision);
  if (await decide(db, slot, existing, outcome, detail, facts.now)) await addEvent(db, facts.now, kind, message, gaveUp ? { ...data, alert: "dry" } : data);
  return false;
}

/** Starts the dry clean instead of the scheduled one and records what became of it. Returns false when another run was first. */
async function startInstead(db: D1Database, client: MiotClient, facts: SlotFacts, signs: SlotSigns, existing: SlotRow | null, deps: TickDeps): Promise<boolean> {
  const { slot, cfg, robot: s } = facts;
  // Claim the slot before acting, so overlapping runs never start twice.
  if (!(await decide(db, slot, existing, "starting", existing?.detail ?? null, facts.now))) return false;
  const req: StartRequest = { mode: 1, ...(cfg.suction ? { suction: cfg.suction } : {}) };
  /** Nothing reached the robot: try again on a later tick, a few times. */
  const retryLater = async (why: string, steps?: string[]) => {
    const tries = (existing?.tries ?? 0) + 1;
    const more = tries < SLOT_MAX_TRIES && !signs.lastCheck;
    const reason = why.replace(/\.$/, "");
    // Not "starting" any more: a stop came meanwhile, or the automation was turned off. There is no other try to promise, and the row says why (endRetries).
    const later = more && (await moveSlot(db, { key: slot.key, tries }, "starting", "retry", reason, deps.now()));
    const calledOff = more && !later ? (await getSlot(db, slot.key))?.detail : null;
    if (!more) await updateSlot(db, slot.key, "dry_error", reason, deps.now());
    await addEvent(
      db,
      deps.now(),
      "auto_dry_failed",
      `The scheduled clean at ${slot.time} did not start, and the dry clean could not be started: ${reason}.${later ? " The program will try again in 5 minutes." : calledOff ? ` The program will not try again: ${calledOff}.` : ""}`,
      { steps, alert: more ? undefined : "dry" },
    );
  };
  let res: StartResult;
  try {
    res = await startAndRemember(db, client, async () => ({ req, label: `dry clean instead of the clean at ${slot.time}`, slotMs: slot.atMs }), { ...timing(deps), allowPaused: signs.docked === "paused" });
  } catch (e) {
    await retryLater((e as Error).message); // nothing was sent that could run, or the robot did nothing on it and that could not be saved
    return true;
  }
  if (res.outcome === "cancelled") {
    await updateSlot(db, slot.key, "dry_cancelled", res.detail, deps.now());
    await addEvent(db, deps.now(), "auto_dry", `The scheduled clean at ${slot.time} did not start (${missedText(facts)}). The program was starting a dry clean instead. ${res.detail}`, { steps: res.steps, alert: res.sent ? "moving" : undefined });
    return true;
  }
  if (!res.sent && (res.outcome === "failed" || res.outcome === "busy")) {
    await retryLater(res.detail, res.steps);
    return true;
  }
  const after = deps.now();
  const outcome = res.outcome === "started" ? "dry_started" : res.outcome === "accepted" ? "dry_accepted" : "dry_failed";
  await updateSlot(db, slot.key, outcome, res.detail, after);
  const what = res.outcome === "started"
    ? "A dry clean of the whole home was started."
    : stoppedByHand(res)
      ? `The start of a dry clean of the whole home was sent. ${res.detail}`
      : res.outcome === "accepted"
        ? "The start of a dry clean of the whole home was sent; the robot has not moved yet, the program will check in a few minutes."
        : `The dry clean could not be started: ${res.detail}`;
  await addEvent(db, after, res.outcome === "failed" || res.outcome === "busy" ? "auto_dry_failed" : "auto_dry", `The scheduled clean at ${slot.time} did not start (${missedText(facts)}). ${what}`, {
    faults: s.faults,
    status_before: s.status,
    steps: res.steps,
    alert: outcome === "dry_failed" ? "dry" : undefined,
  });
  return true;
}

/** `broken`: the robot answered, and the error came after that. */
export type TickReport = { ok: boolean; status: number | null; acted: boolean; error?: string; broken?: true };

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
  // One read for all of these: each question takes time, and Cloudflare's free plan allows 1,000 in one run
  // (https://developers.cloudflare.com/d1/platform/limits/). The longest check in the tests asks fewer than 100.
  const saved = await getSettings(db, "cloud_error", "last_faults", "robot_schedule_read_ms", "robot_schedule_raw", "pending_restore");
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
    return { ok: false, status: state.status, acted: false, error: (e as Error).message, broken: true };
  }
  return { ok: true, status: state.status, acted: false };
}
