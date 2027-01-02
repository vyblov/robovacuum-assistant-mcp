// What the owner can ask for, whoever passes it on: the MCP tools (mcp.ts) and the web panel (panel.ts)
// both call these functions, so a robot gets the same checks from either side.
import { forModel, needProfile, profileOf, unsupportedText, untestedNote } from "./models.ts";
import { listRooms, type Room, resolveRooms } from "./rooms.ts";
import { type AutoDryConfig, changeConfig, getConfig, markAddedSlots } from "./schedule.ts";
import { haltAfter, haltResult, seeHalt } from "./halt.ts";
import { clientFromEnv, LOGIN_COMMANDS, type MiotClient } from "./session.ts";
import { type JobMark, type StartRequest, stoppedByHand } from "./start.ts";
import { addEvent, cancelSlotRetry, cancelStart, endHalt, getSetting, type Halt, startWaits, twice } from "./store.ts";
import { normalizeTime } from "./time.ts";
import {
  type CleanMode,
  type CommandResult,
  COMMAND_TEXT,
  type ConsumableId,
  emptyDust,
  MODE_TEXT,
  MOP_COMMAND,
  type MopCommand,
  mopCommand,
  requestProblem,
  resetConsumable,
  type SimpleCommand,
  simpleCommand,
} from "./vacuum.ts";
import { changedSettings, placeBefore, restoreText, startAndRemember } from "./watchdog.ts";

export type Deps = {
  client: MiotClient | null;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** TIMEZONE as it is written (homeZone judges it). */
  tz: string;
  startTimeoutMs: number;
  pollMs: number;
};

export function defaultDeps(env: Cloudflare.Env): Deps {
  return {
    client: clientFromEnv(env).client,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    tz: env.TIMEZONE,
    startTimeoutMs: 25_000,
    pollMs: 5_000,
  };
}

export const NO_LOGIN = `The Xiaomi login is not set up yet. On a computer in the home network, in the folder worker, run ${LOGIN_COMMANDS}, and scan the QR code in Mi Home.`;

export async function need(deps: Deps): Promise<MiotClient> {
  if (!deps.client) throw new Error(NO_LOGIN);
  const client = forModel(deps.client); // throws for a model that is not supported
  await client.prepare?.();
  return client;
}

export const unsupported = (deps: Deps) => !!deps.client && !profileOf(deps.client.model);

export const MODES: Record<string, CleanMode> = { dry: 1, mop_only: 2, wet: 3, dry_then_wet: 4 };
export const SUCTIONS: Record<string, number> = { quiet: 1, normal: 2, strong: 3, max: 4 };
export const WATER_LEVELS: Record<string, number> = { low: 1, medium: 2, high: 3 };
const DAY_CODES: Record<string, number> = { mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6, sun: 7 };

function parseDays(days: string[]): number[] {
  const out = new Set<number>();
  for (const d of days) {
    const k = d.trim().toLowerCase();
    if (k === "daily") [1, 2, 3, 4, 5, 6, 7].forEach((n) => out.add(n));
    else if (k === "weekdays") [1, 2, 3, 4, 5].forEach((n) => out.add(n));
    else if (k === "weekends") [6, 7].forEach((n) => out.add(n));
    else if (DAY_CODES[k]) out.add(DAY_CODES[k]);
    else throw new Error(`Unknown day "${d}". Allowed: mon..sun, daily, weekdays, weekends.`);
  }
  return [...out].sort((a, b) => a - b);
}

/** What the Worker will put back after the clean, in words. */
export const describeRestore = async (db: D1Database) => restoreText(changedSettings(await getSetting(db, "pending_restore")));

export function roomLabel(r: Room): string {
  return r.name ? `${r.name} (id ${r.id})` : `id ${r.id} without a name`;
}

export type CleanArgs = {
  mode: string;
  /** Names as the user says them. */
  rooms?: string[];
  /** The panel's choice: ids from the list it showed, with the map that list belongs to. */
  roomIds?: { ids: number[]; mapUid: string | null };
  suction?: string;
  carpets?: "avoid";
  water?: string;
  passes?: number;
};

/** Finds the rooms of the request, puts them into `req` and returns their names; none for the whole home. */
async function pickRooms(db: D1Database, deps: Deps, client: MiotClient, req: StartRequest, { rooms, roomIds }: Pick<CleanArgs, "rooms" | "roomIds">): Promise<string[]> {
  let roomNames: string[] = [];
  if (rooms?.length) {
    // Cached names first (no map download in the common case); re-read the map only if a name is not found.
    let list = await listRooms(db, client, deps.now(), { preferCache: true });
    let found = resolveRooms(rooms, list.rooms);
    if (found.unknown.length && !list.mapRead) {
      list = await listRooms(db, client, deps.now(), { retryUnknown: true });
      found = resolveRooms(rooms, list.rooms);
    }
    if (found.unknown.length || found.ambiguous.length || found.ids.length === 0) {
      const problems = [
        found.unknown.length ? `Room not found: ${found.unknown.join(", ")}` : null,
        ...found.ambiguous.map((a) => `"${a.name}" fits several rooms: ${a.candidates.map(roomLabel).join(", ")}`),
      ].filter(Boolean);
      const known = list.rooms.map(roomLabel).join(", ");
      const advice = found.unknown.length
        ? " The ids are the robot's own numbers; they do not match the numbers in Mi Home's default room names (such as 'Room 3'): do not guess an id. " +
          "Ask the user which room it is, or suggest naming the rooms in Mi Home (then list_rooms with refresh) or with name_room."
        : "";
      throw new Error(`${problems.join("; ")}. The robot's rooms: ${known || "no data"}. Nothing was started.${list.note ? ` ${list.note}` : ""}${advice}`);
    }
    req.rooms = found.ids;
    req.mapUid = list.mapUid;
    roomNames = found.ids.map((id) => list.rooms.find((r) => r.id === id)?.name ?? `id ${id}`);
  }
  if (roomIds?.ids.length) {
    const list = await listRooms(db, client, deps.now(), { preferCache: true });
    // After the map is rebuilt the same id may be another room.
    if (list.mapUid !== roomIds.mapUid || roomIds.ids.some((id) => !list.rooms.some((r) => r.id === id))) {
      throw new Error("The robot's map has changed, so the chosen rooms may be other rooms now. Nothing was started. Reload the page and choose the rooms again.");
    }
    req.rooms = [...new Set(roomIds.ids)];
    req.mapUid = list.mapUid;
    roomNames = req.rooms.map((id) => list.rooms.find((r) => r.id === id)?.name ?? `id ${id}`);
  }
  return roomNames;
}

/** Starts a clean and reports what the robot did. Throws, with the reason in words, when nothing was sent. */
export async function startCleaning(db: D1Database, deps: Deps, { mode, rooms, roomIds, suction, carpets, water, passes }: CleanArgs) {
  const client = await need(deps);
  if (water && mode === "dry") {
    throw new Error("The water level is only for mopping, and a dry clean uses no water. Nothing was started. Ask what is wanted: a dry clean without water or a wet one (mode wet).");
  }
  const req: StartRequest = { mode: MODES[mode]! };
  if (suction) req.suction = SUCTIONS[suction];
  if (carpets) req.carpets = carpets;
  if (water) req.water = WATER_LEVELS[water];
  if (passes !== undefined) req.passes = passes;
  const profile = needProfile(client.model);
  const problem = requestProblem(profile, req);
  if (problem) throw new Error(problem);
  let label = MODE_TEXT[req.mode]!;
  const plan = async () => {
    const names = await pickRooms(db, deps, client, req, { rooms, roomIds });
    label += names.length ? `: ${names.join(", ")}` : ", the whole home";
    return { req, label };
  };
  const res = await startAndRemember(db, client, plan, { timeoutMs: deps.startTimeoutMs, pollMs: deps.pollMs, sleep: deps.sleep, now: deps.now, allowSleeping: true });
  return {
    result: res.outcome,
    what: label,
    detail: res.detail,
    carpets:
      carpets && res.sent
        ? 'The robot accepted the setting "leave the carpets alone". Whether it really goes around a carpet has not been tested on a real carpet: the user has to be told this.'
        : undefined,
    not_applied: res.notApplied.length ? res.notApplied : undefined,
    mode_will_be_restored: res.modeChanged && res.previousMode !== null ? MODE_TEXT[res.previousMode] : null,
    restore_after_clean: await twice(() => describeRestore(db)).catch(() => null), // the robot may be cleaning: no error may hide that
    steps: res.steps,
    model_note: untestedNote(profile) ?? undefined,
    /** For the panel, which has its own words for what `detail` says. */
    wrongMode: res.wrongMode === undefined ? null : { asked: mode, status: res.wrongMode },
    stoppedByHand: stoppedByHand(res),
    gone: res.progress === "left",
  };
}

export const COMMANDS = ["stop", "pause", "resume", "dock", "locate", "empty_dust", "wash_mop", "stop_wash", "dry_mop", "stop_dry"] as const;
export type Command = (typeof COMMANDS)[number];

/** The dry cleans that wait for another try do not get it, and the history says so. */
async function endRetries(db: D1Database, now: number, config: AutoDryConfig, detail: string, what: string): Promise<void> {
  const times = await cancelSlotRetry(db, now - config.windowMinutes * 60_000, detail);
  if (times.length) await addEvent(db, now, "start_cancelled", `${what}, so the program will not try again to start a dry clean instead of the scheduled clean at ${times.join(" and ")}.`);
}

/**
 * Cancels what a stop must not let go on. Returns whether a start was on its way to the robot, or null when the
 * database failed: that must never keep the stop itself from the robot.
 */
async function noteStop(db: D1Database, now: number, halt: Pick<Halt, "id" | "command"> | null): Promise<boolean | null> {
  try {
    const starting = await cancelStart(db, now, halt);
    await endRetries(db, now, await getConfig(db), "stopped by a command", "A stop command came");
    return starting;
  } catch {
    return null;
  }
}

const STOP_NOT_NOTED = "The program could not save this stop, so it may still start the robot again by itself: look at the robot in a few minutes.";

const withDot = (text: string) => text.replace(/\.?$/, ".");

export async function runCommand(db: D1Database, deps: Deps, command: Command): Promise<CommandResult> {
  const halt = command === "stop" || command === "dock" || command === "pause" ? { id: crypto.randomUUID() as string | null, command } : null;
  // The login is in the database, so without an answer from it nothing can go out.
  const client = await twice(() => need(deps)).catch((e: Error) => {
    if (!halt) throw e;
    throw new Error(`${withDot(e.message)} The command "${COMMAND_TEXT[halt.command]}" was not sent: use the button on the robot or the Mi Home app.`, { cause: e });
  });
  // In the no-water error, and when the robot is idle, the kept history tells whether it is on the dock.
  const placeSeen = (live: JobMark) => placeBefore(db, deps.now(), live);
  if (command === "empty_dust") return emptyDust(client, placeSeen);
  /** See noteStop. */
  let starting: boolean | null = false;
  const note = async () => {
    starting = await noteStop(db, deps.now(), halt);
  };
  /** Once the command is out, whatever became of it: the database may be back by now. Returns what the answer has to add. */
  const noteAgain = async () => {
    if (starting === null) {
      if (halt) halt.id = null; // a start or "resume" that came meanwhile is newer: this stop is not sent after it
      await note();
    }
    return starting === null ? ` ${STOP_NOT_NOTED}` : "";
  };
  const mop = command in MOP_COMMAND;
  if ((command === "wash_mop" || command === "dry_mop") && (await startWaits(db, deps.now()))) {
    // The robot may still set off, and station work would look like that start (see handlePendingStart).
    return { ok: false, detail: 'The start of a clean was sent just now, and the robot has not confirmed it yet. The command for the mop was not sent: try again in a few minutes or say "stop" first.' };
  }
  // A stop or dock also cancels a start that is being checked now or that the Worker was still going to re-send.
  if (halt) await note();
  /** Null without the database: "resume" goes out as well then, like the stop. */
  const ended = command === "resume" ? await twice(() => endHalt(db, deps.now())).catch(() => null) : null;
  if (ended === false) {
    return { ok: false, detail: 'The stop is just being sent once more. Say "resume" again in a few seconds.' };
  }
  try {
    // Stopping the pre-wash is a stop too, once the command really goes out. Noted before it, like the others:
    // the cloud may not answer although the robot obeys.
    const sending = mop ? mopCommand(client, command as MopCommand, placeSeen, undefined, command === "stop_wash" ? note : undefined) : simpleCommand(client, command as SimpleCommand);
    if (command === "resume") {
      // A stop may overtake it on its way through the cloud, like a start. Without an answer it may have arrived all the same.
      const sent = await sending.catch(() => null);
      // Not when the last stop could not be marked as over: nobody can tell then whether it is an old one.
      const recalled = ended && (!sent || sent.ok || sent.unconfirmed) ? await haltAfter(db, client, deps.now, '"resume"') : null;
      if (recalled) return { ok: false, newer: true, detail: `${recalled.detail} If the robot goes on all the same, say "stop" again.` };
    }
    const res = await sending;
    const unsaved = await noteAgain();
    // Refused, or the robot is offline: that is said at once.
    if (!halt || !(res.ok || res.unconfirmed)) return { ...res, detail: res.detail + unsaved };
    const r = haltResult(halt.command, res, await seeHalt(db, client, halt.id, halt.command, !!starting, deps));
    return { ...r, detail: r.detail + unsaved };
  } catch (e) {
    const unsaved = await noteAgain();
    if (!halt && !unsaved) throw e;
    // The cloud or the login: the owner still has to be able to stop the robot.
    const arrived = halt ? ` The command "${COMMAND_TEXT[halt.command]}" may not have arrived: use the button on the robot or the Mi Home app.` : "";
    throw new Error(`${withDot((e as Error).message)}${arrived}${unsaved}`, { cause: e });
  }
}

export async function resetPart(db: D1Database, deps: Deps, part: ConsumableId) {
  const res = await resetConsumable(await need(deps), part, deps);
  if (res.result !== "not_reset") await addEvent(db, deps.now(), res.result === "reset" ? "consumable_reset" : "consumable_unclear", res.detail);
  return { ok: res.result === "reset", result: res.result, detail: res.detail };
}

export type AutoDryArgs = { enabled?: boolean; times?: string[]; days?: string[]; trigger?: "missed" | "water"; wait_minutes?: number; suction?: string };

/**
 * Saves the automation settings; fields left out keep their values. Only times and days, or a call with no
 * field at all ("the times are right"), confirm the times after the robot's own schedule changed.
 */
export async function saveAutoDry(db: D1Database, deps: Deps, args: AutoDryArgs): Promise<{ before: AutoDryConfig; config: AutoDryConfig }> {
  if (unsupported(deps)) throw new Error(unsupportedText(deps.client!.model));
  await deps.client?.prepare?.(); // before saving: the times confirmed now are those of a newly connected robot
  const now = deps.now();
  const { before, config } = await changeConfig(db, now, (was) => {
    const c = { ...was };
    if (args.enabled !== undefined) c.enabled = args.enabled;
    if (c.enabled && !was.enabled) c.turnedOnMs = now;
    if (args.times) {
      const times = args.times.map((t) => normalizeTime(t));
      const bad = args.times.filter((_, i) => times[i] === null);
      if (bad.length) throw new Error(`Not understood as a time: ${bad.join(", ")}. The format is 10:00.`);
      c.times = [...new Set(times as string[])].sort();
    }
    if (args.days) c.days = parseDays(args.days);
    if (args.times || args.days) c.addedMs = markAddedSlots(was, c, now);
    if (args.times || args.days || Object.values(args).every((v) => v === undefined)) c.timesConfirmedMs = now;
    if (args.trigger) c.trigger = args.trigger;
    if (args.wait_minutes !== undefined) {
      c.waitMinutes = args.wait_minutes;
      c.windowMinutes = Math.max(c.windowMinutes, c.waitMinutes + 60);
    }
    if (args.suction) c.suction = args.suction === "keep" ? null : SUCTIONS[args.suction]!;
    return c;
  });
  // Saved is saved: an error here does not change that, and the next save while it is off does this again.
  if (!config.enabled) await endRetries(db, deps.now(), config, "the automation was turned off", "The automation was turned off").catch(() => {});
  return { before, config };
}
