// Kept out of index.ts: the Workers runtime does not start when the entry file exports a plain value.
import { APP_ID } from "./name.ts";

/** One sign-in needs about 3 of these requests (register, show consent, confirm). */
export const AUTH_DAILY_CAP = 50;

/** At most 10 requests a minute from one address to one path (AUTH_LIMITER). No limit where the binding is missing. */
export async function burstRefused(request: Request, env: Cloudflare.Env, pathname: string): Promise<boolean> {
  const limiter = (env as { AUTH_LIMITER?: RateLimit }).AUTH_LIMITER;
  if (!limiter) return false;
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  return !(await limiter.limit({ key: `${APP_ID}:${pathname}:${ip}` })).success;
}
