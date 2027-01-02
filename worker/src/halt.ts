// After stop, pause and "to the dock": does the robot obey? "Accepted" says only that the cloud took the command.
//
// Two requests to the cloud may reach the robot in either order, so a start can arrive after the stop that was meant to
// end it. Therefore the program sends such a stop once more, at most once for each command of the owner:
//   - the start or "resume" that finds, right after its command, that a stop came meanwhile (haltAfter);
//   - or the stop itself, when the robot still cleans 10 seconds later.
// A start or "resume" given since is never stopped by this second one: both delete the row "halt" that gives the right to repeat.
import { isUnfamiliar, SLEEPING } from "./models.ts";
import type { MiotClient } from "./session.ts";
import { HOMEWARD, STATION_START, type Timing } from "./start.ts";
import { addEvent, claimStart, getSetting, giveHaltBack, HALT_LOOK_MS, type Halt, type HaltCommand, releaseStart, takeHalt } from "./store.ts";
import { COMMAND_TEXT, type CommandResult, DOCKED_IDLE, FLOOR, isIn, num, P, simpleCommand, statusText, valueOf } from "./vacuum.ts";

/** An X20 Max showed its new status at the first look, 8 to 10 s after the command (asked directly). What it shows before that is not known. */
const AGAIN_AFTER_MS = 10_000;
/** The answer does not wait longer than this for the look and the second stop together, however slow the cloud is. */
const HALT_END_MS = 20_000;
/** From here on no second stop goes out: it has to be on its way before the answer leaves, for on Cloudflare the work may end with it. */
const AGAIN_UNTIL_MS = HALT_END_MS - 2000;
/** What is sent the second time. Not a pause: it is not known what a second one does. */
const SECOND = { stop: "stop", pause: "stop", dock: "dock" } as const;

/** Stands still, on the floor or on the dock. 14 is drying the mop. */
const AT_REST = [...DOCKED_IDLE, 5, 11, 14, 15, 18, SLEEPING] as const;
/** A robot on its dock shows these too, so after "to the dock" they do not tell for sure that it has not gone there. */
const MAYBE_DOCKED = [1, 15, SLEEPING] as const;
/** Drives to the dock to stay there. */
const GOING_HOME = [...HOMEWARD, 21] as const;
/** The dock washes the mop: the beginning of a clean, a break in it, or its end. */
const WASHING = [7, 12] as const;

/**
 * Does this status show that the robot obeyed? null when it does not tell. `starting`: a start was on its way to the
 * robot, and then the dock may be working for that one.
 */
export function judgeHalt(command: HaltCommand, status: number | null, starting = false): boolean | null {
  if (status === null || (isUnfamiliar(status) && status !== SLEEPING)) return null;
  if (starting && isIn(status, STATION_START)) return null;
  if (command === "dock") return isIn(status, [2, 9, 14, ...WASHING, ...GOING_HOME]);
  if (isIn(status, WASHING)) return null;
  return isIn(status, AT_REST) || (command === "stop" && isIn(status, GOING_HOME));
}

/**
 * Sends the owner's last halting command once more, if nobody did and nothing newer has gone to the robot. Returns its
 * row, or null when nothing went out. It holds the claim of a start meanwhile: a start given now could otherwise arrive
 * before this stop, and be ended by it.
 */
async function haltAgain(db: D1Database, client: MiotClient, now: () => number, haltId: string | null = null): Promise<Halt | null> {
  const id = crypto.randomUUID();
  if (!(await claimStart(db, { id, untilMs: now() + 20_000, restore: true, halt: true }, now()))) return null;
  try {
    const halt = await takeHalt(db, now(), haltId);
    if (!halt) return null;
    const res = await simpleCommand(client, SECOND[halt.command]).catch(() => null);
    if (res?.ok || res?.unconfirmed) return halt;
    await giveHaltBack(db, halt);
    return null;
  } finally {
    await releaseStart(db, id);
  }
}

/**
 * For the one who has just sent a start or "resume" (`what`): if a stop came meanwhile, it may have reached the robot
 * first, so it is sent once more. Returns what was sent, and a sentence about it, which the history gets too (`tell`).
 * Straight to the robot one queue keeps the order (local/robot.ts).
 */
export async function haltAfter(db: D1Database, client: MiotClient, now: () => number, what: string, tell = true): Promise<{ again: string; detail: string } | null> {
  const halt = client.direct ? null : await haltAgain(db, client, now).catch(() => null);
  if (!halt) return null;
  const again = COMMAND_TEXT[SECOND[halt.command]];
  const detail = `The command "${COMMAND_TEXT[halt.command]}" came while ${what} was on its way to the robot, so the program sent "${again}" after ${what}.`;
  if (tell) await addEvent(db, now(), "stop_repeated", detail).catch(() => {});
  return { again, detail };
}

/**
 * What the program saw after the command. `newer`: something else was sent to the robot since, so the look ended.
 * `again`: what the program sent after it by itself, because the robot went on (`wentOn`) or because of the start or
 * "resume" that was on its way. `late`: it has not seen the robot since.
 */
type Seen = { obeyed: boolean | null; status: number | null; starting: boolean; newer: boolean; again?: "stop" | "dock"; wentOn: boolean; late: boolean };

/**
 * Looks at the robot until it has obeyed, for at most 15 s. A robot that got a start needs some time to set off, so with
 * `starting` standing still does not end the look. `id`: of the row "halt"; null when the database did not take it in
 * time, and then nothing is sent again, for nobody knows what the owner did since.
 */
export async function seeHalt(db: D1Database, client: MiotClient, id: string | null, command: HaltCommand, starting: boolean, t: Pick<Timing, "sleep" | "now" | "pollMs">): Promise<Seen> {
  const from = t.now();
  const passed = () => t.now() - from;
  /** undefined: the database fails or hangs. The stop is out, so the answer does not wait for that. */
  const row = () => Promise.race([getSetting<Halt>(db, "halt").catch(() => undefined), new Promise<undefined>((done) => setTimeout(done, 3000))]);
  const isNewer = (halt: Halt | null | undefined) => id !== null && halt !== undefined && halt?.id !== id;
  let seen: Pick<Seen, "obeyed" | "status"> = { obeyed: null, status: null };
  let seenMs = from;
  let wentOn = false;
  const look = async () => {
    while (passed() < HALT_LOOK_MS) {
      await t.sleep(Math.min(t.pollMs, HALT_LOOK_MS - passed()));
      // The newest command has a look of its own; two of them would ask the robot too often.
      if (isNewer(await row())) return;
      // What the look before saw is old, should this one fail or come too late. Only a robot that still cleaned when one that obeys would have shown it has not obeyed.
      if (seen.obeyed !== false || seenMs - from < AGAIN_AFTER_MS) seen = { obeyed: null, status: null };
      const askedMs = t.now();
      const status = num(valueOf(await client.getProps([P.status]).catch(() => []), P.status));
      if (status === null) continue;
      seen = { obeyed: judgeHalt(command, status, starting), status };
      seenMs = askedMs;
      if (!starting && (seen.obeyed || isIn(status, WASHING))) return;
      // A pause is not sent twice (SECOND). Much later the computer was asleep, and this stop is an old one.
      if (id && !wentOn && command !== "pause" && isIn(status, FLOOR) && passed() >= AGAIN_AFTER_MS && passed() < AGAIN_UNTIL_MS) {
        wentOn = true; // already now: the answer may leave before the cloud has taken it
        wentOn = (await haltAgain(db, client, t.now, id).catch(() => null)) !== null;
      }
    }
  };
  await new Promise<void>((done, failed) => {
    const timer = setTimeout(done, HALT_END_MS);
    void look().then(done, failed).finally(() => clearTimeout(timer));
  });
  const halt = await row();
  const newer = isNewer(halt);
  const again = newer ? undefined : halt?.again;
  const late = !!again && seen.obeyed === false && again >= seenMs;
  if (wentOn && (again || newer)) {
    await addEvent(db, t.now(), "stop_repeated", `The robot was still cleaning after the command "${COMMAND_TEXT[command]}", so the program sent it once more.${late || newer ? "" : ` Now: ${statusText(seen.status)}.`}`).catch(() => {});
  }
  return { ...(newer ? { obeyed: null, status: null } : seen), starting, newer, again: again ? SECOND[command] : undefined, wentOn, late };
}

/** What the robot did, for the end of a sentence about the command, and what the owner has to do. */
function haltText(command: HaltCommand, { obeyed, status, starting, again: sent, wentOn, late }: Seen): string {
  const now = `(now: ${statusText(status)})`;
  const again = `say "${command === "dock" ? "to the dock" : command}" again, or press the button on the robot`;
  if (late) return `but the robot was still cleaning at the last look (${statusText(status)}), so the program has just sent "${COMMAND_TEXT[sent!]}" after it and has not seen the robot since. Look at the robot; if it goes on, press the button on it.`;
  const start = starting ? `${sent && !wentOn ? "" : " A start was on its way before this command."} If the robot still sets off, say "stop" again.` : "";
  if (obeyed === null && isIn(status, STATION_START)) return `but the dock is still working ${now}, so the robot may still set off. If it does, say "stop" again.${isIn(status, WASHING) ? ` "Stop washing the mop" ends the washing.` : ""}`;
  if (obeyed === null) return `but the program could not see whether the robot obeyed ${now}. Look at the robot; if it goes on, ${again}.`;
  if (!obeyed && command === "dock" && isIn(status, AT_REST)) return `but the robot has not set off to the dock ${now}.${isIn(status, MAYBE_DOCKED) ? " It may be on the dock already." : ""}${start}`;
  if (!obeyed) return `but the robot ${isIn(status, FLOOR) ? "is still cleaning" : "goes on"} ${now}. If this is not a new start, ${again}.`;
  if (command === "dock") return `and the robot is on its way to the dock or there already ${now}.${start}`;
  return `${isIn(status, GOING_HOME) ? "and the robot is not cleaning any more, but it is driving" : "and the robot is not moving"} ${now}.${start}`;
}

/** The answer to stop, pause or "to the dock", which was accepted or at least sent (`res`). */
export function haltResult(command: HaltCommand, res: CommandResult, seen: Seen): CommandResult {
  const { obeyed, status, starting, newer, again, wentOn, late } = seen;
  const sent = `The command "${COMMAND_TEXT[command]}" was ${res.ok ? "accepted" : "sent without a confirmation"}`;
  const ok = obeyed === true || (res.ok && obeyed === null);
  const base = { ok, ...(obeyed === null && res.unconfirmed ? { unconfirmed: true } : {}), obeyed, status };
  if (newer) return { ...base, newer, detail: `${sent}. Another command came after it, so the program did not look any longer whether the robot obeyed this one.` };
  const more = again && !late ? `. ${wentOn ? "The robot was still cleaning" : `${starting ? "A start" : '"Resume"'} was on its way`}, so the program sent "${COMMAND_TEXT[again]}" ${again === command ? "once more" : "after it"}` : "";
  return { ...base, ...(starting ? { starting } : {}), ...(again ? { again } : {}), ...(late ? { late } : {}), detail: `${sent}${more}, ${haltText(command, seen)}` };
}
