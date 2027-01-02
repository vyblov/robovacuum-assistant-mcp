// What the timer's entry adds around a check (scheduled() in index.ts). The check itself is tested in watchdog.test.ts,
// the messages to the phone in alerts.test.ts.
import { createScheduledController, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import type { RobotCall } from "../src/session.ts";
import { getSetting, putSetting } from "../src/store.ts";
import { dbWith, FakeRobot, resetDb } from "./helpers.ts";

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

describe("messages to the phone", () => {
  const ADDRESS = "https://ntfy.example/secret-topic";
  let posted: string[];
  let status: number;
  beforeEach(() => {
    [posted, status] = [[], 200];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      posted.push(`${url as string} ${init!.body as string}`);
      if (!status) throw new Error(`no way to ${ADDRESS}`);
      return new Response("x", { status });
    });
  });

  it("go to ALERT_URL after a check, in the language of ALERT_LANGUAGE", async () => {
    await check({ ...atHome(new FakeRobot()), ALERT_URL: ADDRESS, ALERT_LANGUAGE: "uk" });
    expect(posted).toEqual([`${ADDRESS} Сповіщення ввімкнено. Повідомлення приходить, лише коли потрібні ви.`]);
  });

  it("go nowhere without ALERT_URL, and what happens meanwhile is no news later", async () => {
    await check({ ALERT_URL: ADDRESS });
    expect(await getSetting(env.DB, "alerts")).not.toBeNull();
    await check({ ALERT_URL: "" });
    await check();
    expect(posted).toHaveLength(1);
    expect(await getSetting(env.DB, "alerts")).toBeNull();
  });

  it("break no check when they fail in the program itself, and the log does not repeat that error", async () => {
    const DB = dbWith("$.alert", async () => Promise.reject(new Error(`no such column near ${ADDRESS}`)));
    await expect(check({ ...atHome(new FakeRobot()), DB, ALERT_URL: ADDRESS })).resolves.toBeUndefined();
    expect(said).toEqual(["No message to the phone: an error in the program or its database"]);
    expect(posted).toEqual([]);
  });

  it("that do not get through are named in the log, once and without the address", async () => {
    const robot = atHome(new FakeRobot());
    for (status of [429, 429, 0, 200, 200]) await check({ ...robot, ALERT_URL: ADDRESS });
    for (const url of ["http://ntfy.example/secret-topic", "secret-topic"]) await check({ ...robot, ALERT_URL: url });
    await check({ ALERT_URL: "http://192.168.1.5/secret-topic" }); // on Cloudflare this leads nowhere
    expect(posted).toHaveLength(4);
    expect(said).toEqual([
      "No message to the phone: the server answered HTTP 429. The next check tries again",
      "No message to the phone: the server could not be reached (a wrong name, a certificate that is not accepted, or no answer within 10 seconds). The next check tries again",
      "No message to the phone: ALERT_URL has to be an address with https:// (http:// only to a server in the home network), without a user name in it",
      "The check did not work: no Xiaomi session",
      "No message to the phone: ALERT_URL has to be an address with https://, without a user name in it",
    ]);
  });
});
