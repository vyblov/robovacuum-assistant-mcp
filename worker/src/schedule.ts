// Settings of the "dry clean instead" automation and the scheduled slots it watches.
//
// The robot's own schedule (property 2.19) has no public format for this model, so the times of
// the owner's scheduled wet cleans are kept here and set through Claude (set_auto_dry). The raw
// robot schedule is logged whenever it changes, so the format can be learned later.
import { changeSetting, getSetting, getSettingRow } from "./store.ts";
import { addDays, localDate, localToUtc, weekdayOf } from "./time.ts";
import { DEFAULT_WATER_CODES } from "./vacuum.ts";

export type Trigger = "missed" | "water";

export type AutoDryConfig = {
  enabled: boolean;
  /** Local "HH:MM" start times of the scheduled wet cleans. */
  times: string[];
  /** ISO weekdays, 1 = Monday ... 7 = Sunday. */
  days: number[];
  /**
   * "missed": start a dry clean whenever the scheduled clean has not started by the check time.
   * "water": only when the robot reports a no-water fault.
   */
  trigger: Trigger;
  /** Minutes after the scheduled time before checking. */
  waitMinutes: number;
  /** Minutes after the scheduled time after which the slot is no longer acted on. */
  windowMinutes: number;
  /** Fault codes that mean "no water": always DEFAULT_WATER_CODES, never stored. */
  waterCodes: number[];
  /** Suction for the dry clean (1-4), or null to keep the robot's setting. */
  suction: number | null;
  /**
   * When each weekday+time pair ("3@10:00") was added. A slot from before its pair was added is
   * never acted on; pairs that stay in the settings keep their time, so editing other times does
   * not drop a slot whose check is still ahead.
   */
  addedMs: Record<string, number>;
  /** When the automation was last turned on: a slot from before that is never acted on, it waits for the next one. */
  turnedOnMs: number;
  /** When the owner last gave or confirmed the times and days (saving anything else does not count). */
  timesConfirmedMs: number;
};

export const DEFAULT_CONFIG: AutoDryConfig = {
  enabled: true,
  times: [],
  days: [1, 2, 3, 4, 5, 6, 7],
  trigger: "missed",
  waitMinutes: 10,
  windowMinutes: 180,
  waterCodes: DEFAULT_WATER_CODES,
  suction: null,
  addedMs: {},
  turnedOnMs: 0,
  timesConfirmedMs: 0,
};

function configOf(row: { value: Partial<AutoDryConfig>; updatedMs: number } | null): AutoDryConfig {
  // An older version saved no timesConfirmedMs: for it every save was a confirmation.
  // The no-water codes always come from the code: a copy saved earlier would hide codes learned later.
  return { ...DEFAULT_CONFIG, timesConfirmedMs: row?.updatedMs ?? 0, ...(row?.value ?? {}), waterCodes: [...DEFAULT_WATER_CODES] };
}

export async function getConfig(db: D1Database): Promise<AutoDryConfig> {
  return configOf(await getSettingRow<Partial<AutoDryConfig>>(db, "config"));
}

/**
 * When the robot's own schedule changed (or another robot was connected) after the owner last confirmed the
 * times, else null. The times here may be out of date then: the automation starts nothing.
 */
export async function unconfirmedChangeMs(db: D1Database, config: AutoDryConfig): Promise<number | null> {
  const changed = await getSetting<number>(db, "robot_schedule_changed_ms");
  return changed !== null && changed > config.timesConfirmedMs ? changed : null;
}

/** Changes the settings and returns them as they were and as they are now. `change` may run more than once (changeSetting). */
export async function changeConfig(db: D1Database, now: number, change: (before: AutoDryConfig) => AutoDryConfig): Promise<{ before: AutoDryConfig; config: AutoDryConfig }> {
  let before = DEFAULT_CONFIG;
  let config = DEFAULT_CONFIG;
  await changeSetting<Partial<AutoDryConfig>>(db, "config", now, (row) => {
    before = configOf(row);
    config = change(before);
    return { ...config, waterCodes: undefined }; // not stored, see configOf
  });
  return { before, config };
}

/** Saves them whole, whatever was there before. The program itself changes only what the owner asked for; the tests begin with this. */
export async function saveConfig(db: D1Database, config: AutoDryConfig, now: number): Promise<void> {
  await changeConfig(db, now, () => config);
}

export const pairKey = (weekday: number, time: string) => `${weekday}@${time}`;

/** addedMs for new settings: pairs that already existed keep their time, new ones get `now`. */
export function markAddedSlots(before: AutoDryConfig, after: AutoDryConfig, now: number): Record<string, number> {
  const old = new Set(before.days.flatMap((d) => before.times.map((t) => pairKey(d, t))));
  const out: Record<string, number> = {};
  for (const d of after.days) {
    for (const t of after.times) {
      const k = pairKey(d, t);
      out[k] = old.has(k) ? (before.addedMs?.[k] ?? 0) : now;
    }
  }
  return out;
}

/** Slots of this weekday and time count from this moment on. */
const countsFromMs = (config: AutoDryConfig, date: string, time: string) => Math.max(config.turnedOnMs, config.addedMs?.[pairKey(weekdayOf(date), time)] ?? 0);

export type Slot = { key: string; atMs: number; time: string; date: string };

/** Scheduled times (today and yesterday, for windows past midnight) whose check window is open now. */
export function dueSlots(config: AutoDryConfig, nowMs: number, tz: string): Slot[] {
  const out: Slot[] = [];
  const today = localDate(nowMs, tz).date;
  for (const date of [addDays(today, -1), today]) {
    if (!config.days.includes(weekdayOf(date))) continue;
    for (const time of config.times) {
      const atMs = localToUtc(date, time, tz);
      if (atMs < countsFromMs(config, date, time)) continue;
      if (nowMs >= atMs + config.waitMinutes * 60_000 && nowMs <= atMs + config.windowMinutes * 60_000) {
        out.push({ key: `${date}T${time}`, atMs, time, date });
      }
    }
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

/** The next moment the automation will check, for the status tool. */
export function nextCheck(config: AutoDryConfig, nowMs: number, tz: string): number | null {
  if (!config.enabled || config.times.length === 0 || config.days.length === 0) return null;
  const today = localDate(nowMs, tz).date;
  // From yesterday on: the check of a time late in the evening may come after midnight.
  for (let dayOffset = -1; dayOffset <= 7; dayOffset++) {
    const date = addDays(today, dayOffset);
    if (!config.days.includes(weekdayOf(date))) continue;
    let best: number | null = null;
    for (const time of config.times) {
      const atMs = localToUtc(date, time, tz);
      if (atMs < countsFromMs(config, date, time)) continue; // as in dueSlots
      const check = atMs + config.waitMinutes * 60_000;
      if (check > nowMs && (best === null || check < best)) best = check;
    }
    if (best !== null) return best;
  }
  return null;
}

export const DAY_NAMES = ["", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
