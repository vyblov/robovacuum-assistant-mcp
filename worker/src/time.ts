// Time helpers. Stored times are UTC epoch ms; schedules are written in the home's time zone.

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export type HomeZone = {
  /** Always a zone that works: UTC when there is a problem. */
  tz: string;
  problem: "missing" | "invalid" | null;
  /** TIMEZONE as it is written. */
  name: string;
};

/** The one place that judges TIMEZONE. With a problem times are shown in UTC and the automation starts nothing. */
export function homeZone(raw: string | undefined): HomeZone {
  const name = raw ?? "";
  const tz = name.trim();
  try {
    formatter(tz || "UTC");
    return { tz: tz || "UTC", problem: tz ? null : "missing", name };
  } catch {
    return { tz: "UTC", problem: "invalid", name };
  }
}

/** What is wrong with TIMEZONE and what to do about it, or null. */
export function timeZoneText(zone: HomeZone): string | null {
  if (!zone.problem) return null;
  const what = zone.problem === "missing" ? "The home's time zone (TIMEZONE) is not set" : `TIMEZONE "${zone.name}" is not the name of a time zone`;
  return `${what}, so the automation starts nothing by itself, and the times are shown in UTC. Write the name of the zone into TIMEZONE in the file worker/wrangler.jsonc, for example "Europe/Berlin", and run npm run deploy.`;
}

// Building an Intl.DateTimeFormat is the expensive part; keep one per zone.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

function parts(utcMs: number, tz: string): Record<string, string> {
  return Object.fromEntries(
    formatter(tz)
      .formatToParts(new Date(utcMs))
      .map((p) => [p.type, p.value]),
  );
}

/** Calendar arithmetic on "YYYY-MM-DD" (no time zone involved, so DST cannot skip a day). */
export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}

/** ISO weekday (1 = Monday ... 7 = Sunday) of a calendar date. */
export function weekdayOf(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return ((new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay() + 6) % 7) + 1;
}

/** Offset of `tz` from UTC at the given instant, in ms. */
export function tzOffsetMs(utcMs: number, tz: string): number {
  const p = parts(utcMs, tz);
  const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Local calendar date ("2026-12-12"), ISO weekday (1 = Monday) and "HH:MM" in `tz`. */
export function localDate(utcMs: number, tz: string): { date: string; weekday: number; time: string } {
  const p = parts(utcMs, tz);
  return { date: `${p.year}-${p.month}-${p.day}`, weekday: WEEKDAYS[p.weekday ?? ""] ?? 0, time: `${p.hour}:${p.minute}` };
}

/**
 * UTC ms of a local wall-clock time in `tz`. A time skipped by the spring DST change resolves
 * to the instant one hour later; a repeated autumn time resolves to its first occurrence.
 */
export function localToUtc(date: string, time: string, tz: string): number {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const wall = Date.UTC(y!, mo! - 1, d!, h!, mi!, 0);
  // The offsets half a day before and after cover both sides of a DST change on that day.
  const candidates = [wall - tzOffsetMs(wall - 12 * 3_600_000, tz), wall - tzOffsetMs(wall + 12 * 3_600_000, tz)];
  const valid = candidates.filter((c) => c + tzOffsetMs(c, tz) === wall);
  // Neither shows that wall time: it was skipped, and the old offset gives the instant one hour later.
  return valid.length ? Math.min(...valid) : candidates[0]!;
}

/** "Sat 2026-12-12 07:00" in the given zone. */
export function formatLocal(utcMs: number, tz: string): string {
  const p = parts(utcMs, tz);
  return `${p.weekday} ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** "HH:MM" -> normalised "HH:MM", or null if it is not a valid time of day. */
export function normalizeTime(value: string): string | null {
  const m = /^(\d{1,2})[:.](\d{2})$/.exec(value.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
}
