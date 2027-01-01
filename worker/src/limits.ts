// Kept out of index.ts: the Workers runtime does not start when the entry file exports a plain value.
import { APP_ID } from "./name.ts";

/** Connecting an app counts twice (its registration, the sign-in page), with GitHub or Google three times. */
export const AUTH_DAILY_CAP = 50;

/**
 * Three steps write to KV before anyone has signed in: registering an app, showing the sign-in page, and going on to
 * GitHub or Google. The Free plan allows 1,000 KV writes a day for the whole account, so this limit for everyone
 * together keeps enough of them for the hourly token refresh of the connected apps. It is asked just before such a
 * write, after all other checks: a request that is refused anyway writes nothing and does not count. A stranger who
 * sends correct requests can still use up the day; then a new app cannot be connected until 00:00 UTC, but an app
 * that is already connected keeps working.
 *
 * It does not limit guessing: a wrong password writes nothing, so wrong passwords are limited per address
 * (burstRefused), not per day. Against guessing there is the length of the password (MIN_PASSWORD_LENGTH).
 *
 * One statement: counts the write, or changes nothing once the limit is reached, so two requests at the same moment
 * cannot both take the last place. A database that fails is an error here; the caller must then refuse, because a
 * write that is not counted has no limit.
 */
export async function dailyCapReached(db: D1Database): Promise<boolean> {
  const day = new Date().toISOString().slice(0, 10);
  const row = await db
    .prepare("INSERT INTO auth_budget (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1 WHERE n < ? RETURNING n")
    .bind(day, AUTH_DAILY_CAP)
    .first();
  return row === null;
}

export const DAILY_CAP_TEXT = "Too many sign-in attempts today. New sign-ins reopen at 00:00 UTC. A connector that is already connected keeps working.";

export function tooMany(text: string, retryAfterS: number): Response {
  return new Response(`${text}\n`, { status: 429, headers: { "Retry-After": String(retryAfterS), "Content-Type": "text/plain; charset=utf-8" } });
}

/** Seconds until 00:00 UTC, but never under a minute. */
export const untilTomorrowS = () => Math.max(60, Math.ceil((86_400_000 - (Date.now() % 86_400_000)) / 1000));

/** At most 10 requests a minute from one address to one path (AUTH_LIMITER). No limit where the binding is missing. */
export async function burstRefused(request: Request, env: Cloudflare.Env, pathname: string): Promise<boolean> {
  const limiter = (env as { AUTH_LIMITER?: RateLimit }).AUTH_LIMITER;
  if (!limiter) return false;
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  return !(await limiter.limit({ key: `${APP_ID}:${pathname}:${ip}` })).success;
}
