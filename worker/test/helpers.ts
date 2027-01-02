import { env } from "cloudflare:test";
import { expect } from "vitest";
import { type Deps, handleMcp } from "../src/mcp.ts";
import { type AutoDryConfig, changeConfig } from "../src/schedule.ts";
import type { MiotClient } from "../src/session.ts";
import { runTick, type TickDeps } from "../src/watchdog.ts";

export { FakeRobot } from "./fake-robot.ts";

export const TZ = "Europe/Kyiv";
export const BASE = "https://vacuum.test";

/** A clock that only moves when the code under test sleeps (or the test says so). */
export class Clock {
  constructor(public t: number) {}
  now = () => this.t;
  sleep = async (ms: number) => {
    this.t += ms;
  };
  advance(ms: number) {
    this.t += ms;
  }
}

export function tickDeps(robot: MiotClient | null, clock: Clock, over: Partial<TickDeps> = {}): TickDeps {
  return { client: robot, now: clock.now, sleep: clock.sleep, tz: TZ, startTimeoutMs: 100_000, pollMs: 10_000, ...over };
}

export function mcpDeps(robot: MiotClient | null, clock: Clock, over: Partial<Deps> = {}): Deps {
  return { client: robot, now: clock.now, sleep: clock.sleep, tz: TZ, startTimeoutMs: 25_000, pollMs: 5_000, ...over };
}

/** Saves the settings whole, whatever was there before. The program itself changes only what the owner asked for. */
export async function saveConfig(db: D1Database, config: AutoDryConfig, now: number): Promise<void> {
  await changeConfig(db, now, () => config);
}

/** The database with `around` in the way of every question to it. `sql`: its text, for a batch all of them in lines. */
export function hookedDb(around: <T>(ask: () => Promise<T>, sql: string) => Promise<T>): D1Database {
  type Wrapped = { st: D1PreparedStatement; sql: string };
  const wrap = (st: D1PreparedStatement, sql: string): unknown => ({
    st,
    sql,
    bind: (...args: unknown[]) => wrap(st.bind(...args), sql),
    first: () => around(() => st.first(), sql),
    run: () => around(() => st.run(), sql),
    all: () => around(() => st.all(), sql),
  });
  return {
    prepare: (sql: string) => wrap(env.DB.prepare(sql), sql),
    batch: (list: Wrapped[]) => around(() => env.DB.batch(list.map((x) => x.st)), list.map((x) => x.sql).join("\n")),
  } as unknown as D1Database;
}

/** The database, where the first question with `sql` in its text fails, or the first `times`. `after`: once it is carried out; only the answer is lost. */
export function failingDb(sql: string | RegExp, { times = 1, after = false } = {}): D1Database {
  return hookedDb(async (ask, text) => {
    const fails = (typeof sql === "string" ? text.includes(sql) : sql.test(text)) && times-- > 0;
    if (fails && !after) throw new Error("D1_ERROR: storage is not available");
    const answer = await ask();
    if (fails) throw new Error("D1_ERROR: network connection lost");
    return answer;
  });
}

export async function resetDb(): Promise<void> {
  await env.DB.batch(["settings", "events", "observations", "slots", "auth_budget"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
}

export type Json = Record<string, any>;

/** Calls an MCP tool the way Claude would. `e`: other settings than the test ones. */
export async function callTool(name: string, args: Record<string, unknown>, d: Deps, e: Cloudflare.Env = env) {
  const req = new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const res = await handleMcp(req, e, d);
  expect(res.status).toBe(200);
  const raw = await res.text();
  const json = raw.trimStart().startsWith("{") ? JSON.parse(raw) : JSON.parse(raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  const result = json.result as { content: { text: string }[]; isError?: boolean };
  const text = result.content[0]!.text;
  return { isError: result.isError ?? false, text, data: (result.isError ? null : JSON.parse(text)) as Json };
}

/** Miniflare counts requests in wall-clock minutes: waits for the next one if this one is nearly over. */
export async function earlyInTheMinute(): Promise<void> {
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 5_000) await new Promise((r) => setTimeout(r, left + 50));
}

/** The database, and `fn` once just before the first statement with `sql` in its text (not in a batch): another run comes in between. */
export function dbWith(sql: string, fn: () => Promise<unknown>): D1Database {
  type Wrapped = { st: D1PreparedStatement };
  let done = false;
  const before = async (hit: boolean) => {
    if (!hit || done) return;
    done = true;
    await fn();
  };
  const wrap = (st: D1PreparedStatement, hit: boolean): unknown => ({
    st,
    bind: (...args: unknown[]) => wrap(st.bind(...args), hit),
    first: async () => (await before(hit), st.first()),
    run: async () => (await before(hit), st.run()),
    all: async () => (await before(hit), st.all()),
  });
  return {
    prepare: (text: string) => wrap(env.DB.prepare(text), text.includes(sql)),
    batch: (list: Wrapped[]) => env.DB.batch(list.map((x) => x.st)),
  } as unknown as D1Database;
}

/** Runs a cron tick every 5 minutes from the clock's time up to and including `untilMs`. */
export async function ticksUntil(robot: MiotClient | null, clock: Clock, untilMs: number, over: Partial<TickDeps> = {}): Promise<void> {
  while (clock.t <= untilMs) {
    await runTick(env.DB, tickDeps(robot, clock, over));
    clock.t += 5 * 60_000;
  }
}

export async function events(): Promise<{ kind: string; message: string }[]> {
  const { results } = await env.DB.prepare("SELECT kind, message FROM events ORDER BY id").all<{ kind: string; message: string }>();
  return results;
}
