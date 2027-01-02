import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { type Deps, startCleaning } from "../src/actions.ts";
import { isAllowed } from "../src/auth.ts";
import { APP_VERSION } from "../src/name.ts";
import { handlePanel } from "../src/panel.ts";
import { passwordSession, readSession } from "../src/panel-session.ts";
import { MIN_PASSWORD_LENGTH, passwordMatches, passwordTag, same } from "../src/password.ts";
import { getConfig } from "../src/schedule.ts";
import { RobotSilent } from "../src/session.ts";
import { getSetting, putSetting } from "../src/store.ts";
import { OfflineError } from "../src/vacuum.ts";
import { encryptMap, fakeMap } from "./fake-map.ts";
import { BASE, Clock, earlyInTheMinute, FakeRobot, type Json, mcpDeps, resetDb } from "./helpers.ts";

const PASSWORD = "test-owner-password-1"; // vitest.config.ts
const DAY = 24 * 3600_000;
const SEED = JSON.stringify({ version: 1, issuedAt: 5, vaultKey: "k", did: "1", model: "m", session: { userId: "1", passToken: "p", deviceId: "d", userAgent: "ua", ssecurity: "s", serviceToken: "t", region: "de" } });

/** env with some values changed; the original is not touched. */
const withEnv = (changes: Record<string, unknown>) => ({ ...env, AUTH_LIMITER: undefined, ...changes }) as unknown as Cloudflare.Env;
const noLimit = withEnv({});

type Call = { cookie?: string; origin?: string | null; type?: string; base?: string; e?: Cloudflare.Env; method?: string };

function call(deps: Deps, path: string, body?: unknown, { cookie, origin, type = "application/json", base = BASE, e = noLimit, method }: Call = {}): Promise<Response> {
  const headers = new Headers();
  if (cookie) headers.set("Cookie", cookie);
  if (body !== undefined) {
    headers.set("Content-Type", type);
    if (origin !== null) headers.set("Origin", origin ?? base);
  }
  return handlePanel(new Request(`${base}${path}`, { method: method ?? (body === undefined ? "GET" : "POST"), headers, body: body === undefined ? undefined : JSON.stringify(body) }), e, deps);
}

const cookieOf = (res: Response) => res.headers.getSetCookie()[0]!.split(";")[0]!;

async function signIn(deps: Deps, e = noLimit): Promise<string> {
  const res = await call(deps, "/login", { password: PASSWORD }, { e });
  expect(res.status).toBe(200);
  return cookieOf(res);
}

describe("panel", () => {
  let robot: FakeRobot;
  let deps: Deps;
  let cookie: string;

  beforeEach(async () => {
    await resetDb();
    robot = new FakeRobot();
    deps = mcpDeps(robot, new Clock(Date.UTC(2026, 11, 30, 12)));
    cookie = await signIn(deps);
  });

  const get = async (path: string): Promise<Json> => (await call(deps, path, undefined, { cookie })).json();
  const post = async (path: string, body: unknown): Promise<Json> => (await call(deps, path, body, { cookie })).json();

  describe("sign-in", () => {
    it("gives a session only for the right password, in a cookie no script or other site can use", async () => {
      const res = await call(deps, "/login", { password: ` ${PASSWORD} ` });
      const set = res.headers.getSetCookie();
      expect(set).toHaveLength(1);
      expect(set[0]).toMatch(/^__Host-vacuum_panel=\d{13}\.[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure$/);
      for (const password of ["", "test-owner-password-2", PASSWORD.toUpperCase(), PASSWORD.slice(0, -1), `${PASSWORD}x`]) {
        const wrong = await call(deps, "/login", { password });
        expect(wrong.status, password).toBe(403);
        expect(wrong.headers.getSetCookie()).toEqual([]);
        expect(await wrong.json()).toEqual({ ok: false, code: "wrong_password" });
      }
    });

    it("answers nothing and touches no robot without a valid session", async () => {
      const [value = ""] = cookie.split("=").slice(1);
      const [expires = "", sig = ""] = value.split(".");
      const forged = [
        undefined,
        "__Host-vacuum_panel=",
        `vacuum_panel=${value}`,
        `__Host-vacuum_panel=${Number(expires) + 1}.${sig}`,
        `__Host-vacuum_panel=${expires}.${"0".repeat(64)}`,
        `__Host-vacuum_panel=${value}0`,
      ];
      robot.asked.clear();
      for (const c of forged) {
        for (const path of ["/api/state", "/api/rooms", "/api/parts", "/api/map"]) {
          const res = await call(deps, path, undefined, { cookie: c });
          expect(res.status, `${path} ${c}`).toBe(401);
          expect(await res.json()).toMatchObject({ ok: false, code: "sign_in" });
        }
        for (const [path, body] of [["/api/clean", { mode: "dry" }], ["/api/command", { command: "locate" }], ["/api/reset", { part: "mop" }], ["/api/auto", {}]] as const) {
          expect((await call(deps, path, body, { cookie: c })).status, `${path} ${c}`).toBe(401);
        }
      }
      expect(robot.asked.size).toBe(0);
      expect(robot.log).toEqual([]);
    });

    it("ends a session after 30 days, renews one in use, and drops all of them with a new password", async () => {
      const now = Date.now();
      const at = (c: string, t: number, e = noLimit) => readSession(new Request(BASE, { headers: { Cookie: c } }), e, t);
      const c = (await passwordSession(new Request(BASE), noLimit, now)).split(";")[0]!;
      expect(await at(c, now)).toMatchObject({ renew: false });
      expect(await at(c, now + 2 * DAY)).toMatchObject({ renew: true });
      expect(await at(c, now + 30 * DAY)).toBeNull();
      expect(await at(c, now, withEnv({ OWNER_PASSWORD: "another-owner-password" }))).toBeNull();

      const old = (await passwordSession(new Request(BASE), noLimit, now - 2 * DAY)).split(";")[0]!;
      expect((await call(deps, "/api/state", undefined, { cookie: old })).headers.getSetCookie()).toHaveLength(1);
      expect((await call(deps, "/api/state", undefined, { cookie })).headers.getSetCookie()).toEqual([]);
    });

    it("refuses a session that would last longer than 30 days, although it is signed correctly", async () => {
      const now = Date.now();
      const c = (await passwordSession(new Request(BASE), noLimit, now + 2 * DAY)).split(";")[0]!;
      const at = (t: number) => readSession(new Request(BASE, { headers: { Cookie: c } }), noLimit, t);
      expect(await at(now)).toBeNull();
      expect(await at(now + 2 * DAY)).not.toBeNull();
    });

    it("takes no password of 15 characters", async () => {
      // The numbers themselves, not MIN_PASSWORD_LENGTH: a lower limit must not go unnoticed.
      const opens = (p: string) => passwordMatches(p, withEnv({ OWNER_PASSWORD: p }));
      expect(await opens("x".repeat(15))).toBe(false);
      expect(await opens("x".repeat(16))).toBe(true);
    });

    it("compares a password as a whole: none of 3,000 wrong ones passes", async () => {
      // Every comparison has its own random key. One that looked only at the first byte would let about 12 of them pass.
      const passed = await Promise.all(Array.from({ length: 3000 }, (_, i) => same(`wrong-${i}`, PASSWORD)));
      expect(passed).not.toContain(true);
      expect(await same(PASSWORD, PASSWORD)).toBe(true);
    });

    it("stays shut without a password or with a short one", async () => {
      for (const p of [undefined, "", "   ", "x".repeat(MIN_PASSWORD_LENGTH - 1)]) {
        const e = withEnv({ OWNER_PASSWORD: p });
        expect(await passwordMatches(p ?? "", e)).toBe(false);
        expect(await passwordTag(e)).toBeNull();
        const res = await call(deps, "/login", { password: p ?? "" }, { e });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ ok: false, code: "password_off" });
        expect((await call(deps, "/api/state", undefined, { cookie, e })).status).toBe(401);
      }
    });

    it("takes commands only from its own page", async () => {
      for (const over of [{ origin: "https://evil.example" }, { origin: null }, { origin: "null" }, { type: "text/plain" }]) {
        for (const path of ["/login", "/logout", "/api/command"]) {
          const res = await call(deps, path, path === "/login" ? { password: PASSWORD } : { command: "stop" }, { cookie, ...over });
          expect(res.status, `${path} ${JSON.stringify(over)}`).toBe(403);
          expect(res.headers.getSetCookie()).toEqual([]);
        }
      }
      expect(robot.log).toEqual([]);
      expect((await call(deps, "/api/command", undefined, { cookie })).status).toBe(405);
      expect((await call(deps, "/api/nothing", undefined, { cookie })).status).toBe(404);
    });

    it("takes no password over plain http, except on this computer", async () => {
      expect((await call(deps, "/login", { password: PASSWORD }, { base: BASE.replace("https:", "http:") })).status).toBe(403);
      const res = await call(deps, "/login", { password: PASSWORD }, { base: "http://localhost:8787" });
      expect(res.headers.getSetCookie()[0]).toMatch(/^vacuum_panel=[^;]+; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
      expect((await call(deps, "/api/state", undefined, { base: "http://localhost:8787", cookie: cookieOf(res) })).status).toBe(200);
    });

    it("signs out, and limits the tries from one address", async () => {
      const out = await call(deps, "/logout", {}, { cookie });
      expect(out.headers.getSetCookie()[0]).toMatch(/^__Host-vacuum_panel=; .*Max-Age=0; Secure$/);
      const codes: number[] = [];
      await earlyInTheMinute();
      for (let i = 0; i < 12; i++) {
        const res = await SELF.fetch(`${BASE}/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: BASE, "CF-Connecting-IP": "192.0.2.77" },
          body: JSON.stringify({ password: "wrong-wrong-wrong-wrong" }),
        });
        codes.push(res.status);
        await res.body?.cancel();
      }
      expect(codes.slice(0, 10)).toEqual(Array(10).fill(403));
      expect(codes.slice(10)).toEqual([429, 429]);
    });

    it("refuses a body that is too large or has anything unexpected in it", async () => {
      expect((await call(deps, "/login", { password: "x".repeat(5000) })).status).toBe(413);
      for (const body of [{ mode: "turbo" }, { mode: "dry", rooms: ["1"] }, { mode: "dry", extra: 1 }, { mode: "dry", passes: 4 }, [], null, "dry"]) {
        expect((await call(deps, "/api/clean", body, { cookie })).status, JSON.stringify(body)).toBe(400);
      }
      expect((await call(deps, "/api/command", { command: "constructor" }, { cookie })).status).toBe(400);
      expect(robot.log).toEqual([]);
    });
  });

  describe("state", () => {
    it("shows the robot, its faults and the commands that fit", async () => {
      const s = await get("/api/state");
      expect(s).toMatchObject({
        ok: true,
        version: APP_VERSION,
        place: "cloud",
        problem: null,
        model: { code: "xiaomi.vacuum.d109gl", verified: true, modes: ["dry", "mop_only", "wet", "dry_then_wet"], passes: [1, 2, 3], carpets: true },
        robot: { status: 9, cleaning: false, battery: 100, areaM2: 45, minutes: 45, faults: [], faultsLive: true },
      });
      expect(s.robot.can).toEqual({ start: true, pause: false, resume: false, stop: false, dock: false, locate: true, wash_mop: true, dry_mop: true, empty_dust: true, stop_wash: false, stop_dry: false });
      robot.status = 16;
      expect((await get("/api/state")).robot.can).toMatchObject({ start: false, pause: true, stop: true, dock: true, wash_mop: false, empty_dust: false });
      robot.status = 5;
      expect((await get("/api/state")).robot.can).toMatchObject({ start: false, pause: false, resume: true, stop: true });
      robot.status = 14;
      expect((await get("/api/state")).robot.can).toMatchObject({ start: true, stop_dry: true, stop_wash: false, wash_mop: false, empty_dust: true });
      robot.status = 15;
      robot.faults = [210030];
      expect((await get("/api/state")).robot).toMatchObject({ faults: [210030], can: { start: true, dry_mop: true, dock: true } });
      robot.faults = [210009];
      expect((await get("/api/state")).robot.can).toMatchObject({ dry_mop: false, dock: true });
    });

    it("offers to cancel a start that waits for the robot", async () => {
      expect((await get("/api/state")).robot.can.stop).toBe(false);
      await putSetting(env.DB, "pending_start", { label: "x" } as never, 1);
      expect(await get("/api/state")).toMatchObject({ waiting: { start: true }, robot: { can: { stop: true } } });
    });

    it("says of no start that it waits while settings are put back, or after a stop by hand", async () => {
      const row = { id: "x", untilMs: deps.now() + 60_000 };
      const seen = async () => {
        const { waiting, robot: r } = await get("/api/state");
        return [waiting.start, r.can.stop];
      };
      await putSetting(env.DB, "start_in_progress", { ...row, restore: true }, 1);
      expect(await seen()).toEqual([false, false]);
      await putSetting(env.DB, "pending_start", { label: "x", ran: true } as never, 1);
      expect(await seen()).toEqual([false, false]);
      await putSetting(env.DB, "start_in_progress", row, 1);
      expect(await seen()).toEqual([true, true]);
    });

    it("offers Stop while a start is still being checked", async () => {
      robot.wakeAfterPolls = 1000;
      let during: Json | undefined;
      await startCleaning(env.DB, { ...deps, sleep: async (ms) => (await deps.sleep(ms), void (during ??= await get("/api/state"))) }, { mode: "wet" });
      expect(during).toMatchObject({ waiting: { start: true }, robot: { status: 9, can: { stop: true } } });
    });

    it("offers Stop and Dock wherever the robot may be on the floor", async () => {
      const offered = async () => {
        const { can } = (await get("/api/state")).robot;
        return ["stop", "dock"].filter((c) => can[c]);
      };
      for (const status of [3, 4, 5, 7, 8, 10, 12, 15, 16, 17, 18, 19, 20]) {
        robot.status = status;
        expect(await offered(), String(status)).toEqual(["stop", "dock"]);
      }
      for (const status of [6, 13, 21]) {
        robot.status = status; // on its way to the dock already
        expect(await offered(), String(status)).toEqual(["stop"]);
      }
      for (const status of [2, 9, 11, 14]) {
        robot.status = status;
        expect(await offered(), String(status)).toEqual([]);
      }
      robot.failProps.add("2.2");
      expect(await offered(), "not read").toEqual(["stop", "dock"]);
      robot = new FakeRobot();
      deps = { ...deps, client: robot };
      robot.model = "xiaomi.vacuum.qv42gl";
      robot.status = 27;
      expect(await offered(), "a status of another model").toEqual(["stop", "dock"]);
    });

    it("always gives a time zone the browser takes, and says when TIMEZONE is missing or no time zone", async () => {
      await post("/api/auto", { times: ["10:00"], days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] });
      const good = await get("/api/state");
      expect(good).toMatchObject({ tz: "Europe/Kyiv", tzProblem: null, tzName: "Europe/Kyiv" });
      expect(good.auto.nextCheckMs).toBeGreaterThan(0);
      for (const [name, tzProblem] of [["", "missing"], ["Kyiv", "invalid"]] as const) {
        deps = { ...deps, tz: name };
        expect(await get("/api/state")).toMatchObject({ ok: true, tz: "UTC", tzProblem, tzName: name, robot: { status: 9 }, auto: { times: ["10:00"], nextCheckMs: null } });
        expect(await post("/api/auto", { enabled: false })).toEqual({ ok: true, code: "saved" });
      }
      deps = { ...deps, tz: undefined as unknown as string };
      expect(await get("/api/state")).toMatchObject({ tz: "UTC", tzProblem: "missing", tzName: "" });
    });

    it("offers no start when the status did not read", async () => {
      robot.failProps.add("2.2");
      expect((await get("/api/state")).robot).toMatchObject({ status: null, can: { start: false, wash_mop: false } });
    });

    it("at home says which way the robot is reached, and does not blame the cloud for a silent robot", async () => {
      expect(await get("/api/state")).toMatchObject({ way: "cloud", relogin: false });
      await putSetting(env.DB, "renew", { lastAttemptMs: 1, lastOkMs: null, lastError: "x", reloginRequired: true }, 1);
      let answer: unknown = null;
      const e = withEnv({ RUNS_AT: "home", HOME_ROBOT: "{}", ROBOT: {}, XIAOMI_SESSION: SEED });
      const direct = { ...deps, client: Object.assign(robot, { getProps: async () => Promise.reject(answer) }) };
      const state = async () => (await call(direct, "/api/state", undefined, { cookie, e })).json();
      for (const [error, problem] of [
        [new RobotSilent("x", false), "silent"],
        [new RobotSilent("x", true), "robot_key"],
        [new OfflineError(), "offline"],
        [new Error("x"), "program"],
      ] as const) {
        answer = error;
        expect(await state()).toMatchObject({ way: "direct", relogin: true, robot: null, problem });
      }
      // The same with the cloud as the only way.
      answer = new Error("x");
      expect(await (await call(direct, "/api/state", undefined, { cookie, e: withEnv({ XIAOMI_SESSION: SEED }) })).json()).toMatchObject({ way: "cloud", problem: "relogin" });
    });

    it("tells an offline robot, a missing login and an unsupported model apart, and still shows the settings", async () => {
      robot.offline = true;
      expect(await get("/api/state")).toMatchObject({ ok: true, robot: null, problem: "offline", auto: { enabled: true } });
      expect(await get("/api/parts")).toMatchObject({ ok: false, code: "offline" });
      robot.offline = false;
      robot.model = "other.vacuum.x1";
      robot.asked.clear();
      expect(await get("/api/state")).toMatchObject({ robot: null, problem: "unsupported" });
      expect(robot.asked.size).toBe(0);
      const none = await call({ ...deps, client: null }, "/api/state", undefined, { cookie });
      expect(await none.json()).toMatchObject({ robot: null, problem: "no_login", model: null });
    });

    it("never sends out the Xiaomi login or the password", async () => {
      const e = withEnv({ XIAOMI_SESSION: JSON.stringify({ secret: "xiaomi-secret-value" }) });
      const res = await call(deps, "/api/state", undefined, { cookie, e });
      const text = await res.text();
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      for (const secret of ["xiaomi-secret-value", PASSWORD, "test-client-secret", "vaultKey"]) expect(text).not.toContain(secret);
    });
  });

  describe("map", () => {
    it("gives the picture with rooms that a clean then accepts", async () => {
      robot.mapBlob = await encryptMap(JSON.stringify(await fakeMap([3, 5, 7])), robot.model, robot.did);
      const m = await get("/api/map");
      expect(m).toMatchObject({ ok: true, live: true, width: 190, height: 130, atMs: null });
      expect(m.mapUid).toBe((await get("/api/rooms")).mapUid);
      expect(await post("/api/clean", { mode: "dry", rooms: [m.rooms[1].id], mapUid: m.mapUid })).toMatchObject({ ok: true, code: "started" });
      expect(robot.log.some((l) => l.startsWith("action 2.16") && l.includes("5"))).toBe(true);
    });

    it("still names the rooms while the robot is offline, but starts nothing there", async () => {
      robot.mapBlob = await encryptMap(JSON.stringify({ ...(await fakeMap([3, 5, 7])), room_attrs: [{ room_id: 5, name: "Kitchen" }] }), robot.model, robot.did);
      const { mapUid } = await get("/api/rooms");
      expect(await get("/api/map")).toMatchObject({ live: true, names: [] });
      robot.offline = true;
      const m = await get("/api/map");
      expect(m).toMatchObject({ ok: true, live: false, mapUid: null, rooms: [{ id: 3 }, { id: 5 }, { id: 7 }] });
      expect(m.names).toContainEqual({ id: 5, name: "Kitchen" });
      robot.log = [];
      expect((await post("/api/clean", { mode: "dry", rooms: [5], mapUid })).ok).toBe(false);
      expect(robot.log.filter((l) => l.startsWith("action"))).toEqual([]);
    });

    it("says so when the map cannot be read", async () => {
      robot.mapBlob = new TextEncoder().encode("broken");
      robot.offline = true;
      expect(await get("/api/map")).toMatchObject({ ok: false, code: "offline" });
      robot.offline = false;
      expect(await get("/api/map")).toMatchObject({ ok: false, code: "error" });
    });
  });

  describe("commands", () => {
    it("starts a clean with the chosen rooms and settings", async () => {
      const list = await get("/api/rooms");
      expect(list.rooms.map((r: Json) => r.id)).toEqual([3, 5, 7]);
      const got = await post("/api/clean", { mode: "wet", rooms: [3, 5], mapUid: list.mapUid, water: "high", passes: 2, suction: "strong", carpets: "avoid" });
      expect(got).toMatchObject({ ok: true, code: "started", notApplied: [] });
      expect(robot).toMatchObject({ water: 3, passes: 2, suction: 3, carpetAvoidance: true, carpetMethod: 1 });
      expect(robot.log.some((l) => l.startsWith("action 2.16") && l.includes("3,5"))).toBe(true);
      expect((await get("/api/state")).waiting.restore).toBe(true);
    });

    it("says when the robot runs in another mode than asked", async () => {
      expect(await post("/api/clean", { mode: "dry" })).toMatchObject({ code: "started", wrongMode: null });
      robot = new FakeRobot();
      deps = { ...deps, client: robot };
      robot.startSteps = [{ status: 17 }];
      expect(await post("/api/clean", { mode: "dry" })).toMatchObject({ code: "started", wrongMode: { asked: "dry", status: 17 } });
      // The room is set to vacuum and mop in Mi Home, so the station washes the mop first: 2.40 already tells the mode.
      robot = new FakeRobot();
      deps = { ...deps, client: robot };
      robot.startSteps = [{ status: 7, cleanMode: 3 }];
      expect(await post("/api/clean", { mode: "dry", rooms: [5], mapUid: "77" })).toMatchObject({ code: "accepted", wrongMode: { asked: "dry", status: 16 } });
      expect(await post("/api/clean", { mode: "wet" })).toMatchObject({ code: "busy", wrongMode: null });
    });

    it("says when a start was cancelled, and when somebody stopped the robot by hand", async () => {
      expect(await post("/api/clean", { mode: "dry" })).toMatchObject({ code: "started", stoppedByHand: false });
      const fresh = (over: Partial<typeof deps> = {}) => {
        robot = new FakeRobot();
        deps = { ...deps, client: robot, ...over };
      };
      fresh();
      robot.wakeAfterPolls = 99;
      let armed = true;
      const sleep = deps.sleep;
      deps = {
        ...deps,
        sleep: async (ms) => {
          if (armed) {
            armed = false;
            await post("/api/command", { command: "stop" });
          }
          return sleep(ms);
        },
      };
      expect(await post("/api/clean", { mode: "dry" })).toMatchObject({ ok: false, code: "cancelled", stoppedByHand: false });
      fresh({ sleep });
      robot.startSteps = [{ status: 6 }]; // sent home at the robot just after it set off
      expect(await post("/api/clean", { mode: "dry" })).toMatchObject({ ok: true, code: "accepted", stoppedByHand: true });
      expect((await get("/api/state")).waiting.start).toBeFalsy();
      // It left the floor while the program was still looking at the mode.
      fresh();
      robot.startSteps = [{ status: 16 }, { status: 15, faults: [210013] }];
      expect(await post("/api/clean", { mode: "dry" })).toMatchObject({ ok: true, code: "started", gone: true });
    });

    it("starts nothing when the map or the rooms are not the ones the page showed", async () => {
      for (const body of [{ rooms: [3], mapUid: "1" }, { rooms: [3], mapUid: null }, { rooms: [4], mapUid: "77" }, { rooms: [3, 4], mapUid: "77" }]) {
        robot.log = [];
        const got = await post("/api/clean", { mode: "dry", ...body });
        expect(got, JSON.stringify(body)).toMatchObject({ ok: false, code: "error" });
        expect(robot.log.filter((l) => !l.startsWith("call "))).toEqual([]);
      }
    });

    it("says so when the robot is busy or does not react", async () => {
      robot.ignoreStarts = 9;
      expect(await post("/api/clean", { mode: "dry" })).toMatchObject({ code: expect.stringMatching(/^(accepted|failed)$/) });
      robot.status = 16;
      expect(await post("/api/clean", { mode: "dry" })).toMatchObject({ ok: false, code: "busy" });
      expect(await post("/api/command", { command: "wash_mop" })).toMatchObject({ ok: false, code: "refused" });
      robot.unclearActions.set("6.1", -704083036);
      expect(await post("/api/command", { command: "locate" })).toMatchObject({ ok: false, code: "unconfirmed", detail: expect.stringContaining("was sent, but the robot did not confirm it") });
      robot.unclearActions.clear();
    });

    it("sends the simple commands, and a stop also cancels a start that waits for the robot", async () => {
      robot.status = 4;
      await putSetting(env.DB, "pending_start", { label: "x" } as never, 1);
      expect(await post("/api/command", { command: "stop" })).toMatchObject({ ok: true, code: "accepted", obeyed: true, status: 1, starting: true });
      expect(robot.log).toEqual(["action 2.2 []"]);
      expect(await getSetting(env.DB, "pending_start")).toBeNull();
    });

    it("says when the robot did not obey", async () => {
      robot.status = 4;
      robot.ignoreHalts = 9;
      expect(await post("/api/command", { command: "stop" })).toMatchObject({ ok: false, code: "not_obeyed", obeyed: false, status: 4 });
    });

    it("shows the parts and resets the counter of one", async () => {
      const before = (await get("/api/parts")).parts;
      expect(before.map((p: Json) => p.id)).not.toContain("detergent"); // the X20 Max has none
      expect(before.find((p: Json) => p.id === "filter")).toEqual({ id: "filter", percent: 50, hours: 75, reset: true });
      expect(await post("/api/reset", { part: "filter" })).toMatchObject({ ok: true, code: "reset" });
      expect((await get("/api/parts")).parts.find((p: Json) => p.id === "filter").percent).toBe(100);
      expect(robot.consumables[9]![0]).toBe(80);
    });

    it("saves the automation, and refuses a time that is not one", async () => {
      const auto = { enabled: true, times: ["18:00", "9:30"], days: ["mon", "sun"], trigger: "water", wait_minutes: 20 };
      expect(await post("/api/auto", auto)).toEqual({ ok: true, code: "saved" });
      expect(await getConfig(env.DB)).toMatchObject({ enabled: true, times: ["09:30", "18:00"], days: [1, 7], trigger: "water", waitMinutes: 20 });
      expect((await get("/api/state")).auto).toMatchObject({ times: ["09:30", "18:00"], days: ["mon", "sun"], trigger: "water", waitMinutes: 20, confirmTimes: false });
      expect(await post("/api/auto", { ...auto, times: ["25:00"] })).toMatchObject({ ok: false, code: "error" });
      expect((await getConfig(env.DB)).times).toEqual(["09:30", "18:00"]);
    });

    it("asks to confirm the times after the robot's own schedule changed", async () => {
      await putSetting(env.DB, "robot_schedule_changed_ms", deps.now() + 1, deps.now());
      expect((await get("/api/state")).auto.confirmTimes).toBe(true);
    });

    it("saves any part of the automation alone, and only times or days confirm the times", async () => {
      await post("/api/auto", { enabled: true, times: ["10:00"], days: ["mon"], trigger: "water", wait_minutes: 20 });
      const before = await getConfig(env.DB);
      await putSetting(env.DB, "robot_schedule_changed_ms", deps.now() + 1, deps.now());
      deps = { ...deps, now: () => before.timesConfirmedMs + 1000 };
      for (const body of [{ enabled: false }, { trigger: "missed" }, { wait_minutes: 30 }]) {
        expect(await post("/api/auto", body), JSON.stringify(body)).toEqual({ ok: true, code: "saved" });
        expect((await get("/api/state")).auto.confirmTimes, JSON.stringify(body)).toBe(true);
      }
      expect(await getConfig(env.DB)).toEqual({ ...before, enabled: false, trigger: "missed", waitMinutes: 30 });
      expect(await post("/api/auto", { days: ["mon", "tue"] })).toEqual({ ok: true, code: "saved" });
      expect((await get("/api/state")).auto).toMatchObject({ enabled: false, times: ["10:00"], days: ["mon", "tue"], confirmTimes: false });
      for (const body of [{}, { enabled: "no" }, { enabled: true, extra: 1 }]) expect((await call(deps, "/api/auto", body, { cookie })).status, JSON.stringify(body)).toBe(400);
    });

    it("leaves the rooms as Claude names them alone", async () => {
      await expect(startCleaning(env.DB, deps, { mode: "dry", rooms: ["attic"] })).rejects.toThrow("Room not found");
      expect(robot.log.filter((l) => !l.startsWith("call "))).toEqual([]);
    });
  });
});

describe("connecting Claude with the password", () => {
  const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
  let ip = 0;

  /** Opens the consent page like a browser; the cookies come back with every later request. */
  async function consent() {
    const from = `198.51.100.${++ip}`;
    const reg = await SELF.fetch(`${BASE}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": from },
      body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
    });
    const { client_id } = (await reg.json()) as { client_id: string };
    const verifier = "v".repeat(43);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, state: "s1", scope: "vacuum", code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp` });
    const res = await SELF.fetch(`${BASE}/authorize?${q}`, { headers: { "CF-Connecting-IP": from } });
    const html = await res.text();
    const cookies = res.headers.getSetCookie().map((c) => c.split(";")[0]!).join("; ");
    const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "";
    const hidden = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "";
    const send = (password: string, headers: Record<string, string> = { Origin: BASE }) =>
      SELF.fetch(`${BASE}/authorize`, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": from, Cookie: cookies, ...headers },
        body: new URLSearchParams({ handle, action: "approve-password", client: hidden("client"), host: hidden("host"), password }).toString(),
      });
    return { res, html, send, client_id, verifier };
  }

  beforeEach(resetDb);

  it("connects with the right password after a wrong one, and a new password cuts the connection off", async () => {
    const c = await consent();
    expect(c.res.status).toBe(200);
    expect(c.html).toContain('type="password"');
    // With "no-referrer" a browser sends "Origin: null" with the form, and the password would never be taken.
    expect(c.res.headers.get("Referrer-Policy")).toBe("same-origin");

    const wrong = await c.send("wrong-wrong-wrong-wrong");
    expect(wrong.status).toBe(403);
    const again = await wrong.text();
    expect(again).toContain("Wrong password");
    expect(again).toContain("<b>Claude</b>");
    expect(again).toContain("<b>claude.ai</b>");
    expect(again).toContain('value="deny"');

    const good = await c.send(PASSWORD);
    expect(good.status).toBe(302);
    const back = new URL(good.headers.get("Location")!);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    const token = await SELF.fetch(`${BASE}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code")!, client_id: c.client_id, redirect_uri: REDIRECT, code_verifier: c.verifier, resource: `${BASE}/mcp` }).toString(),
    });
    const { access_token, refresh_token } = (await token.json()) as { access_token: string; refresh_token: string };
    expect(access_token).toBeTruthy();
    const tools = () =>
      SELF.fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    const ok = await tools();
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("start_cleaning");

    const e = env as unknown as Record<string, unknown>;
    e.OWNER_PASSWORD = "another-owner-password";
    try {
      const cut = await tools();
      expect(cut.status).toBe(401);
      expect(cut.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
      await cut.body?.cancel();
      const refresh = await SELF.fetch(`${BASE}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token, client_id: c.client_id }).toString(),
      });
      expect(refresh.status).toBe(400);
      expect(await refresh.json()).toMatchObject({ error: "invalid_grant" });
    } finally {
      e.OWNER_PASSWORD = PASSWORD;
    }
  });

  it("takes the password only from its own page", async () => {
    const c = await consent();
    for (const headers of [{}, { Origin: "null" }, { Origin: "https://evil.example" }]) {
      const res = await c.send(PASSWORD, headers as Record<string, string>);
      expect(res.status, JSON.stringify(headers)).toBe(403);
      expect(res.headers.get("Location")).toBeNull();
      await res.body?.cancel();
    }
  });

  it("shows only the ways to sign in that are on", async () => {
    const e = env as unknown as Record<string, unknown>;
    const saved = { ...e };
    try {
      Object.assign(e, { GITHUB_CLIENT_ID: "", GOOGLE_CLIENT_ID: "" });
      const only = (await consent()).html;
      expect(only).toContain('type="password"');
      expect(only).not.toMatch(/GitHub|Google/);
      e.OWNER_PASSWORD = "short";
      const none = await consent();
      expect(none.res.status).toBe(503);
      e.GITHUB_CLIENT_ID = "test-client-id";
      const github = (await consent()).html;
      expect(github).toContain("Sign in with GitHub");
      expect(github).not.toContain('type="password"');
      e.ALLOWED_GITHUB_ID = "0";
      expect((await consent()).res.status).toBe(503);
    } finally {
      for (const k of ["GITHUB_CLIENT_ID", "GOOGLE_CLIENT_ID", "OWNER_PASSWORD", "ALLOWED_GITHUB_ID"]) e[k] = saved[k];
    }
  });

  it("ends GitHub connections when GitHub sign-in is turned off", async () => {
    const props = { provider: "github", githubId: Number(env.ALLOWED_GITHUB_ID), login: "x" };
    expect(await isAllowed(props, env)).toBe(true);
    for (const off of [{ GITHUB_CLIENT_ID: "" }, { GITHUB_CLIENT_SECRET: undefined }, { ALLOWED_GITHUB_ID: "0" }]) {
      expect(await isAllowed(props, withEnv(off)), JSON.stringify(off)).toBe(false);
    }
  });

  it("exports from the entry file only what the Workers runtime takes", async () => {
    for (const [name, value] of Object.entries(await import("../src/index.ts"))) {
      if (name !== "default") expect(typeof value, name).toBe("function");
    }
  });

  it("refuses props that only claim a password", async () => {
    const tag = await passwordTag(env);
    expect(await isAllowed({ provider: "password", tag }, env)).toBe(true);
    for (const props of [{ provider: "password" }, { provider: "password", tag: null }, { provider: "password", tag: "0".repeat(32) }, null, undefined, "password"]) {
      expect(await isAllowed(props, env), JSON.stringify(props)).toBe(false);
    }
    // No password set: a connection without a tag must not match "no tag".
    expect(await isAllowed({ provider: "password", tag: null }, withEnv({ OWNER_PASSWORD: "" }))).toBe(false);
  });
});
