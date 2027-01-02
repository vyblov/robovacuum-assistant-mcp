// The options of one clean (carpets, water, passes), the dock's mop commands and the consumables.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { getSetting, putSetting } from "../src/store.ts";
import { type PendingRestore, runTick } from "../src/watchdog.ts";
import { callTool, Clock, events, FakeRobot, mcpDeps, resetDb, tickDeps, ticksUntil } from "./helpers.ts";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 12, 14, 0);

let robot: FakeRobot;
let clock: Clock;

beforeEach(async () => {
  await resetDb();
  robot = new FakeRobot();
  clock = new Clock(NOW);
});

const start = (args: Record<string, unknown>) => callTool("start_cleaning", args, mcpDeps(robot, clock));
const command = (c: string) => callTool("vacuum_command", { command: c }, mcpDeps(robot, clock));
const tick = () => runTick(env.DB, tickDeps(robot, clock));
const actions = () => robot.log.filter((l) => l.startsWith("action"));
const writes = () => robot.log.filter((l) => l.startsWith("set"));
const pendingRestore = () => getSetting(env.DB, "pending_restore");
const kinds = async () => (await events()).map((e) => e.kind);
const carpets = () => [robot.carpetAvoidance, robot.carpetMethod];
/** The clean ends on the dock, and the cron looks at it. */
const finishAndTick = async () => {
  clock.advance(5 * MIN);
  await tick();
  robot.finish();
  clock.advance(40 * MIN);
  await tick();
};

describe("carpets left alone in one clean", () => {
  it("sets both carpet properties before anything else in every mode, and puts them back after the clean", async () => {
    for (const mode of ["dry", "wet", "mop_only", "dry_then_wet"]) {
      await resetDb();
      robot = new FakeRobot();
      const { data } = await start({ mode, carpets: "avoid" });
      expect(data.result, mode).toBe("started");
      expect(robot.log.slice(0, 2)).toEqual(["set 2.21=true", "set 2.73=1"]);
      expect(carpets()).toEqual([true, 1]);
      expect(data.restore_after_clean).toContain('carpet avoidance "off"');
      expect(data.carpets).toContain("has not been tested");
      await finishAndTick();
      expect(carpets(), mode).toEqual([false, 0]);
      expect(robot.mode).toBe(3);
      expect(await pendingRestore()).toBeNull();
    }
  });

  it("works for named rooms, and brings back a value other than the default", async () => {
    robot.carpetMethod = 3;
    const { data } = await start({ mode: "wet", rooms: ["id 5"], carpets: "avoid" });
    expect(data.result).toBe("started");
    expect(actions()).toEqual(['action 2.16 ["5"]']);
    await finishAndTick();
    expect(carpets()).toEqual([false, 3]);
  });

  it("without the option neither reads nor writes the carpet settings", async () => {
    robot.failProps.add("2.21").add("2.73");
    const { data } = await start({ mode: "wet" });
    expect(data.result).toBe("started");
    expect(data.carpets).toBeUndefined();
    expect(robot.log).toEqual(["action 2.1 []"]);
  });

  it("writes nothing when the robot already leaves the carpets alone, and leaves that so", async () => {
    robot.carpetAvoidance = true;
    robot.carpetMethod = 1;
    expect((await start({ mode: "wet", carpets: "avoid" })).data.result).toBe("started");
    expect(writes()).toEqual([]);
    await finishAndTick();
    expect(carpets()).toEqual([true, 1]);
  });

  it("does not start when the current value does not read", async () => {
    for (const p of ["2.21", "2.73"]) {
      robot.failProps = new Set([p]);
      const { data } = await start({ mode: "dry", carpets: "avoid" });
      expect(data.result, p).toBe("failed");
      expect(data.detail).toContain("The clean was not started");
      expect(data.detail).toContain("the robot's current carpet settings could not be read");
      expect(robot.log).toEqual([]);
    }
  });

  it("does not start when the robot refuses either setting, and puts back the one it took", async () => {
    robot.refuseSet.add("2.73");
    const { data } = await start({ mode: "dry", carpets: "avoid" });
    expect(data.result).toBe("failed");
    expect(data.detail).toContain("carpet method");
    expect(data.carpets).toBeUndefined();
    expect(actions()).toEqual([]);
    expect(robot.mode).toBe(3); // the mode was not touched
    expect(await getSetting(env.DB, "pending_start")).toBeNull();
    expect(carpets()).toEqual([true, 0]);
    clock.advance(20 * MIN);
    await tick();
    expect(carpets()).toEqual([false, 0]);
    expect(await pendingRestore()).toBeNull();
  });

  it("does not start when the cloud accepts the setting but the robot does not show it", async () => {
    robot.ignoreSet.add("2.21");
    const { data } = await start({ mode: "dry", carpets: "avoid" });
    expect(data.result).toBe("failed");
    expect(data.detail).toContain("does not show that they changed");
    expect(actions()).toEqual([]);
  });

  it("does not start when the write itself fails, and keeps what to put back", async () => {
    robot.throwOnce.add("setProps");
    const res = await start({ mode: "dry", carpets: "avoid" });
    expect(res.isError).toBe(true);
    expect(actions()).toEqual([]);
    expect(await pendingRestore()).toMatchObject({ more: { carpetAvoidance: { was: false, set: true } } });
  });

  it("a start the Worker re-sends still leaves the carpets alone, and the old values come back after it", async () => {
    robot.ignoreStarts = 2; // both commands of the first try
    const { data } = await start({ mode: "dry", carpets: "avoid" });
    expect(data.result).toBe("accepted");
    expect(await getSetting(env.DB, "pending_start")).toMatchObject({ req: { mode: 1, carpets: "avoid" } });
    robot.carpetAvoidance = false; // lost meanwhile: the re-send must set it again
    robot.log = [];
    clock.advance(5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect(robot.log[0]).toBe("set 2.21=true");
    expect(robot.status).toBe(4);
    expect(carpets()).toEqual([true, 1]);
    await finishAndTick();
    expect(carpets()).toEqual([false, 0]);
    expect(robot.mode).toBe(3);
  });

  it("does not re-send the start when the robot refuses the carpet setting by then", async () => {
    robot.ignoreStarts = 2;
    await start({ mode: "dry", carpets: "avoid" });
    robot.carpetAvoidance = false;
    robot.refuseSet.add("2.21");
    robot.log = [];
    clock.advance(5 * MIN);
    await tick();
    expect(actions()).toEqual([]);
    expect(await getSetting(env.DB, "pending_start")).toBeNull();
    expect((await events()).find((e) => e.kind === "start_failed")!.message).toContain("because of the carpet settings");
  });

  it("does not carry over into the next clean that starts before the values are back", async () => {
    await start({ mode: "dry", carpets: "avoid", passes: 2 });
    robot.finish();
    clock.advance(2 * MIN);
    robot.log = [];
    const { data } = await start({ mode: "dry" });
    expect(data.result).toBe("started");
    expect(writes()).toEqual(["set 2.21=false", "set 2.73=0", "set 2.8=1"]);
    expect(carpets()).toEqual([false, 0]);
    await finishAndTick();
    expect(robot.mode).toBe(3); // the mode from before the first clean
    expect(await pendingRestore()).toBeNull();
  });

  it("says so when the value of an earlier clean cannot be put back before the next one", async () => {
    await start({ mode: "dry", carpets: "avoid" });
    robot.finish();
    robot.refuseSet.add("2.21");
    clock.advance(2 * MIN);
    const { data } = await start({ mode: "dry" });
    expect(data.result).toBe("started");
    expect(data.not_applied[0]).toContain("after the previous clean");
    robot.refuseSet.clear();
    await finishAndTick();
    expect(carpets()).toEqual([false, 0]);
  });

  it("the automatic dry clean does not touch the carpet settings", async () => {
    const at = Date.UTC(2026, 11, 14, 8, 0); // Monday 10:00 in Kyiv
    clock.t = at - 5 * MIN;
    await callTool("set_auto_dry", { times: ["10:00"], days: ["daily"] }, mcpDeps(robot, new Clock(at - 86_400_000)));
    robot.faults = [210030];
    await ticksUntil(robot, clock, at + 10 * MIN);
    expect(robot.log).toEqual(["set 2.4=1", "action 2.1 []"]);
  });
});

describe("water level and passes of one clean", () => {
  it("sets them with the mode and puts them back after the clean", async () => {
    const { data } = await start({ mode: "wet", water: "high", passes: 3 });
    expect(data.result).toBe("started");
    expect(robot.log).toEqual(["set 2.10=3", "set 2.8=3", "action 2.1 []"]);
    expect(data.restore_after_clean).toBe('water level "medium" and number of passes "1"');
    expect((await callTool("vacuum_status", {}, mcpDeps(robot, clock))).data.waiting.restore_after_clean).toContain("water level");
    await finishAndTick();
    expect([robot.water, robot.passes]).toEqual([2, 1]);
    expect((await events()).find((e) => e.kind === "mode_restored")!.message).toContain('water level "medium"');
  });

  it("explains instead of starting when a water level comes with a dry clean", async () => {
    for (const args of [{ mode: "dry", water: "high" }, { water: "low" }]) {
      const res = await start(args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("a dry clean uses no water");
    }
    expect(robot.log).toEqual([]);
  });

  it("starts without a refused or unreadable one, like suction, and says so", async () => {
    robot.refuseSet.add("2.10");
    robot.failProps.add("2.8");
    const { data } = await start({ mode: "wet", water: "low", passes: 2 });
    expect(data.result).toBe("started");
    expect(writes()).toEqual(["set 2.10=1"]);
    expect(data.not_applied).toHaveLength(2);
    expect(data.not_applied.join()).toContain("number of passes");
    expect(data.not_applied.join()).toContain("water level");
  });

  it("a delayed start keeps them, and the restore waits for it", async () => {
    robot.ignoreStarts = 2;
    await start({ mode: "wet", water: "high", passes: 2 });
    expect(await getSetting(env.DB, "pending_start")).toMatchObject({ req: { mode: 3, water: 3, passes: 2 } });
    clock.advance(16 * MIN); // past the restore wait
    await tick();
    expect(robot.status).toBe(16);
    expect([robot.water, robot.passes]).toEqual([3, 2]);
    await finishAndTick();
    expect([robot.water, robot.passes]).toEqual([2, 1]);
  });
});

describe("putting the settings back", () => {
  const row = (more?: PendingRestore["more"]): PendingRestore => ({
    mode: 3, setMode: 1, suction: 2, setSuction: 4, ...(more ? { more } : {}), sinceMs: clock.t - 20 * MIN, failures: 0,
  });

  it("reads the rows an older version saved", async () => {
    // Exactly as the version before these options wrote them: no `more`, `failures` or new request fields.
    await putSetting(env.DB, "pending_restore", { mode: 3, setMode: 1, suction: null, setSuction: null, sinceMs: clock.t - 20 * MIN, failures: 0 }, clock.t);
    await putSetting(env.DB, "pending_start", { req: { mode: 1, rooms: [5] }, requestedMs: clock.t - 3 * MIN, attempts: 0, label: "dry", mark: null }, clock.t);
    robot.mode = 1;
    expect((await callTool("vacuum_status", {}, mcpDeps(robot, clock))).data.waiting.restore_after_clean).toBe('mode "vacuum and mop"');
    expect((await tick()).acted).toBe(true);
    expect(robot.log).toEqual(['action 2.16 ["5"]']);
    await finishAndTick();
    expect(robot.mode).toBe(3);
    expect(await pendingRestore()).toBeNull();
  });

  for (const how of ["no answer", "refused"] as const) {
    it(`a second start whose write fails (${how}): the first value still comes back`, async () => {
      await start({ mode: "dry" });
      robot.finish();
      clock.advance(1 * MIN);
      if (how === "refused") robot.refuseSet.add("2.4");
      else robot.throwOnce.add("setProps");
      await start({ mode: "mop_only" }); // a third value: the robot stays on "dry"
      robot.refuseSet.clear();
      expect(robot.mode).toBe(1);
      expect(await pendingRestore()).toMatchObject({ mode: 3, setMode: 2, earlier: { mode: 1 } });
      robot.status = 9;
      clock.advance(20 * MIN);
      await tick();
      expect(robot.mode).toBe(3);
      expect(await pendingRestore()).toBeNull();
    });
  }

  it("the same, and the owner tries again: the first value comes back after that clean", async () => {
    await start({ mode: "dry" });
    robot.finish();
    clock.advance(1 * MIN);
    robot.throwOnce.add("setProps");
    await start({ mode: "mop_only" });
    clock.advance(1 * MIN);
    expect((await start({ mode: "mop_only" })).data.result).toBe("started");
    expect(robot.mode).toBe(2);
    await finishAndTick();
    expect(robot.mode).toBe(3);
  });

  it("the same, and a plain clean follows at once: it runs with the first value", async () => {
    await start({ mode: "wet", water: "high" }); // the owner has "medium"
    robot.finish();
    clock.advance(MIN);
    robot.refuseSet.add("2.10");
    await start({ mode: "wet", water: "low" });
    robot.refuseSet.clear();
    robot.finish();
    clock.advance(MIN);
    expect(robot.water).toBe(3);
    const { data } = await start({ mode: "wet" });
    expect(data.steps).toContain('put back after the previous clean: water level "medium"');
    expect(robot.water).toBe(2);
    await finishAndTick();
    expect(robot.water).toBe(2);
    expect(await pendingRestore()).toBeNull();
  });

  it("a value that the owner chose between two starts is still the one to come back", async () => {
    await start({ mode: "dry" });
    robot.finish();
    robot.mode = 4; // in Mi Home
    clock.advance(1 * MIN);
    await start({ mode: "mop_only" });
    expect((await pendingRestore())!.earlier).toBeUndefined();
    await finishAndTick();
    expect(robot.mode).toBe(4);
  });

  it("an unreadable or refused carpet setting does not hold the mode back, and is tried again", async () => {
    await putSetting(env.DB, "pending_restore", row({ carpetAvoidance: { was: false, set: true }, carpetMethod: { was: 0, set: 1 } }), clock.t);
    Object.assign(robot, { mode: 1, suction: 4, carpetAvoidance: true, carpetMethod: 1 });
    robot.failProps.add("2.21");
    robot.refuseSet.add("2.73");
    await tick();
    expect([robot.mode, robot.suction]).toEqual([3, 2]);
    expect(await pendingRestore()).toMatchObject({ mode: null, suction: null, more: { carpetAvoidance: { was: false, set: true }, carpetMethod: { was: 0, set: 1 } }, failures: 1 });
    robot.failProps.clear();
    robot.refuseSet.clear();
    clock.advance(5 * MIN);
    await tick();
    expect(carpets()).toEqual([false, 0]);
    expect(await pendingRestore()).toBeNull();
  });

  it("gives up on a setting the free robot keeps refusing, and names it", async () => {
    await putSetting(env.DB, "pending_restore", row({ carpetMethod: { was: 0, set: 1 } }), clock.t);
    Object.assign(robot, { mode: 1, suction: 4, carpetMethod: 1 });
    robot.refuseSet.add("2.73");
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    expect(await pendingRestore()).toBeNull();
    const failed = (await events()).filter((e) => e.kind === "mode_restore_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.message).toContain('carpet method "adapt"');
    expect(failed[0]!.message).not.toContain("mode");
  });

  const DAY = 24 * 60 * MIN;
  /** A dry clean ended, then nobody saw the robot for four days. */
  const fourDaysOff = async (over: Partial<PendingRestore> = {}) => {
    await putSetting(env.DB, "pending_restore", { ...row(), ...over }, clock.t);
    Object.assign(robot, { mode: 1, suction: 4 });
    clock.advance(4 * DAY);
  };
  const failed = async () => (await events()).filter((e) => e.kind === "mode_restore_failed").map((e) => e.message);

  it("after days without contact puts them back at the first check", async () => {
    await fourDaysOff();
    await tick();
    expect([robot.mode, robot.suction]).toEqual([3, 2]);
    expect(await pendingRestore()).toBeNull();
    expect(await failed()).toEqual([]);
  });

  it("after days without contact keeps them while the robot cannot be read", async () => {
    await fourDaysOff();
    robot.offline = true;
    await ticksUntil(robot, clock, clock.t + 10 * MIN);
    robot.offline = false;
    robot.failProps.add("2.2");
    await ticksUntil(robot, clock, clock.t + 10 * MIN);
    robot.failProps.clear();
    expect(await pendingRestore()).not.toBeNull();
    expect(await failed()).toEqual([]);
    await tick();
    expect(robot.mode).toBe(3);
  });

  it("after days without contact gives up only when the robot refuses again and again", async () => {
    await fourDaysOff({ failures: 4, failingSinceMs: clock.t, failedMs: clock.t }); // the tries from before do not count
    robot.setCode = -4001;
    await ticksUntil(robot, clock, clock.t + 15 * MIN);
    expect(await pendingRestore()).toMatchObject({ failures: 4 });
    expect(await failed()).toEqual([]);
    await tick();
    expect(await pendingRestore()).toBeNull();
    expect(await failed()).toEqual([expect.stringMatching(/^The program could not put back mode/)]);
  });

  it("after days without contact does not give up because the cloud fails once", async () => {
    await fourDaysOff();
    robot.throwOnce.add("setProps");
    await tick();
    expect(await pendingRestore()).toMatchObject({ mode: 3, failures: 0 });
    clock.advance(5 * MIN);
    await tick();
    expect(robot.mode).toBe(3);
  });

  it("gives up after days of tries that the robot, in error, did not take", async () => {
    await fourDaysOff();
    robot.faults = [210030];
    robot.setCode = -4001;
    for (let i = 0; i < 6; i++, clock.advance(DAY / 2)) await tick();
    expect(await pendingRestore()).not.toBeNull();
    for (let i = 0; i < 2; i++, clock.advance(DAY / 2)) await tick();
    expect(await pendingRestore()).toBeNull();
    expect(await failed()).toEqual([expect.stringContaining("it tried for several days without success")]);
  });

  it("leaves alone only what the owner changed meanwhile", async () => {
    await start({ mode: "dry", carpets: "avoid" });
    robot.finish();
    robot.carpetMethod = 2; // picked in Mi Home
    clock.advance(20 * MIN);
    await tick();
    expect(carpets()).toEqual([false, 2]);
    expect(robot.mode).toBe(3);
    expect(await kinds()).toEqual(expect.arrayContaining(["mode_restore_skipped", "mode_restored"]));
  });

  it("comes back to the value the owner chose between two cleans", async () => {
    await start({ mode: "wet", passes: 3 });
    robot.finish();
    robot.passes = 2; // the owner's own choice, before the first restore
    clock.advance(2 * MIN);
    await start({ mode: "wet", passes: 3 });
    await finishAndTick();
    expect(robot.passes).toBe(2);
  });
});

describe("the next clean before the settings are back", () => {
  it("leaves alone what the owner has changed since", async () => {
    await start({ mode: "wet", water: "high" });
    robot.finish();
    robot.water = 1; // picked in Mi Home; it was 2
    clock.advance(2 * MIN);
    await start({ mode: "wet" });
    expect(robot.water).toBe(1);
    await finishAndTick();
    expect(robot.water).toBe(1);
  });
});

describe("mop commands of the dock", () => {
  const ID = { wash_mop: "2.19", dry_mop: "2.20", stop_wash: "2.31", stop_dry: "2.32" } as const;
  /** Statuses in which each command is sent; in every other one nothing is. */
  const SENT = { wash_mop: [1, 2, 9], dry_mop: [1, 2, 9], stop_wash: [7, 12, 14], stop_dry: [14] } as const;

  it("are sent only when the robot's state makes sense", async () => {
    for (const c of Object.keys(ID) as (keyof typeof ID)[]) {
      for (let status = 1; status <= 21; status++) {
        await resetDb();
        robot = new FakeRobot();
        await tick(); // the history shows it on the dock
        clock.advance(5 * MIN);
        robot.status = status;
        const { data } = await command(c);
        const sent = (SENT[c] as readonly number[]).includes(status);
        expect(data.ok, `${c} at ${status}`).toBe(sent);
        expect(actions(), `${c} at ${status}`).toEqual(sent ? [`action ${ID[c]} []`] : []);
        if (!sent) expect(data.detail).toContain("The command was not sent");
      }
    }
  });

  it("wash and dry work in the no-water error only when the history shows the dock, and mention the water", async () => {
    robot.status = 15;
    robot.faults = [210030];
    expect((await command("wash_mop")).data.detail).toContain("it is not clear whether it is on the dock");
    expect(actions()).toEqual([]);
    robot.status = 9;
    await tick();
    clock.advance(5 * MIN);
    robot.status = 15;
    const { data } = await command("wash_mop");
    expect(data.ok).toBe(true);
    expect(data.detail).toContain("If the water has not been refilled");
    robot.status = 15;
    robot.faults = [210060];
    robot.log = [];
    expect((await command("wash_mop")).data.detail).toContain("the dirty water tank is full");
    expect(actions()).toEqual([]);
  });

  it("are not sent to a robot that was stopped in the middle of a room: it is idle there too", async () => {
    await tick(); // on the dock
    await start({ mode: "dry" });
    clock.advance(5 * MIN);
    await tick(); // cleaning
    await command("stop");
    robot.status = 1;
    robot.log = [];
    for (const c of ["wash_mop", "dry_mop", "empty_dust"]) {
      const { data } = await command(c);
      expect(data.ok, c).toBe(false);
      expect(data.detail).toBe("The robot is idle, and it is not clear whether it is on the dock: the saved states do not show it. The command was not sent.");
    }
    expect(actions()).toEqual([]);
  });

  it("send nothing when the status does not read, and report a refusal", async () => {
    robot.failProps.add("2.2");
    expect((await command("dry_mop")).data.ok).toBe(false);
    expect(actions()).toEqual([]);
    robot.failProps.clear();
    robot.refuseActions.add("2.20");
    expect((await command("dry_mop")).data.detail).toContain("did not go through");
  });

  it("do not wash or dry over a start that is not confirmed yet; stopping the wash cancels that start", async () => {
    robot.startSteps = [{ status: 7 }];
    await start({ mode: "wet" }); // still in the pre-wash
    expect(await getSetting(env.DB, "pending_start")).not.toBeNull();
    robot.log = [];
    expect((await command("wash_mop")).data.detail).toContain("has not confirmed it yet");
    expect(actions()).toEqual([]);
    expect((await command("stop_wash")).data.ok).toBe(true);
    expect(await getSetting(env.DB, "pending_start")).toBeNull();
  });
});

describe("consumables", () => {
  const read = async () => (await callTool("vacuum_consumables", {}, mcpDeps(robot, clock))).data.consumables as Record<string, unknown>[];

  it("lists percent and hours of every part, only reading", async () => {
    expect(await read()).toEqual([
      { part: "mop", name: "mop", percent_left: 80, hours_left: 120 },
      { part: "main_brush", name: "main brush", percent_left: 70, hours_left: 210 },
      { part: "side_brush", name: "side brush", percent_left: 60, hours_left: 120 },
      { part: "filter", name: "filter", percent_left: 50, hours_left: 75 },
      { part: "dust_bag", name: "dust bag", percent_left: 30, hours_left: 40 },
    ]);
    expect(robot.log).toEqual([]);
  });

  it("shows what the robot does not report as unknown, never as zero", async () => {
    robot.consumables = { 9: [0, 0], 12: [255, 65535], 14: [50] };
    const list = await read();
    expect(list[0]).toMatchObject({ percent_left: 0, hours_left: 0 });
    expect(list[1]).toMatchObject({ percent_left: "unknown", hours_left: "unknown" });
    expect(list[3]).toMatchObject({ percent_left: 50, hours_left: "unknown" });
    expect(list[4]).toMatchObject({ percent_left: "unknown", hours_left: "unknown" });
    robot.offline = true;
    expect((await callTool("vacuum_consumables", {}, mcpDeps(robot, clock))).text).toContain("is offline");
  });

  it("resets only the named counter, and keeps the old value in the history", async () => {
    const service = { mop: 9, main_brush: 12, side_brush: 13, filter: 14, dust_bag: 19 };
    for (const [part, siid] of Object.entries(service)) {
      robot.log = [];
      const { data } = await callTool("reset_consumable", { part }, mcpDeps(robot, clock));
      expect(data.ok).toBe(true);
      expect(robot.log).toEqual([`action ${siid}.1 []`]);
    }
    expect((await events())[3]!.message).toContain('The reset of the counter "filter" was accepted (it was 50%)');
  });

  it("after an unclear answer reads the counter again and tells what it shows", async () => {
    const reset = async (part: string) => (await callTool("reset_consumable", { part }, mcpDeps(robot, clock))).data;
    // Seen live: the cloud answered -704083036 (or not at all), and the counter was reset.
    robot.consumables[12] = [0, 0];
    for (const answer of [-704083036, "throw"] as const) {
      await resetDb();
      robot.consumables[12]![0] = 0;
      robot.log = [];
      robot.unclearActions.set("12.1", answer);
      const data = await reset("main_brush");
      expect(data).toMatchObject({ ok: true, result: "reset" });
      expect(data.detail).toContain("was reset: now 100% (it was 0%)");
      expect(robot.log).toEqual(["action 12.1 []"]); // sent once
      expect((await events()).map((e) => e.kind)).toEqual(["consumable_reset"]);
    }
  });

  it("does not trust an old value when the later reads fail", async () => {
    robot.refuseActions.add("14.1");
    const deps = mcpDeps(robot, clock);
    const sleep = async (ms: number) => {
      await deps.sleep(ms);
      robot.offline = true;
    };
    expect((await callTool("reset_consumable", { part: "filter" }, { ...deps, sleep })).data.result).toBe("unclear");
  });

  it("waits for a counter that changes a little later", async () => {
    robot.refuseActions.add("14.1");
    const start = clock.t;
    const deps = mcpDeps(robot, clock);
    const sleep = async (ms: number) => {
      await deps.sleep(ms);
      if (clock.t - start >= 10_000) robot.consumables[14] = [100, 150];
    };
    expect((await callTool("reset_consumable", { part: "filter" }, { ...deps, sleep })).data.result).toBe("reset");
  });

  it("says 'unclear' when the counter cannot tell, and keeps that in the history", async () => {
    const reset = async () => (await callTool("reset_consumable", { part: "filter" }, mcpDeps(robot, clock))).data;
    robot.unclearActions.set("14.1", -704083036);
    // It was full before, so 100% proves nothing; the same when the old value or the new one did not read.
    for (const left of [[100, 150], [undefined, undefined]] as [number?, number?][]) {
      await resetDb();
      robot.consumables[14] = left;
      const data = await reset();
      expect(data).toMatchObject({ ok: false, result: "unclear" });
      expect(data.detail).toContain("It is not clear");
      expect(data.detail).not.toContain("was not reset");
      expect((await events()).map((e) => e.kind)).toEqual(["consumable_unclear"]);
    }
    robot.consumables[14] = [50, 75];
    const deps = mcpDeps(robot, clock);
    const action = robot.action.bind(robot);
    robot.action = async (...a) => {
      const r = await action(...a);
      robot.offline = true;
      return r;
    };
    expect((await callTool("reset_consumable", { part: "filter" }, deps)).data.detail).toContain("the new value could not be read");
  });

  it("reports a refused reset and sends none to a robot that is offline", async () => {
    robot.refuseActions.add("14.1");
    const { data } = await callTool("reset_consumable", { part: "filter" }, mcpDeps(robot, clock));
    expect(data).toMatchObject({ ok: false, result: "not_reset" });
    expect(data.detail).toContain("was not reset: it is still 50%");
    expect(await events()).toEqual([]);
    robot.offline = true;
    robot.log = [];
    expect((await callTool("reset_consumable", { part: "filter" }, mcpDeps(robot, clock))).isError).toBe(true);
    expect(robot.log).toEqual([]);
  });
});
