// The direct way to the robot, as the Worker sees it: a binding that local/server.ts gives (here a stand-in).
// What that binding does with the network is tested in local/robot.test.ts.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand, startCleaning } from "../src/actions.ts";
import { clientFromEnv, HomeClient, MIOT, type RobotCall, type RobotReply, sessionHealth, wayOf } from "../src/session.ts";
import { addObservation, getSetting, putSetting } from "../src/store.ts";
import { readState } from "../src/vacuum.ts";
import { callTool, Clock, events, FakeRobot, mcpDeps, resetDb, tickDeps } from "./helpers.ts";
import { runTick } from "../src/watchdog.ts";

const MODEL = "xiaomi.vacuum.d109gl";
const T0 = Date.UTC(2026, 11, 12, 7, 0);
const LOGIN = JSON.stringify({
  version: 1, issuedAt: 5, vaultKey: "k", did: "123456789", model: MODEL,
  session: { userId: "1", cUserId: "c", passToken: "p", deviceId: "d", userAgent: "ua", ssecurity: btoa("0123456789abcdef"), serviceToken: "st", region: "de" },
});

let robot: FakeRobot;
let calls: RobotCall[];
/** Replaces the next answers. */
let answer: ((c: RobotCall) => RobotReply | Response | null) | null;

/** What local/server.ts gives to the Worker. */
const homeEnv = (over: Record<string, unknown> = {}, about: Record<string, unknown> = {}) =>
  ({
    ...env,
    XIAOMI_SESSION: LOGIN,
    RUNS_AT: "home",
    HOME_ROBOT: JSON.stringify({ did: "123456789", model: MODEL, issuedAt: 5, ...about }),
    ROBOT: {
      fetch: async (_: string, init: RequestInit) => {
        const c = JSON.parse(init.body as string) as RobotCall;
        calls.push(c);
        const other = answer?.(c);
        if (other instanceof Response) return other;
        if (other) return Response.json(other);
        const value = c.do === "get" ? await robot.getProps(c.props) : c.do === "set" ? await robot.setProps(c.props) : await robot.action(c.siid, c.aiid, c.input);
        return Response.json({ ok: true, value });
      },
    },
    ...over,
  }) as unknown as Cloudflare.Env;
const client = (e = homeEnv()) => clientFromEnv(e).client as HomeClient;

beforeEach(async () => {
  await resetDb();
  robot = new FakeRobot();
  calls = [];
  answer = null;
});

describe("which way the program goes", () => {
  it("directly only when the program at home was given the robot; the login decides about the map", () => {
    expect(wayOf(homeEnv())).toBe("direct");
    expect(wayOf(homeEnv({ XIAOMI_SESSION: "" }))).toBe("direct_only");
    expect(wayOf(homeEnv({ ROBOT: undefined }))).toBe("cloud");
    expect(clientFromEnv(homeEnv({ ROBOT: undefined, HOME_ROBOT: undefined })).client).not.toBeInstanceOf(HomeClient);
    expect(client()).toBeInstanceOf(HomeClient);
    expect(client()).toMatchObject({ did: "123456789", model: MODEL, direct: true });
  });

  it("the status tool says what the login is for, and that none is needed without the cloud", async () => {
    expect(await sessionHealth(homeEnv())).toMatchObject({ logged_in: true, used_for: expect.stringContaining("only the map") });
    expect(await sessionHealth(homeEnv({ XIAOMI_SESSION: "" }))).toEqual({ needed: false, detail: expect.stringContaining("no map") });
    expect((await callTool("vacuum_status", {}, mcpDeps(client(), new Clock(T0)), homeEnv())).data.robot.status).toBe("charged, on the dock");
  });
});

describe("commands and states", () => {
  it("go to the robot and never to the cloud, also with an expired login", async () => {
    const out = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no internet in this test"));
    await putSetting(env.DB, "renew", { lastAttemptMs: 1, lastOkMs: null, lastError: "x", reloginRequired: true }, 1);
    const deps = mcpDeps(client(), new Clock(T0));
    const r = await startCleaning(env.DB, deps, { mode: "dry" });
    expect(r.result).toBe("started");
    expect(await runCommand(env.DB, deps, "stop")).toEqual({ ok: true, obeyed: true, status: 2, detail: 'The command "stop the clean" was accepted, and the robot is not moving (now: charging).' });
    expect((await runTick(env.DB, tickDeps(client(), new Clock(T0)))).ok).toBe(true);
    expect(out).not.toHaveBeenCalled();
    out.mockRestore();
  });

  it("rooms go in the form that the robot itself takes; the other one is the second try", async () => {
    const deps = mcpDeps(client(), new Clock(T0));
    await startCleaning(env.DB, deps, { mode: "dry", roomIds: { ids: [5], mapUid: "77" } });
    const sent = () => calls.flatMap((c) => (c.do === "action" ? [c.input] : []));
    expect(sent()).toEqual([[{ piid: 15, value: "5" }]]);
    robot.status = 9;
    calls = [];
    robot.ignoreStarts = 2;
    await startCleaning(env.DB, deps, { mode: "dry", roomIds: { ids: [5], mapUid: "77" } });
    expect(sent()).toEqual([[{ piid: 15, value: "5" }], ["5"]]);
  });

  it("a start that the robot got but did not confirm stays under watch, so nothing else starts over it", async () => {
    answer = (c) => (c.do === "action" ? { ok: true, value: { code: MIOT.unconfirmed } } : null);
    const deps = mcpDeps(client(), new Clock(T0));
    const r = await startCleaning(env.DB, deps, { mode: "dry" });
    expect(r).toMatchObject({ result: "accepted", detail: expect.stringContaining("did not confirm it") });
    expect(r.steps.join(" ")).toContain("may have done it all the same");
    expect(await getSetting(env.DB, "pending_start")).not.toBeNull();
    expect(await runCommand(env.DB, deps, "locate")).toEqual({ ok: false, unconfirmed: true, detail: expect.stringContaining("did not confirm it in time: look whether it obeys") });
  });

  it("a start that a stop overtook ends as cancelled, and is not sent in another form", async () => {
    for (const first of [true, false]) {
      await resetDb();
      robot = new FakeRobot();
      robot.ignoreStarts = 5;
      let n = 0;
      answer = (c) => (c.do === "action" && ++n === (first ? 1 : 2) ? { ok: true, value: { code: MIOT.overtaken } } : null);
      const r = await startCleaning(env.DB, mcpDeps(client(), new Clock(T0)), { mode: "dry" });
      expect(r.result).toBe("cancelled");
      expect(n).toBe(first ? 1 : 2);
      expect(await getSetting(env.DB, "pending_start")).toBeNull();
    }
  });

  it("an offline robot and one that does not answer are told apart, each once in the history", async () => {
    robot.offline = true;
    await expect(readState(client())).rejects.toThrow("The robot is offline: it cannot be reached.");
    const tick = () => runTick(env.DB, tickDeps(client(), new Clock(T0)));
    await tick();
    await tick();
    answer = () => ({ ok: false, error: "The robot is in the home network, but it did not answer this time.", key: false });
    await tick();
    await tick();
    answer = () => new Response("Error: x\n at C:/Users/somebody", { status: 500 });
    await tick();
    answer = null;
    robot.offline = false;
    await tick();
    const texts = (await events()).filter((e) => e.kind.startsWith("cloud_")).map((e) => e.message);
    expect(texts).toEqual([
      expect.stringContaining("is offline"),
      expect.stringContaining("did not answer this time"),
      expect.stringContaining("The part of the program that talks to the robot did not answer."),
      "The connection to the robot is back.",
    ]);
    expect(texts.join()).not.toContain("somebody");
  });
});

describe("without the cloud", () => {
  const alone = (about = {}) => homeEnv({ XIAOMI_SESSION: "" }, about);

  it("has no map, says why, and takes the names of the rooms from the robot", async () => {
    robot.rooms = [{ id: 3, name: "Hall" }, { id: 5, name: "" }];
    const c = client(alone());
    await expect(c.call("/x", {})).rejects.toThrow("works without the Xiaomi cloud");
    await expect(c.download("https://x.test")).rejects.toThrow("works without the Xiaomi cloud");
    const { data } = await callTool("list_rooms", {}, mcpDeps(c, new Clock(T0)), alone());
    expect(JSON.stringify(data)).toContain("Hall");
    expect((await startCleaning(env.DB, mcpDeps(c, new Clock(T0)), { mode: "dry", rooms: ["Hall"] })).result).toBe("started");
  });

  it("follows the names in the robot's list, because there is no map to read them from", async () => {
    robot.rooms = [{ id: 3, name: "Hall" }, { id: 5, name: "Kitchen" }];
    const deps = mcpDeps(client(alone()), new Clock(T0));
    await callTool("list_rooms", {}, deps, alone());
    robot.rooms = [{ id: 3, name: "Kitchen" }, { id: 5, name: "Office" }];
    expect((await startCleaning(env.DB, deps, { mode: "dry", rooms: ["Kitchen"] })).result).toBe("started");
    expect(robot.log.at(-1)).toBe('action 2.16 [{"piid":15,"value":"3"}]');
    expect(JSON.stringify((await callTool("list_rooms", {}, deps, alone())).data)).toMatch(/Kitchen.*Office/);
    // A list without names, which robots often give, is no new name; nor is the return of the names.
    const { rooms } = robot;
    for (const list of [rooms.map((r) => ({ ...r, name: "" })), rooms]) {
      robot.rooms = list;
      expect(JSON.stringify((await callTool("list_rooms", {}, deps, alone())).data)).toMatch(/Kitchen.*Office/);
    }
  });

  it("drops the saved login, and what belonged to another robot", async () => {
    await putSetting(env.DB, "session", { seedIssuedAt: 1, did: "123456789", iv: "a", ct: "SECRET" }, 1);
    await putSetting(env.DB, "renew", { lastAttemptMs: 1 }, 1);
    await putSetting(env.DB, "room_aliases", { mapUid: "77", names: { 5: "Kitchen" } }, 1);
    await client(alone()).prepare();
    expect(await getSetting(env.DB, "session")).toEqual({ seedIssuedAt: 5, did: "123456789", iv: "", ct: "" });
    expect(await getSetting(env.DB, "renew")).toBeNull();
    expect(await getSetting(env.DB, "room_aliases")).not.toBeNull();
    const again = vi.spyOn(env.DB, "prepare");
    await client(alone()).prepare();
    expect(again).toHaveBeenCalledTimes(1); // one look, nothing written
    again.mockRestore();
    await addObservation(env.DB, { at_ms: 1, status: 9, faults: [], mode: 1, battery: 1, area: 1, clean_s: 1, dnd: false });
    await client(alone({ did: "999", issuedAt: 6 })).prepare();
    expect(await getSetting(env.DB, "room_aliases")).toBeNull();
    expect((await events()).at(-1)!.kind).toBe("robot_changed");
  });

  it("and a later login with the cloud takes over again", async () => {
    await client(alone()).prepare();
    const later = LOGIN.replace('"issuedAt":5', '"issuedAt":6');
    await client(homeEnv({ XIAOMI_SESSION: later })).prepare();
    expect((await getSetting<{ ct: string }>(env.DB, "session"))!.ct).not.toBe("");
    expect((await events()).filter((e) => e.kind === "robot_changed")).toEqual([]);
  });
});
