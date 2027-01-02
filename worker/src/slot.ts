// How the automation decides about one scheduled wet clean, in three steps (handleSlot in watchdog.ts):
//   1. what is known: SlotFacts;
//   2. what that means, one word for each question: slotSigns();
//   3. the first row of RULES that fits decides: judge().
// Nothing here asks the robot or the database, so every case can be tried without them.
import { isUnfamiliar } from "./models.ts";
import type { AutoDryConfig, Slot } from "./schedule.ts";
import { type JobMark, markChanged } from "./start.ts";
import type { Observation, SlotOutcome, StartInProgress } from "./store.ts";
import { FLOOR, faultText, isIn, type RobotState, statusText } from "./vacuum.ts";

const LOW_BATTERY = 20;
/**
 * Longest gap between two observations that still counts as "watched the whole time": one missed
 * 5-minute tick is fine, because a job that ran in the gap still changes the last-job area/duration.
 */
export const MAX_GAP_MS = 12 * 60_000;
/** The robot left the dock: a job ran (pause alone is not proof, 14 can be drying after an earlier job). */
const AWAY = [...FLOOR, 6, 13] as const;
/** The station worked mid-job (mop washing): proof of a job unless a no-water fault explains it. */
const STATION_JOB = [7, 12] as const;
/** Idle (standby): on the dock the robot shows 2 or 9, so after a stop in the middle of a room this may be the floor. */
const IDLE = 1;
const PAUSED = 5;
const ERROR = 15;
/** Surely on the dock: charging, charged, station work, drying. (Error 15 can also mean stuck on the floor.) */
export const AT_DOCK = [2, 9, 7, 12, 14] as const;
/** Statuses that do not tell whether the robot is on the dock: idle, pause, firmware update, error. */
export const PLACE_UNKNOWN = [IDLE, PAUSED, 11, ERROR] as const;
/** Those of them where docked() asks the history. During an update the dry clean waits anyway. */
export const ASKS_HISTORY = [IDLE, PAUSED, ERROR] as const;

// ---- what observations show ----

/** The last-job area/duration an observation shows. */
export const markOf = (o: Observation): JobMark => ({ area: o.area, timeS: o.clean_s });

/** Live faults that mean "no water" (the latched 2.3 never counts). */
function waterFaults(s: RobotState, cfg: AutoDryConfig): number[] {
  return s.faultsFromLatched ? [] : s.faults.filter((f) => cfg.waterCodes.includes(f));
}

/** Was any live fault reported now or since `fromMs`? (Observations keep live faults only.) */
export function faultSince(observations: Observation[], fromMs: number, s: RobotState): boolean {
  if (!s.faultsFromLatched && s.faults.length > 0) return true;
  return observations.some((o) => o.at_ms >= fromMs && o.faults.length > 0);
}

type Evidence = "running" | "away" | "station" | "mark" | null;

/**
 * Did a job run since `fromMs`, judging by statuses seen and by the last-job area/duration?
 * `faultExplains`: a fault was reported meanwhile, so station work and a changed duration may be a
 * refused job; then only leaving the dock or a new cleaned area count. A pause alone never counts.
 */
export function jobEvidence(observations: Observation[], fromMs: number, before: JobMark | null, s: RobotState, faultExplains: boolean): Evidence {
  if (isIn(s.status, FLOOR)) return "running";
  const seen = observations.filter((o) => o.at_ms >= fromMs);
  if (seen.some((o) => isIn(o.status, AWAY))) return "away";
  if (!faultExplains && seen.some((o) => isIn(o.status, STATION_JOB))) return "station";
  return markChanged(before, { area: s.areaM2, timeS: s.cleaningS }, !faultExplains) ? "mark" : null;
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

// ---- 1. what is known ----

/** The rows of the table settings that a slot is decided by. What a `pending_start` holds does not matter here. */
export type SlotSettings = { odd_seen_ms: number; last_stop_ms: number; hand_stop_ms: number; pending_start: unknown; start_in_progress: StartInProgress; robot_schedule_changed_ms: number };

/** All that a decision about a slot rests on. */
export type SlotFacts = {
  slot: Slot;
  now: number;
  /** The program has tried to start the dry clean before, and nothing reached the robot. */
  triedBefore: boolean;
  cfg: AutoDryConfig;
  robot: RobotState;
  /** From MAX_GAP_MS before the scheduled time on, oldest first. */
  observations: Observation[];
  /** The last-job area/duration from before the slot, however old: it still shows a job that ran during an outage. */
  lastJob: Observation | null;
  /** Where the history puts the robot just before the scheduled time; null when it does not tell. Read only for the three statuses where docked() needs it (ASKS_HISTORY). */
  place: "dock" | "away" | null;
  saved: Partial<SlotSettings>;
};

// ---- 2. what that means ----

export type SlotSigns = {
  /** No other check comes before the window ends. */
  lastCheck: boolean;
  /**
   * Did a job run since the scheduled time? `maybe`: the dock worked, but the live fault list did not read, so it may have been
   * a refused clean. `in_gap`: some job ran while nobody watched, maybe before the scheduled time: that is neither a clean that
   * started nor one that was missed.
   */
  job: "no" | "robot" | "dock" | "maybe" | "in_gap";
  /** The owner did not want the robot to clean then. Any stop since the scheduled time counts: what it was for is not known. */
  stop: "no" | "command" | "hand";
  /** A start (usually the owner's own) is being checked or waits to be confirmed. */
  otherStart: boolean;
  /** The robot's own schedule changed after the owner last confirmed the times: a moved wet clean would run as well. A confirmation within the window still counts. */
  timesDoubtful: boolean;
  /** Does the history show that the robot stayed where it was? `odd`: it was in a status that this program cannot judge. */
  watched: "yes" | "no" | "odd";
  /** Is it on the dock and free? `paused`: yes, with the refused clean still on pause. */
  docked: "yes" | "paused" | "no";
  /** Quiet hours began after the scheduled time. */
  quiet: boolean;
  lowBattery: boolean;
  /** As far as the live faults tell. `unread`: that list did not read. */
  water: "there" | "missing" | "unread";
  /** The owner wants the dry clean only when there is no water. */
  onlyWithoutWater: boolean;
};

/** On the dock and free, as far as anyone can tell? Statuses 1, 5 and 15 do not say where the robot is, so each needs its own proof. */
function docked({ slot, cfg, robot: s, observations, place }: SlotFacts, noWater: number[]): SlotSigns["docked"] {
  // Error 15 can count as the dock only when the error was "no water" alone (stuck on the floor has its own code).
  const prior = observations.findLast((o) => o.at_ms < slot.atMs);
  const priorOnDock = !!prior && (isIn(prior.status, AT_DOCK) || (prior.status === ERROR && prior.faults.length > 0 && prior.faults.every((f) => cfg.waterCodes.includes(f))));
  const waterOnlyNow = noWater.length > 0 && noWater.length === s.faults.length;
  switch (s.status) {
    case 2:
    case 9:
      return "yes";
    case ERROR:
      // The refused clean, waiting on the dock for a refill. Error 15 with only 210024 can also be a job whose tank ran dry
      // on the floor, or one that got stuck before the slot: not when the history puts the robot away from the dock.
      return (priorOnDock || waterOnlyNow) && place !== "away" ? "yes" : "no";
    case PAUSED:
      // A pause is a job's state: unless the observation right before the slot already showed the dock, the
      // kept history must show the dock (no history at all, as after a first deploy or a prune, is not enough).
      return noWater.length > 0 && (priorOnDock ? place !== "away" : waterOnlyNow && place === "dock") ? "paused" : "no";
    case IDLE: {
      // With a fault that is not "no water", now or since the slot (or a fault list that did not read), it may
      // have left the dock and got stuck between two ticks, which jobEvidence does not tell from a refused job.
      const otherFault = s.faults.length > noWater.length || observations.some((o) => o.at_ms >= slot.atMs - 60_000 && o.faults.some((f) => !cfg.waterCodes.includes(f)));
      return !otherFault && place === "dock" ? "yes" : "no";
    }
    default:
      return "no"; // the station is washing or drying, the robot is moving, updating or offline
  }
}

export function slotSigns(f: SlotFacts): SlotSigns {
  const { slot, now, cfg, robot: s, observations, saved } = f;
  const lastCheck = now + 5 * 60_000 > slot.atMs + cfg.windowMinutes * 60_000;
  const noWater = waterFaults(s, cfg);
  const fromMs = slot.atMs - 60_000;

  const evidence = jobEvidence(observations, fromMs, f.lastJob && markOf(f.lastJob), s, faultSince(observations, fromMs, s));
  /** The last job was read just before the slot (not before a long outage). */
  const lastJobNear = !!f.lastJob && f.lastJob.at_ms >= slot.atMs - MAX_GAP_MS;
  let job: SlotSigns["job"] = "no";
  if (evidence === "station") job = s.faultsFromLatched ? "maybe" : "dock";
  else if (evidence === "mark" && !lastJobNear) job = "in_gap";
  else if (evidence) job = "robot";

  // Maybe the scheduled clean itself. Then nothing, not even a no-water fault, shows that the robot stayed on the dock.
  const odd = observations.some((o) => o.at_ms >= fromMs && isUnfamiliar(o.status)) || (saved.odd_seen_ms ?? 0) >= fromMs;
  // A tick that did not learn a usable status watched nothing.
  const covered = coverage(observations.filter((o) => o.status !== null && !isUnfamiliar(o.status)), slot.atMs, now);
  // After a gap a no-water fault says enough, if the last job can be compared: with a fault in between only its area
  // tells (see jobEvidence), so it must be known on both sides.
  const gapExplained = noWater.length > 0 && !!f.lastJob && s.areaM2 !== null;

  return {
    lastCheck,
    job,
    stop: (saved.last_stop_ms ?? 0) >= slot.atMs ? "command" : (saved.hand_stop_ms ?? 0) >= slot.atMs ? "hand" : "no",
    otherStart: !!saved.pending_start || (saved.start_in_progress?.untilMs ?? 0) > now,
    timesDoubtful: (saved.robot_schedule_changed_ms ?? 0) > cfg.timesConfirmedMs,
    watched: odd ? "odd" : covered || gapExplained ? "yes" : "no",
    docked: docked(f, noWater),
    // Quiet hours already on at the slot time do not hold the dry clean back; only a reference from just before the slot can tell.
    quiet: s.dndActive === true && observations.findLast((o) => o.at_ms <= slot.atMs)?.dnd !== true,
    lowBattery: s.battery !== null && s.battery < LOW_BATTERY,
    water: s.faultsFromLatched ? "unread" : noWater.length ? "missing" : "there",
    onlyWithoutWater: cfg.trigger === "water",
  };
}

// ---- 3. the decision ----

/** Why a slot is closed without a dry clean. */
export type CloseReason =
  | "robot_worked"
  | "dock_worked"
  | "worked_in_gap"
  | "stop_command"
  | "stopped_by_hand"
  | "other_start"
  | "times_doubtful"
  | "unknown_state"
  | "not_watched"
  | "quiet_hours"
  | "not_on_dock"
  | "has_water";
/** `wait`: decide at a later check. */
export type SlotDecision = "start" | "wait" | CloseReason;

/** `last`: at the last check of the window, which cannot wait any more. Without it both are the same. */
type Rule = { when: (x: SlotSigns) => boolean; then: SlotDecision; last?: CloseReason };

/** The rules, strongest first: the first row that fits decides. */
export const RULES: readonly Rule[] = [
  // the robot or the owner has settled it
  { when: (x) => x.job === "in_gap", then: "worked_in_gap" },
  { when: (x) => x.job === "maybe", then: "wait", last: "dock_worked" },
  { when: (x) => x.job === "dock", then: "dock_worked" },
  { when: (x) => x.job === "robot", then: "robot_worked" },
  { when: (x) => x.stop === "command", then: "stop_command" },
  { when: (x) => x.stop === "hand", then: "stopped_by_hand" },
  // another start may still run, or it is not sure that a clean was missed
  { when: (x) => x.otherStart, then: "wait", last: "other_start" },
  { when: (x) => x.timesDoubtful, then: "wait", last: "times_doubtful" },
  { when: (x) => x.watched === "odd", then: "wait", last: "unknown_state" },
  { when: (x) => x.watched === "no", then: "wait", last: "not_watched" },
  // the robot cannot go now
  { when: (x) => x.quiet, then: "wait", last: "quiet_hours" },
  { when: (x) => x.docked === "no", then: "wait", last: "not_on_dock" },
  { when: (x) => x.lowBattery && !x.lastCheck, then: "wait" }, // it charges first; at the last check it goes as it is
  // the owner wants it only without water
  { when: (x) => x.onlyWithoutWater && x.water === "unread", then: "wait", last: "has_water" },
  { when: (x) => x.onlyWithoutWater && x.water === "there", then: "has_water" },
  // the scheduled clean was missed, and the robot stands on the dock
  { when: () => true, then: "start" },
];

export function judge(x: SlotSigns): SlotDecision {
  const rule = RULES.find((r) => r.when(x))!; // the last row fits everything
  return x.lastCheck ? (rule.last ?? rule.then) : rule.then;
}

// ---- the decision in words ----

/** The live faults for the end of a sentence, or nothing. */
const andFaults = (s: RobotState) => (s.faultsFromLatched || !s.faults.length ? "" : `; the robot reports: ${s.faults.map(faultText).join("; ")}`);

/** What the robot does now, with its live faults. */
export const nowText = (s: RobotState) => `${statusText(s.status)}${andFaults(s)}`;

/** Why the scheduled clean did not start, as far as the robot tells. */
export function missedText({ robot: s, cfg }: SlotFacts): string {
  const water = waterFaults(s, cfg);
  if (water.length) return `no water: ${water.map(faultText).join("; ")}`;
  if (s.faultsFromLatched) return "the list of the robot's faults could not be read";
  if (s.faults.length) return `the robot reported: ${s.faults.map(faultText).join("; ")}`;
  return "the robot reported no faults";
}

/** What the slot's row and the history say about a slot that is closed without a dry clean. */
export type Closing = { outcome: SlotOutcome; detail: string | null; kind: string; message: string; data?: unknown };

export function closingOf(why: CloseReason, f: SlotFacts): Closing {
  const { robot: s, slot } = f;
  const skipped = (detail: string, message: string): Closing => ({ outcome: "skipped", detail, kind: "auto_dry_skipped", message });
  const held = (detail: string, reason = detail) => skipped(detail, `The scheduled clean at ${slot.time} did not start, but no dry clean was started: ${reason}.`);
  const unclear = (detail: string, reason: string) => skipped(detail, `It is not clear whether the scheduled clean at ${slot.time} started: ${reason}. No dry clean was started.`);
  const stopped = (detail: string, what: string) => skipped(detail, `${what} ${slot.time} or later, so no dry clean was started instead of the scheduled clean.`);
  // Whose clean it was is not known: the scheduled one, one the owner started, or a dry clean of this program that the cloud did not confirm.
  const worked = (what: string): Closing => ({
    outcome: "started",
    detail: `${what}; it may have been another clean`,
    kind: "schedule_ok",
    message: `At about ${slot.time} or later ${what}, so ${f.triedBefore ? "the program will not try again to start a dry clean" : "no dry clean was started"} instead of the scheduled clean.`,
  });
  switch (why) {
    case "robot_worked":
      return worked("the robot was cleaning");
    case "dock_worked":
      return worked("the dock was working, as it does when a wet clean begins");
    case "worked_in_gap":
      return unclear("the robot cleaned during a gap in the data", "there is no data for that time, and the robot cleaned something during the gap");
    case "stop_command":
      return stopped("stopped by a command", "A stop command came at");
    case "stopped_by_hand":
      return stopped("the robot may have been stopped by hand", "Somebody may have stopped the robot by hand at about");
    case "other_start":
      return held("another start is not confirmed yet", "the robot has not confirmed another start yet");
    case "times_doubtful":
      return held(
        "the robot's schedule changed",
        "the schedule in the robot itself changed (or another robot was connected) after the automation was set up. Check the time of the wet clean and confirm it (set_auto_dry)",
      );
    case "unknown_state":
      return unclear("a state unknown to the program", "the robot was in a state that the program cannot judge");
    case "not_watched":
      return unclear("no data", "there is no data about the robot for that time");
    case "quiet_hours":
      return held(`quiet hours began${andFaults(s)}`);
    case "not_on_dock":
      return held(s.status === IDLE ? `the robot is idle, but it is not clear whether it is on the dock${andFaults(s)}` : nowText(s));
    case "has_water":
      return {
        outcome: "not_started",
        detail: s.faults.join(",") || null,
        kind: "auto_dry_not_needed",
        message: `The scheduled clean at ${slot.time} did not start (${missedText(f)}). No dry clean was started: the automation is set to "only when there is no water".`,
        data: { faults: s.faults, status: s.status },
      };
  }
}
