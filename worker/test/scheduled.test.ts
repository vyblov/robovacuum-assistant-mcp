// What the timer's entry adds around a check (scheduled() in index.ts). The check itself is tested in watchdog.test.ts.
import { createScheduledController, env } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import type { RobotCall } from "../src/session.ts";
import { putSetting } from "../src/store.ts";
import { FakeRobot, resetDb } from "./helpers.ts";

const MIN = 60_000;
const LOGIN = JSON.stringify({
  version: 1, issuedAt: 5, vaultKey: "k", did: "123456789", model: "xiaomi.vacuum.d109gl",
  session: { userId: "1", cUserId: "c", passToken: "SECRET", deviceId: "d", userAgent: "ua", ssecurity: btoa("0123456789abcdef"), serviceToken: "SECRET", region: "de" },
});
/** One check by the timer. Without `over` there is no Xiaomi login. */
const check = (over: Partial<Cloudflare.Env> = {}) => worker.scheduled!(createScheduledController(), { ...env, ...over }, {} as ExecutionContext);
/** As local/server.ts gives it: a robot that answers. */
const atHome = (robot: FakeRobot) =>
  ({
    RUNS_AT: "home",
    HOME_ROBOT: JSON.stringify({ did: robot.did, model: robot.model, issuedAt: 5 }),
    ROBOT: {
      fetch: async (_: string, init: RequestInit) => {
        const c = JSON.parse(init.body as string) as RobotCall;
        return Response.json({ ok: true, value: c.do === "get" ? await robot.getProps(c.props) : [] });
      },
    },
  }) as unknown as Partial<Cloudflare.Env>;

let said: string[];
beforeEach(async () => {
  await resetDb();
  await check(atHome(new FakeRobot())); // the Worker remembers what it said last: a check that works ends that
  said = [];
  vi.spyOn(console, "error").mockImplementation((...words) => void said.push(words.join(" ")));
});
afterEach(() => vi.restoreAllMocks());

it("a check that does not work says so in the log, once per problem and without the login", async () => {
  const cutOff = LOGIN.slice(0, -5);
  await check({ XIAOMI_SESSION: cutOff });
  await check({ XIAOMI_SESSION: cutOff });
  expect(said).toEqual(["The check did not work: it is not JSON (maybe it was cut off when it was copied)"]);
  await check();
  await check();
  expect(said.slice(1)).toEqual(["The check did not work: no Xiaomi session"]);
  await check(atHome(new FakeRobot()));
  expect(said).toHaveLength(2); // a check that works says nothing
  await check();
  expect(said).toHaveLength(3); // the same trouble, but a new one
  expect(said.join()).not.toContain("SECRET");
});

it("another number in the same words is no new problem", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("no", { status: 401 }));
  await check({ XIAOMI_SESSION: LOGIN }); // takes over the login and tries to renew it
  said = [];
  for (const ago of [1, 4, 8]) {
    await putSetting(env.DB, "renew", { lastAttemptMs: Date.now() - ago * MIN, lastOkMs: null, lastError: "x", reloginRequired: false }, 1);
    await check({ XIAOMI_SESSION: LOGIN });
  }
  expect(said).toEqual(["The check did not work: The renewal of the Xiaomi login is postponed (x); the next try is in about 9 min."]);
});
