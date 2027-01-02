// D1 storage: settings (JSON by key), events, per-tick observations and decided schedule slots.
import type { AlertState } from "./alerts.ts";
import type { MapFile } from "./map.ts";
import type { Aliases, MapAttempt, RoomCache } from "./rooms.ts";
import type { AutoDryConfig } from "./schedule.ts";
import type { RenewState, StoredSession } from "./session.ts";
import type { CloudErrorNote, PendingRestore, PendingStart } from "./watchdog.ts";

/**
 * The start a request or a cron run is sending and checking right now. Deleting the row cancels it (cancelStart).
 * `restore`: no start, but settings that are being put back. With `halt`: a stop that is being sent once more.
 */
export type StartInProgress = { id: string; untilMs: number; restore?: true; halt?: true };

/** The commands that end a clean or hold it. */
export type HaltCommand = "stop" | "pause" | "dock";

/**
 * The owner's last stop, pause or "to the dock". The row is there only while nothing newer has gone to the robot: a
 * start and "resume" delete it. `id`: null when it was noted late (noteStop); nobody sends that one again. `starting`:
 * a start was on its way to the robot then. `again`: when the program sent it once more by itself, at most once.
 */
export type Halt = { id: string | null; command: HaltCommand; starting: number; again?: number };

/** So long the program looks at the robot after such a command. */
export const HALT_LOOK_MS = 15_000;

/** What a history line means for the owner, in its data: a message goes to the phone for it (alerts.ts has the words). */
export type Alert = "login" | "dry" | "moving" | "schedule";

/**
 * Everything in the table settings: the keys, and what each one holds. What changes alone has a key of its own, so one statement
 * can write it and nothing has to be read before. A row of an older version may lack fields that came later. The statements
 * below and in session.ts that name a key in their text are not checked against this list.
 */
export type Saved = {
  // The automation, set by the owner. Older versions saved waterCodes too (configOf).
  config: Partial<AutoDryConfig>;
  // The start that is on its way, and the one that waits to be confirmed or sent again. A stop deletes both.
  start_in_progress: StartInProgress;
  pending_start: PendingStart;
  halt: Halt;
  // What a clean changed on the robot and the cron puts back.
  pending_restore: PendingRestore;
  // Times of what speaks against a dry clean (slot.ts). They stay, and are compared with the time of the scheduled clean.
  last_stop_ms: number;
  hand_stop_ms: number;
  odd_seen_ms: number;
  robot_schedule_changed_ms: number;
  // What the cron saw last, so that it notices a change.
  robot_schedule_raw: string;
  robot_schedule_read_ms: number;
  last_faults: number[];
  cloud_error: CloudErrorNote;
  // What the owner's phone was told. The row is there only while ALERT_URL is set.
  alerts: AlertState;
  // The rooms, the names that the owner gave them, and the file with the map.
  rooms: RoomCache;
  rooms_map_attempt: MapAttempt;
  room_aliases: Aliases;
  map_file: MapFile;
  // The Xiaomi login, encrypted, and when it was renewed.
  session: StoredSession;
  renew: RenewState;
};

export type EventRow = { id: number; at_ms: number; kind: string; message: string; data: string | null };
export type Observation = {
  at_ms: number;
  status: number | null;
  faults: number[];
  mode: number | null;
  battery: number | null;
  /** Area (m²) and duration (s) of the current or last job, 2.6 / 2.7. */
  area: number | null;
  clean_s: number | null;
  dnd: boolean | null;
};
type ObservationRow = Omit<Observation, "faults" | "dnd"> & { faults: string | null; dnd: number | null };
/**
 * What became of a scheduled wet clean. `retry`: the dry clean is tried again at a later check. `starting`: a run is starting it
 * now. `started`, `skipped`, `not_started`: closed without one (closingOf in slot.ts). The rest: how the dry clean went.
 */
export type SlotOutcome = "retry" | "starting" | "started" | "skipped" | "not_started" | "dry_started" | "dry_accepted" | "dry_cancelled" | "dry_failed" | "dry_error";
export type SlotRow = {
  key: string;
  at_ms: number;
  outcome: SlotOutcome;
  /** The reason in words, for the history. */
  detail: string | null;
  decided_ms: number;
  /** Failed tries of the dry clean, as long as another one may follow. */
  tries: number;
};

const EVENTS_KEEP_MS = 90 * 86_400_000;
const OBSERVATIONS_KEEP_MS = 3 * 86_400_000;
const SLOTS_KEEP_MS = 30 * 86_400_000;

/** Once more, if the first try fails: a database that fails for a moment must not decide what happens to the robot. */
export const twice = <T>(work: () => Promise<T>): Promise<T> => work().catch(work);

/** A setting and when it was last written, or null. */
export async function getSettingRow<K extends keyof Saved>(db: D1Database, key: K): Promise<{ value: Saved[K]; updatedMs: number } | null> {
  const row = await db.prepare("SELECT value, updated_ms FROM settings WHERE key = ?").bind(key).first<{ value: string; updated_ms: number }>();
  return row ? { value: JSON.parse(row.value) as Saved[K], updatedMs: row.updated_ms } : null;
}

export async function getSetting<K extends keyof Saved>(db: D1Database, key: K): Promise<Saved[K] | null> {
  return (await getSettingRow(db, key))?.value ?? null;
}

/** Several settings read in one statement; one that was never saved is missing. */
export async function getSettings<K extends keyof Saved>(db: D1Database, ...keys: K[]): Promise<Partial<Pick<Saved, K>>> {
  const { results } = await db.prepare(`SELECT key, value FROM settings WHERE key IN (${keys.map(() => "?").join(",")})`).bind(...keys).all<{ key: string; value: string }>();
  return Object.fromEntries(results.map((r) => [r.key, JSON.parse(r.value)])) as Partial<Pick<Saved, K>>;
}

const settingWrite = <K extends keyof Saved>(db: D1Database, key: K, value: Saved[K], now: number) =>
  db
    .prepare(
      "INSERT INTO settings (key, value, updated_ms) VALUES (?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ms = excluded.updated_ms",
    )
    .bind(key, JSON.stringify(value), now);

export async function putSetting<K extends keyof Saved>(db: D1Database, key: K, value: Saved[K], now: number): Promise<void> {
  await settingWrite(db, key, value, now).run();
}

/**
 * Changes a setting that is made of several parts without losing a part that another request saves at the same moment: it is
 * written only while the row is still the one that was read, else read and changed again. So `change` may run more than once.
 */
export async function changeSetting<K extends keyof Saved>(db: D1Database, key: K, now: number, change: (row: { value: Saved[K]; updatedMs: number } | null) => Saved[K]): Promise<void> {
  for (let tries = 0; tries < 10; tries++) {
    const row = await db.prepare("SELECT value, updated_ms FROM settings WHERE key = ?").bind(key).first<{ value: string; updated_ms: number }>();
    const value = JSON.stringify(change(row && { value: JSON.parse(row.value) as Saved[K], updatedMs: row.updated_ms }));
    const res = await (row
      ? db.prepare("UPDATE settings SET value = ?, updated_ms = ? WHERE key = ? AND value = ?").bind(value, now, key, row.value)
      : db.prepare("INSERT OR IGNORE INTO settings (key, value, updated_ms) VALUES (?, ?, ?)").bind(key, value, now)
    ).run();
    if ((res.meta.changes ?? 0) > 0) return;
  }
  throw new Error("Nothing was saved, because other changes came at the same moment. Try again.");
}

const settingDelete = (db: D1Database, key: keyof Saved) => db.prepare("DELETE FROM settings WHERE key = ?").bind(key);

export async function deleteSetting(db: D1Database, key: keyof Saved): Promise<void> {
  await settingDelete(db, key).run();
}

type EventData = Record<string, unknown> & { alert?: Alert };
const eventWrite = (db: D1Database, now: number, kind: string, message: string, data?: EventData) =>
  db.prepare("INSERT INTO events (at_ms, kind, message, data) VALUES (?, ?, ?, ?)").bind(now, kind, message, data === undefined ? null : JSON.stringify(data));

export async function addEvent(db: D1Database, now: number, kind: string, message: string, data?: EventData): Promise<void> {
  await twice(() => eventWrite(db, now, kind, message, data).run()); // some of these lines go to the owner's phone
}

/** Deletes a setting and tells the history why, both or nothing: a line that needs the owner must not get lost when the database fails in between. */
export async function endSetting(db: D1Database, key: keyof Saved, now: number, kind: string, message: string, data?: EventData): Promise<void> {
  await db.batch([settingDelete(db, key), eventWrite(db, now, kind, message, data)]);
}

export async function recentEvents(db: D1Database, limit: number): Promise<EventRow[]> {
  const { results } = await db.prepare("SELECT * FROM events ORDER BY at_ms DESC, id DESC LIMIT ?").bind(limit).all<EventRow>();
  return results;
}

export async function lastEventOfKind(db: D1Database, kind: string): Promise<EventRow | null> {
  return db.prepare("SELECT * FROM events WHERE kind = ? ORDER BY at_ms DESC, id DESC LIMIT 1").bind(kind).first<EventRow>();
}

export async function addObservation(db: D1Database, o: Observation): Promise<void> {
  await db
    .prepare("INSERT OR REPLACE INTO observations (at_ms, status, faults, mode, battery, area, clean_s, dnd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(o.at_ms, o.status, JSON.stringify(o.faults), o.mode, o.battery, o.area, o.clean_s, o.dnd === null ? null : o.dnd ? 1 : 0)
    .run();
}

function fromRow(r: ObservationRow): Observation {
  return { ...r, faults: r.faults ? (JSON.parse(r.faults) as number[]) : [], dnd: r.dnd === null ? null : r.dnd === 1 };
}

/** Observations from `fromMs` on, oldest first. */
export async function observationsSince(db: D1Database, fromMs: number): Promise<Observation[]> {
  const { results } = await db.prepare("SELECT * FROM observations WHERE at_ms >= ? ORDER BY at_ms").bind(fromMs).all<ObservationRow>();
  return results.map(fromRow);
}

/** Observations after `afterMs` and before `beforeMs`, oldest first. */
export async function observationsBetween(db: D1Database, afterMs: number, beforeMs: number): Promise<Observation[]> {
  const { results } = await db
    .prepare("SELECT * FROM observations WHERE at_ms > ? AND at_ms < ? ORDER BY at_ms")
    .bind(afterMs, beforeMs)
    .all<ObservationRow>();
  return results.map(fromRow);
}

/** The last observation at or before the time that read the area of the last job. */
export async function observationWithArea(db: D1Database, atMs: number): Promise<Observation | null> {
  const row = await db.prepare("SELECT * FROM observations WHERE at_ms <= ? AND area IS NOT NULL ORDER BY at_ms DESC LIMIT 1").bind(atMs).first<ObservationRow>();
  return row ? fromRow(row) : null;
}

/** The last observation before `beforeMs` with a known status that is not one of `skip`. */
export async function lastObservationBefore(db: D1Database, beforeMs: number, skip: readonly number[]): Promise<Observation | null> {
  const notIn = skip.length ? ` AND status NOT IN (${skip.map(() => "?").join(",")})` : "";
  const row = await db
    .prepare(`SELECT * FROM observations WHERE at_ms < ? AND status IS NOT NULL${notIn} ORDER BY at_ms DESC LIMIT 1`)
    .bind(beforeMs, ...skip)
    .first<ObservationRow>();
  return row ? fromRow(row) : null;
}

/** True when any observation since `sinceMs` had one of `statuses`. */
export async function sawStatusSince(db: D1Database, sinceMs: number, statuses: readonly number[]): Promise<boolean> {
  if (statuses.length === 0) return false;
  const row = await db
    .prepare(`SELECT 1 AS hit FROM observations WHERE at_ms >= ? AND status IN (${statuses.map(() => "?").join(",")}) LIMIT 1`)
    .bind(sinceMs, ...statuses)
    .first<{ hit: number }>();
  return row !== null;
}

export async function getSlot(db: D1Database, key: string): Promise<SlotRow | null> {
  return db.prepare("SELECT * FROM slots WHERE key = ?").bind(key).first<SlotRow>();
}

/** Records the decision for a slot; returns false if another run decided it first. */
export async function decideSlot(db: D1Database, slot: Omit<SlotRow, "decided_ms" | "tries">, now: number): Promise<boolean> {
  const res = await db
    .prepare("INSERT OR IGNORE INTO slots (key, at_ms, outcome, detail, decided_ms) VALUES (?, ?, ?, ?, ?)")
    .bind(slot.key, slot.at_ms, slot.outcome, slot.detail, now)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function updateSlot(db: D1Database, key: string, outcome: SlotOutcome, detail: string | null, now: number): Promise<void> {
  await db.prepare("UPDATE slots SET outcome = ?, detail = ?, decided_ms = ? WHERE key = ?").bind(outcome, detail, now, key).run();
}

/** The same for a slot that stands at `from`; returns false if it does not any more: another run took it, or the owner called the tries off. */
export async function moveSlot(db: D1Database, { key, tries }: Pick<SlotRow, "key" | "tries">, from: SlotOutcome, to: SlotOutcome, detail: string | null, now: number): Promise<boolean> {
  const res = await db
    .prepare("UPDATE slots SET outcome = ?, detail = ?, tries = ?, decided_ms = ? WHERE key = ? AND outcome = ?")
    .bind(to, detail, tries, now, key, from)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function recentSlots(db: D1Database, limit: number): Promise<SlotRow[]> {
  const { results } = await db.prepare("SELECT * FROM slots ORDER BY at_ms DESC LIMIT ?").bind(limit).all<SlotRow>();
  return results;
}

/** Drops old rows; cheap enough to run every tick. */
export async function prune(db: D1Database, now: number): Promise<void> {
  await db.batch([
    db.prepare("DELETE FROM events WHERE at_ms < ?").bind(now - EVENTS_KEEP_MS),
    db.prepare("DELETE FROM observations WHERE at_ms < ?").bind(now - OBSERVATIONS_KEEP_MS),
    db.prepare("DELETE FROM slots WHERE at_ms < ?").bind(now - SLOTS_KEEP_MS),
    db.prepare("DELETE FROM auth_budget WHERE day < ?").bind(new Date(now - 7 * 86_400_000).toISOString().slice(0, 10)),
  ]);
}

// ---- one start at a time ----
//
// A start is checked for 25 s (a request) or 100 s (the cron), so another request or a cron run may come
// meanwhile. The "start_in_progress" row tells them; a stop deletes it, and the start then sends nothing
// more. Every step is one statement, so there is no moment in which a stop could be missed.

const MINE = "EXISTS (SELECT 1 FROM settings WHERE key = 'start_in_progress' AND json_extract(value, '$.id') = ?)";

/** Returns false when another start is in progress. A row left by a run that was cut off counts until `untilMs`. */
export async function claimStart(db: D1Database, row: StartInProgress, now: number): Promise<boolean> {
  const res = await db
    .prepare(
      "INSERT INTO settings (key, value, updated_ms) VALUES ('start_in_progress', ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ms = excluded.updated_ms WHERE json_extract(settings.value, '$.untilMs') <= ?",
    )
    .bind(JSON.stringify(row), now, now)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Why nothing more may be sent for the start `id`, or null. "stopped": a stop ended its claim; a row that is gone
 * never comes back, because a new start has its own id. "off": the automation is off, or was turned off and on again
 * after `slotMs`. That ends its own starts only, those with a `slotMs`.
 */
export async function whyCancelled(db: D1Database, id: string, slotMs?: number): Promise<"stopped" | "off" | null> {
  const row = await db.prepare(`SELECT (SELECT value FROM settings WHERE key = 'config') AS config WHERE ${MINE}`).bind(id).first<{ config: string | null }>();
  if (!row) return "stopped";
  const { enabled, turnedOnMs } = JSON.parse(row.config ?? "{}") as { enabled?: boolean; turnedOnMs?: number };
  return slotMs !== undefined && (enabled === false || slotMs < (turnedOnMs ?? 0)) ? "off" : null;
}

/** Writes the setting (or deletes it, for null), unless a stop ended the claim `id`: nothing changes then. */
export async function putClaimed<K extends "pending_start" | "pending_restore" | "halt">(db: D1Database, id: string, key: K, value: Saved[K] | null, now: number): Promise<void> {
  if (value === null) {
    await db.prepare(`DELETE FROM settings WHERE key = ? AND ${MINE}`).bind(key, id).run();
    return;
  }
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_ms) SELECT ?, ?, ? WHERE ${MINE} ` +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ms = excluded.updated_ms",
    )
    .bind(key, JSON.stringify(value), now, id)
    .run();
}

export async function releaseStart(db: D1Database, id: string): Promise<void> {
  await db.prepare("DELETE FROM settings WHERE key = 'start_in_progress' AND json_extract(value, '$.id') = ?").bind(id).run();
}

/** A start that is being checked now, or that waits to be confirmed or sent again. One that was stopped by hand (`ran`) is over. */
const START_WAITS =
  "(key = 'pending_start' AND json_extract(value, '$.ran') IS NULL) " +
  "OR (key = 'start_in_progress' AND json_extract(value, '$.restore') IS NULL AND json_extract(value, '$.untilMs') > ?)";

/**
 * The owner stops the robot: neither the start being checked now nor the one waiting for a re-send goes on. The
 * time is kept for the scheduled cleans that are not decided yet (handleSlot). One batch, so a start that begins
 * right after it already sees the time. `halt`: null for stopping the pre-wash, which nobody repeats. Returns whether
 * a start was on its way to the robot; a second press of Stop takes that over from the first one.
 */
export async function cancelStart(db: D1Database, now: number, halt: Pick<Halt, "id" | "command"> | null): Promise<boolean> {
  const out = await db.batch<{ value: string }>([
    settingWrite(db, "last_stop_ms", now, now),
    ...(halt
      ? [
          db
            .prepare(
              "INSERT INTO settings (key, value, updated_ms) SELECT 'halt', json_object('id', ?, 'command', ?, 'starting', " +
                `EXISTS (SELECT 1 FROM settings WHERE ${START_WAITS} OR (key = 'halt' AND json_extract(value, '$.starting') AND updated_ms > ?))), ? WHERE true ` +
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_ms = excluded.updated_ms RETURNING value",
            )
            .bind(halt.id, halt.command, now, now - HALT_LOOK_MS, now),
        ]
      : []),
    // A stop that is just being sent once more keeps the next start waiting, whatever comes meanwhile.
    db.prepare("DELETE FROM settings WHERE key = 'pending_start' OR (key = 'start_in_progress' AND json_extract(value, '$.halt') IS NULL)"),
  ]);
  return !!halt && !!(JSON.parse(out[1]!.results[0]!.value) as Halt).starting;
}

/**
 * Takes the right to send the last halting command once more, and returns its row; null when it was sent again
 * already, or when something newer has gone to the robot. `id`: only if it is still this command.
 */
export async function takeHalt(db: D1Database, now: number, id: string | null): Promise<Halt | null> {
  const row = await db
    .prepare(
      "UPDATE settings SET value = json_set(value, '$.again', ?) " +
        "WHERE key = 'halt' AND json_extract(value, '$.again') IS NULL AND json_extract(value, '$.id') = COALESCE(?, json_extract(value, '$.id')) RETURNING value",
    )
    .bind(now, id)
    .first<{ value: string }>();
  return row ? (JSON.parse(row.value) as Halt) : null;
}

/** The second command did not go out, so the next look at the robot may send it. */
export async function giveHaltBack(db: D1Database, { id }: Halt): Promise<void> {
  await db.prepare("UPDATE settings SET value = json_remove(value, '$.again') WHERE key = 'halt' AND json_extract(value, '$.id') = ?").bind(id).run();
}

/** "Resume" is newer than the last stop, so that one is not sent again. Returns false, and changes nothing, while it is just being sent. */
export async function endHalt(db: D1Database, now: number): Promise<boolean> {
  const sending = "EXISTS (SELECT 1 FROM settings WHERE key = 'start_in_progress' AND json_extract(value, '$.halt') AND json_extract(value, '$.untilMs') > ?)";
  const [free] = await db.batch([db.prepare(`SELECT 1 WHERE NOT ${sending}`).bind(now), db.prepare(`DELETE FROM settings WHERE key = 'halt' AND NOT ${sending}`).bind(now)]);
  return free!.results.length > 0;
}

/**
 * The same stop (or the automation turned off) for the automatic dry clean of a scheduled slot: one that did not go out is not tried again.
 * A run that is sending it now writes its own outcome; one that was cut off never does ("starting"). Slots from
 * before `sinceMs` are over anyway. Returns the local times of those whose next try was announced in the history.
 */
export async function cancelSlotRetry(db: D1Database, sinceMs: number, why: string): Promise<string[]> {
  const give = (from: SlotOutcome) =>
    db.prepare("UPDATE slots SET outcome = 'dry_cancelled', detail = ? WHERE outcome = ? AND at_ms >= ? RETURNING key").bind(why, from, sinceMs);
  const [retry] = await db.batch<Pick<SlotRow, "key">>([give("retry"), give("starting")]);
  return retry!.results.map((r) => r.key.slice(r.key.indexOf("T") + 1)).sort(); // the key is "2026-12-12T10:00"
}

/** Is a start being checked now, or waiting to be confirmed or sent again? */
export async function startWaits(db: D1Database, now: number): Promise<boolean> {
  return (await db.prepare(`SELECT 1 AS hit FROM settings WHERE ${START_WAITS} LIMIT 1`).bind(now).first()) !== null;
}

// ---- another robot ----

/** Everything in the settings that belongs to one robot; the automation's own settings stay. */
const ROBOT_SETTINGS: (keyof Saved)[] = ["start_in_progress", "halt", "pending_start", "pending_restore", "last_faults", "rooms", "rooms_map_attempt", "room_aliases", "robot_schedule_raw", "robot_schedule_read_ms", "odd_seen_ms", "last_stop_ms", "hand_stop_ms"];

/**
 * A new login picked another robot: what was read from or left to do on the old one must not reach the
 * new one. The times of the wet cleans were the old robot's, so the automation waits for a confirmation.
 */
export async function forgetRobot(db: D1Database, now: number): Promise<void> {
  await db.batch([
    db.prepare(`DELETE FROM settings WHERE key IN (${ROBOT_SETTINGS.map(() => "?").join(", ")})`).bind(...ROBOT_SETTINGS),
    db.prepare("DELETE FROM observations"),
  ]);
  await putSetting(db, "robot_schedule_changed_ms", now, now);
  await addEvent(
    db,
    now,
    "robot_changed",
    "Another robot was connected. The saved state of the previous one was deleted; if any settings are still changed on it, check them in Mi Home. Confirm the time of the wet clean (set_auto_dry): until then no dry clean will start instead of it.",
  );
}
