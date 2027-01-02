import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, dueSlots, markAddedSlots, nextCheck } from "../src/schedule.ts";
import { getSetting, putSetting } from "../src/store.ts";
import { homeZone, localToUtc } from "../src/time.ts";
import { parseFaultIds } from "../src/vacuum.ts";
import { lastPlaceIsDock, runTick } from "../src/watchdog.ts";
import { Clock, callTool, dbWith, events, FakeRobot, hookedDb, mcpDeps, resetDb, saveConfig, TZ, tickDeps, ticksUntil } from "./helpers.ts";

// Saturday 12 December 2026, Kyiv is UTC+2. The owner's wet clean is scheduled at 10:00 local.
const AT_10 = Date.UTC(2026, 11, 12, 8, 0);
const MIN = 60_000;

async function schedule(over: Partial<typeof DEFAULT_CONFIG> = {}) {
  await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"], ...over }, 0);
}

async function slot(key = "2026-12-12T10:00") {
  return env.DB.prepare("SELECT outcome, detail FROM slots WHERE key = ?").bind(key).first<{ outcome: string; detail: string }>();
}

const kinds = async () => (await events()).map((e) => e.kind);

describe("a status that does not read", () => {
  let robot: FakeRobot;
  let clock: Clock;
  const actions = () => robot.log.filter((l) => l.startsWith("action "));

  beforeEach(async () => {
    await resetDb();
    robot = new FakeRobot();
    clock = new Clock(AT_10 - 30 * MIN);
  });

  it("read again only inside the re-send does not drop the start", async () => {
    robot.ignoreStarts = 4;
    expect((await callTool("start_cleaning", {}, mcpDeps(robot, clock))).data.result).toBe("accepted");
    clock.advance(5 * MIN);
    const getProps = robot.getProps.bind(robot);
    let reads = 0;
    // The tick reads the status; the first read of the re-send does not.
    robot.getProps = async (props) => {
      if (props.some((p) => p.siid === 2 && p.piid === 2) && ++reads === 2) return props.map((p) => ({ ...p, code: -704040003 }));
      return getProps(props);
    };
    const before = actions().length;
    await runTick(env.DB, tickDeps(robot, clock));
    expect(actions()).toHaveLength(before);
    expect(await kinds()).not.toContain("start_failed");
    robot.ignoreStarts = 0;
    clock.advance(5 * MIN);
    await runTick(env.DB, tickDeps(robot, clock));
    expect(actions().length).toBeGreaterThan(before);
  });

  it("with a no-water fault: a gap without the last job's area before or after it holds the dry clean back", async () => {
    for (const blindNow of [false, true]) {
      await resetDb();
      robot = new FakeRobot();
      await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"], windowMinutes: 45 }, AT_10 - 24 * 60 * MIN);
      const unread = ["2.2", "2.6", "2.7"];
      for (let n = -6; n <= 10; n++) {
        clock.t = AT_10 + n * 5 * MIN;
        robot.failProps = new Set(n >= -1 && n < 5 ? unread : blindNow && n >= 5 ? ["2.6", "2.7"] : []);
        if (n === 5) {
          robot.finish(); // the scheduled clean ran unseen and ended without water
          robot.faults = [210030];
        }
        await runTick(env.DB, tickDeps(robot, clock));
      }
      expect(actions(), String(blindNow)).toEqual([]);
    }
  });
});

describe("schedule slots", () => {
  it("opens the check window after the wait and closes it after the window", () => {
    const cfg = { ...DEFAULT_CONFIG, times: ["10:00"] };
    expect(dueSlots(cfg, AT_10 + 9 * MIN, TZ)).toEqual([]);
    expect(dueSlots(cfg, AT_10 + 10 * MIN, TZ).map((s) => s.key)).toEqual(["2026-12-12T10:00"]);
    expect(dueSlots(cfg, AT_10 + 181 * MIN, TZ)).toEqual([]);
  });

  it("respects weekdays and windows that cross midnight", () => {
    const sat = { ...DEFAULT_CONFIG, times: ["23:30"], days: [6] };
    const sunday0010 = Date.UTC(2026, 11, 12, 22, 10); // Sun 00:10 local
    expect(dueSlots(sat, sunday0010, TZ).map((s) => s.key)).toEqual(["2026-12-12T23:30"]);
    expect(dueSlots({ ...sat, days: [7] }, sunday0010, TZ)).toEqual([]);
  });

  it("uses summer time in summer and steps calendar days across the DST change", () => {
    expect(localToUtc("2026-07-01", "10:00", TZ)).toBe(Date.UTC(2026, 6, 1, 7, 0));
    expect(nextCheck({ ...DEFAULT_CONFIG, times: ["10:00"] }, AT_10 - 60 * MIN, TZ)).toBe(AT_10 + 10 * MIN);
    // Sunday 29 March 2026 has 23 hours in Kyiv. Mon 00:30 local still sees Sunday's 22:00 slot.
    const mon0030 = Date.UTC(2026, 2, 29, 21, 30);
    expect(dueSlots({ ...DEFAULT_CONFIG, times: ["22:00"] }, mon0030, TZ).map((s) => s.key)).toEqual(["2026-03-29T22:00"]);
    // Sat 28 March 23:30 local: the next 10:00 check is on Sunday, not a week later.
    expect(nextCheck({ ...DEFAULT_CONFIG, times: ["10:00"] }, Date.UTC(2026, 2, 28, 21, 30), TZ)).toBe(Date.UTC(2026, 2, 29, 7, 10));
  });

  it("resolves the repeated autumn hour to its first occurrence and the skipped spring hour to one hour later", () => {
    // Sunday 25 October 2026: Kyiv goes from 04:00 EEST back to 03:00 EET, so 03:00-03:59 happens twice.
    expect(localToUtc("2026-10-25", "03:30", TZ)).toBe(Date.UTC(2026, 9, 25, 0, 30));
    expect(localToUtc("2026-10-25", "03:00", TZ)).toBe(Date.UTC(2026, 9, 25, 0, 0));
    expect(localToUtc("2026-10-25", "02:30", TZ)).toBe(Date.UTC(2026, 9, 24, 23, 30));
    expect(localToUtc("2026-10-25", "04:30", TZ)).toBe(Date.UTC(2026, 9, 25, 2, 30));
    // Sunday 29 March 2026: 03:00-03:59 does not exist; 03:30 means 04:30 EEST.
    expect(localToUtc("2026-03-29", "03:30", TZ)).toBe(Date.UTC(2026, 2, 29, 1, 30));
    expect(localToUtc("2026-03-29", "02:30", TZ)).toBe(Date.UTC(2026, 2, 29, 0, 30));
    expect(localToUtc("2026-03-29", "04:30", TZ)).toBe(Date.UTC(2026, 2, 29, 1, 30));
  });

  it("ignores a slot from before its time was added, but keeps one that stays when other times change", () => {
    const late = { ...DEFAULT_CONFIG, times: ["10:00"] };
    late.addedMs = markAddedSlots(DEFAULT_CONFIG, late, AT_10 + 5 * MIN);
    expect(dueSlots(late, AT_10 + 10 * MIN, TZ)).toEqual([]);

    const first = { ...DEFAULT_CONFIG, times: ["10:00"] };
    first.addedMs = markAddedSlots(DEFAULT_CONFIG, first, AT_10 - 60 * MIN);
    const second = { ...first, times: ["10:00", "18:00"] };
    second.addedMs = markAddedSlots(first, second, AT_10 + 5 * MIN); // 18:00 added at 10:05
    expect(dueSlots(second, AT_10 + 10 * MIN, TZ).map((s) => s.time)).toEqual(["10:00"]);
    // A new day for the same time is new too.
    const weekend = { ...first, days: [6, 7] };
    weekend.addedMs = markAddedSlots({ ...first, days: [1, 2, 3, 4, 5] }, weekend, AT_10 + 5 * MIN);
    expect(dueSlots(weekend, AT_10 + 10 * MIN, TZ)).toEqual([]); // 12 Dec 2026 is a Saturday
  });

  it("reads fault lists in every form seen", () => {
    expect(parseFaultIds('{"ts":1,"fault":[210030]}')).toEqual([210030]);
    expect(parseFaultIds('{"ts":1,"fault":[0]}')).toEqual([]);
    expect(parseFaultIds(210030)).toEqual([210030]);
    expect(parseFaultIds("0")).toEqual([]);
    expect(parseFaultIds("210030,210050")).toEqual([210030, 210050]);
    expect(parseFaultIds("garbage")).toBeNull();
  });
});

describe("the time of the next check", () => {
  it("skips a time that was added after it had passed, as the check itself does", () => {
    const late = { ...DEFAULT_CONFIG, times: ["10:00"] };
    late.addedMs = markAddedSlots(DEFAULT_CONFIG, late, AT_10 + 4 * MIN);
    expect(nextCheck(late, AT_10 + 4 * MIN, TZ)).toBe(AT_10 + 24 * 60 * MIN + 10 * MIN);
    expect(dueSlots(late, AT_10 + 10 * MIN, TZ)).toEqual([]);
    // Added before its time, it counts today.
    late.addedMs = markAddedSlots(DEFAULT_CONFIG, late, AT_10 - MIN);
    expect(nextCheck(late, AT_10 + 4 * MIN, TZ)).toBe(AT_10 + 10 * MIN);
  });

  it("finds the check that comes after midnight", () => {
    const sat = { ...DEFAULT_CONFIG, times: ["23:55"], days: [6] };
    const sunday0001 = Date.UTC(2026, 11, 12, 22, 1); // Sun 00:01 local
    expect(nextCheck(sat, sunday0001, TZ)).toBe(sunday0001 + 4 * MIN);
    expect(nextCheck({ ...sat, days: [7] }, sunday0001, TZ)).toBe(sunday0001 + 24 * 60 * MIN + 4 * MIN);
  });
});

describe("watchdog", () => {
  let robot: FakeRobot;
  let clock: Clock;
  /** Normal cron ticks from 09:55 to 10:05; the clock then stands at 10:10, the check time. */
  const history = () => ticksUntil(robot, clock, AT_10 + 5 * MIN);
  const tick = () => runTick(env.DB, tickDeps(robot, clock));

  beforeEach(async () => {
    await resetDb();
    robot = new FakeRobot();
    clock = new Clock(AT_10 - 5 * MIN);
  });

  it("starts a dry clean of the whole home when the scheduled clean did not start for lack of water", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    const report = await tick();
    expect(report.acted).toBe(true);
    expect(robot.log).toEqual(["set 2.4=1", "action 2.1 []"]);
    expect(robot.status).toBe(4);
    expect((await slot())!.outcome).toBe("dry_started");
    expect(await getSetting(env.DB, "pending_restore")).toMatchObject({ mode: 3, setMode: 1 });
    const ev = await events();
    expect(ev.find((e) => e.kind === "auto_dry")!.message).toContain("(no water: ");
  });

  it("acts only once per scheduled slot", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    await tick();
    robot.finish();
    clock.advance(5 * MIN);
    robot.log = [];
    expect((await tick()).acted).toBe(false);
    expect(robot.log.filter((l) => l.startsWith("action"))).toEqual([]);
  });

  it("does nothing when the scheduled clean was seen running", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.status = 16;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.finish();
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect((await slot())!.outcome).toBe("started");
  });

  it("the history does not call every clean at that time the scheduled one", async () => {
    // The owner's own dry clean runs across 10:00.
    await schedule();
    robot.status = 4;
    await history();
    await tick();
    expect((await events()).at(-1)).toEqual({ kind: "schedule_ok", message: "At about 10:00 or later the robot was cleaning, so no dry clean was started instead of the scheduled clean." });
    expect(await slot()).toEqual({ outcome: "started", detail: "the robot was cleaning; it may have been another clean" });
  });

  it("nor the program's own dry clean that got no answer", async () => {
    await schedule();
    await history();
    for (const a of ["2.1", "2.4"]) robot.unclearActions.set(a, "throw");
    robot.wakeAfterPolls = 9; // sets off after the check has ended
    await tick();
    expect((await slot())!.outcome).toBe("retry");
    robot.status = 4;
    clock.advance(5 * MIN);
    await tick();
    expect((await events()).at(-1)!.message).toBe("At about 10:00 or later the robot was cleaning, so the program will not try again to start a dry clean instead of the scheduled clean.");
  });

  it("watches its own dry clean that the robot did not confirm, and repeats it only when the robot has not moved", async () => {
    for (const later of [true, false]) {
      await resetDb();
      robot = new FakeRobot();
      clock.t = AT_10 - 30 * MIN;
      await schedule();
      await ticksUntil(robot, clock, AT_10 + 5 * MIN);
      for (const a of ["2.1", "2.4"]) robot.unclearActions.set(a, -704083036);
      robot.wakeAfterPolls = 1000; // never
      clock.t = AT_10 + 10 * MIN;
      await tick();
      expect((await slot())!.outcome).toBe("dry_accepted");
      robot.log = [];
      if (later) robot.status = 4;
      clock.advance(5 * MIN);
      robot.wakeAfterPolls = 1;
      await tick();
      expect(robot.log.filter((l) => l.startsWith("action"))).toHaveLength(later ? 0 : 1);
      expect((await events()).at(-1)!.message).toMatch(later ? /^The robot did start after all/ : /^The command was repeated .* and the robot started\.$/);
    }
  });

  it("nor work of the dock a clean", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10);
    robot.status = 7;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    await tick();
    expect((await events()).at(-1)!.message).toBe("At about 10:00 or later the dock was working, as it does when a wet clean begins, so no dry clean was started instead of the scheduled clean.");
  });

  it("notices a short job between two ticks by the changed area and duration", async () => {
    await schedule();
    await history();
    robot.finish(); // ran 10:06-10:09, never seen by a tick
    expect((await tick()).acted).toBe(false);
    expect((await slot())!.outcome).toBe("started");
  });

  it("counts the robot leaving the dock as a start (stopped by hand right after)", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10);
    robot.status = 6;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.status = 2;
    expect((await tick()).acted).toBe(false);
    expect((await slot())!.outcome).toBe("started");
  });

  it("does not count station work as a start when the tank is empty", async () => {
    await schedule();
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10);
    robot.status = 12; // tried a pre-wash, no water
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.status = 15;
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("with trigger 'water' leaves the robot alone when there is no water fault", async () => {
    await schedule({ trigger: "water" });
    await history();
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect((await slot())!.outcome).toBe("not_started");
  });

  it("with trigger 'water' starts a dry clean when the robot reports no water", async () => {
    await schedule({ trigger: "water" });
    robot.faults = [210030];
    await history();
    expect((await tick()).acted).toBe(true);
    expect(robot.log).toEqual(["set 2.4=1", "action 2.1 []"]);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("with trigger 'missed' starts a dry clean even without a fault", async () => {
    await schedule();
    await history();
    expect((await tick()).acted).toBe(true);
    expect(robot.status).toBe(4);
  });

  it("does not guess when there is no history around the scheduled time", async () => {
    await schedule();
    clock.t = AT_10 + 10 * MIN; // first tick ever (fresh deploy or the cloud was unreachable)
    expect((await tick()).acted).toBe(false);
    expect(await slot()).toBeNull(); // undecided: a later tick may still see the job
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(robot.log).toEqual([]);
    expect((await slot())!.outcome).toBe("skipped");
  });

  it("does not guess after a gap of more than one tick either", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.offline = true;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.offline = false;
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(robot.log).toEqual([]);
    expect((await slot())!.outcome).toBe("skipped");
  });

  it("one missed tick still counts as watched", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.offline = true;
    await ticksUntil(robot, clock, AT_10);
    robot.offline = false;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("retries the slot when no start command got through", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    robot.throwOnce.add("action 2.1");
    robot.throwOnce.add("action 2.4");
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("retry");
    clock.advance(5 * MIN);
    await tick();
    expect((await slot())!.outcome).toBe("dry_started");
    expect(robot.status).toBe(4);
  });

  it("tries it three times, and the history gives the reason in words each time", async () => {
    await schedule();
    await history();
    for (const a of ["2.1", "2.4"]) robot.refuseActions.add(a);
    const past = async () => (await callTool("vacuum_history", {}, mcpDeps(robot, clock))).data.scheduled_cleans[0];
    for (const [outcome, status, now] of [["retry", 9, "charged, on the dock"], ["retry", 2, "charging"], ["dry_error", 9, "charged, on the dock"]] as const) {
      robot.status = status;
      await tick();
      expect(await past()).toMatchObject({ outcome, detail: `The robot did not accept the command (now: ${now})` });
      clock.advance(5 * MIN);
    }
    robot.log = [];
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(robot.log.filter((l) => l.startsWith("action"))).toEqual([]);
    expect((await kinds()).filter((k) => k === "auto_dry_failed")).toHaveLength(3);
  });

  it("takes over a slot left at 'starting' by a run that was cut off", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    await env.DB.prepare("INSERT INTO slots (key, at_ms, outcome, detail, decided_ms) VALUES (?, ?, 'starting', NULL, ?)")
      .bind("2026-12-12T10:00", AT_10, AT_10 + 10 * MIN)
      .run();
    expect((await tick()).acted).toBe(false); // the other run may still be working
    clock.advance(5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  for (const [tries, outcome, detail] of [[1, "retry", "the last attempt to start was cut off"], [2, "dry_error", "the attempts to start were cut off"]] as const) {
    it(`counts a run that was cut off as a failed try: after ${tries} others the slot is at '${outcome}'`, async () => {
      await schedule();
      await history();
      await env.DB.prepare("INSERT INTO slots (key, at_ms, outcome, detail, decided_ms, tries) VALUES ('2026-12-12T10:00', ?, 'starting', 'the reason before', ?, ?)").bind(AT_10, clock.t, tries).run();
      robot.battery = 10; // no other try yet
      clock.advance(5 * MIN);
      await tick();
      expect(await slot()).toEqual({ outcome, detail });
      expect(robot.log).toEqual([]);
      expect((await kinds()).filter((k) => k === "auto_dry_failed")).toHaveLength(tries - 1);
    });
  }

  it("does not count a run that was cut off after its start had gone out: that one is followed up", async () => {
    await schedule();
    await history();
    await env.DB.prepare("INSERT INTO slots (key, at_ms, outcome, detail, decided_ms) VALUES ('2026-12-12T10:00', ?, 'starting', NULL, ?)").bind(AT_10, clock.t).run();
    await putSetting(env.DB, "pending_start", { req: { mode: 1 }, label: "dry", requestedMs: clock.t, attempts: 0, mark: null, slotMs: AT_10 }, clock.t);
    robot.status = 14; // the dock is busy, so that start is not sent again yet
    clock.advance(5 * MIN);
    await tick();
    expect(await env.DB.prepare("SELECT outcome, tries FROM slots").first()).toEqual({ outcome: "starting", tries: 0 });
  });

  it("gives up after three runs that were each cut off right after they had taken the slot", async () => {
    await schedule();
    await history();
    const row = () => env.DB.prepare("SELECT outcome, tries, decided_ms FROM slots").first<{ outcome: string; tries: number; decided_ms: number }>();
    for (const tries of [0, 1, 2]) {
      let dead = false;
      const db = hookedDb(async (ask) => {
        if (dead) throw new Error("cut off");
        const answer = await ask();
        const now = await row();
        dead = now?.outcome === "starting" && now.decided_ms === clock.t;
        return answer;
      });
      await expect(runTick(db, tickDeps(robot, clock))).rejects.toThrow("cut off");
      expect(await row()).toMatchObject({ outcome: "starting", tries });
      clock.advance(MIN);
      await tick(); // that run may still be working
      expect(await row()).toMatchObject({ outcome: "starting", tries });
      clock.advance(4 * MIN);
    }
    await tick();
    expect(await slot()).toEqual({ outcome: "dry_error", detail: "the attempts to start were cut off" });
    expect(robot.log).toEqual([]);
  });

  it("starts nothing for a slot that another run takes just before this one would", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    const other = () => env.DB.prepare("INSERT INTO slots (key, at_ms, outcome, detail, decided_ms) VALUES ('2026-12-12T10:00', ?, 'starting', NULL, ?)").bind(AT_10, clock.t).run();
    expect((await runTick(dbWith("INSERT OR IGNORE INTO slots", other), tickDeps(robot, clock))).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect((await slot())!.outcome).toBe("starting");
  });

  it("starts the dry clean when the refused scheduled job sits paused at the dock without water", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.status = 5;
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("uses the no-water codes from the code, not a copy saved by an older version", async () => {
    // Saved before 210030 was known to mean "no water".
    await putSetting(env.DB, "config", { ...DEFAULT_CONFIG, times: ["10:00"], waterCodes: [100025] }, 0);
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.status = 5;
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
    await schedule();
    expect(await getSetting(env.DB, "config")).not.toHaveProperty("waterCodes");
  });

  it("leaves a paused job alone when no fault explains it", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.status = 5;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(await slot()).toBeNull();
    expect(robot.log).toEqual([]);
  });

  it("names the fault of a robot that it left paused", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10);
    robot.status = 5;
    robot.faults = [210060];
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(robot.log).toEqual([]);
    expect((await slot())!.detail).toMatch(/^paused; the robot reports: .+ \(210060\)$/);
    expect((await events()).at(-1)!.message).toMatch(/no dry clean was started: paused; the robot reports: .+ \(210060\)\.$/);
  });

  it("does not take the last stored fault for a new one when the live fault list does not read", async () => {
    robot.lastFault = 210030;
    await tick();
    robot.failProps.add("2.66");
    clock.advance(5 * MIN);
    await tick();
    robot.failProps.clear();
    clock.advance(5 * MIN);
    await tick();
    expect((await events()).filter((e) => e.kind.startsWith("fault"))).toEqual([]);
  });

  it("nor names it as the reason of a missed clean", async () => {
    await schedule();
    robot.lastFault = 210030;
    await history();
    robot.failProps.add("2.66");
    await tick();
    expect((await events()).at(-1)!.message).toContain("did not start (the list of the robot's faults could not be read)");
  });

  it("does not take mop washing for a clean when the robot reported no water meanwhile", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.status = 12;
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.status = 2; // the alert was dismissed: only the latched fault is left
    robot.faults = [];
    robot.lastFault = 210030;
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("does not start after an outage during which the wet clean ran", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    await ticksUntil(robot, clock, AT_10 - 25 * MIN);
    robot.offline = true;
    await ticksUntil(robot, clock, AT_10 + 25 * MIN);
    robot.finish(); // the wet clean ran during the outage and emptied the tank at the end
    robot.status = 15;
    robot.faults = [210030];
    robot.offline = false;
    expect((await tick()).acted).toBe(false);
    // The reference is from before the outage, so the job may have run before the slot: no dry clean, no "started".
    expect(await slot()).toEqual({ outcome: "skipped", detail: "the robot cleaned during a gap in the data" });
    expect(robot.log).toEqual([]);
  });

  it("does not start after an outage when only the latched fault says 'no water' (live list unreadable)", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    await ticksUntil(robot, clock, AT_10 - 25 * MIN);
    robot.offline = true;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.offline = false;
    robot.failProps.add("2.66"); // the live fault list does not read
    robot.lastFault = 210030; // 2.3 keeps the old code after a refill
    expect((await tick()).acted).toBe(false);
    expect(await slot()).toBeNull();
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(robot.log).toEqual([]);
    expect(await slot()).toEqual({ outcome: "skipped", detail: "no data" });
  });

  it("with trigger 'water' waits while the live fault list does not read, then gives up at the end", async () => {
    await schedule({ trigger: "water" });
    robot.failProps.add("2.66");
    robot.lastFault = 210030;
    await history();
    expect((await tick()).acted).toBe(false);
    expect(await slot()).toBeNull();
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(robot.log).toEqual([]);
    expect((await slot())!.outcome).toBe("not_started");
  });

  it("looks again at station work seen while the live fault list did not read", async () => {
    await schedule();
    robot.failProps.add("2.66");
    robot.lastFault = 210030;
    await ticksUntil(robot, clock, AT_10);
    robot.status = 12; // a pre-wash: a start, or a wet clean refused for lack of water?
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.status = 9;
    expect((await tick()).acted).toBe(false);
    expect(await slot()).toBeNull();
    robot.failProps.delete("2.66"); // now it reads: no water
    robot.faults = [210030];
    clock.advance(5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("does not claim the scheduled clean ran when a job ran sometime during a long outage", async () => {
    await schedule();
    clock.t = AT_10 - 120 * MIN;
    await tick();
    robot.offline = true;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.finish(); // a clean at some point during the outage
    robot.faults = [210030];
    robot.offline = false;
    expect((await tick()).acted).toBe(false);
    expect((await slot())!.outcome).toBe("skipped");
    expect(await kinds()).not.toContain("schedule_ok");
    expect(robot.log).toEqual([]);
  });

  it("does not start in quiet hours after a long outage that began in quiet hours", async () => {
    await schedule();
    clock.t = AT_10 - 120 * MIN;
    robot.dnd = true;
    await tick();
    robot.offline = true;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.offline = false;
    robot.faults = [210030];
    expect((await tick()).acted).toBe(false);
    expect(await slot()).toBeNull();
    expect(robot.log).toEqual([]);
  });

  it("does not resume a job that got stuck on the floor before the slot and was left paused", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    robot.status = 4; // the owner's dry clean, the tank has been empty since yesterday
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 - 15 * MIN);
    robot.status = 15; // stuck under the sofa
    robot.faults = [210030, 31];
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.status = 5; // freed and left paused
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
  });

  it("does not start a robot that got stuck on the floor before the slot and is still in error", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    robot.status = 4; // the owner's own clean
    await ticksUntil(robot, clock, AT_10 - 15 * MIN);
    robot.status = 15; // stuck under the sofa since 09:45, the tank is empty too
    robot.faults = [210030, 31];
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect(await slot()).toBeNull();
  });

  it("starts the dry clean from the no-water error on the dock when the tick before the slot did not read the live faults", async () => {
    await schedule();
    clock.t = AT_10 - 20 * MIN;
    robot.status = 15; // on the dock since an earlier refused clean
    robot.faults = [210030];
    robot.lastFault = 210030;
    await ticksUntil(robot, clock, AT_10 - 10 * MIN);
    robot.failProps.add("2.66");
    await ticksUntil(robot, clock, AT_10 - 5 * MIN); // kept as error 15 with no faults
    robot.failProps.delete("2.66");
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("starts the dry clean when a job refused before the slot paused at the dock and the scheduled one ended in the no-water error", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    await ticksUntil(robot, clock, AT_10 - 25 * MIN); // on the dock
    robot.status = 5; // an earlier job refused for no water, paused at the dock
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.status = 15; // the scheduled job refused too
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("does not start a robot paused on the floor before the slot that is now in the no-water error", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    robot.status = 4; // the owner's own dry clean, the tank has been empty since yesterday
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 - 20 * MIN);
    robot.status = 5; // paused mid-floor at 09:42
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.status = 15;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect(await slot()).toBeNull();
  });

  it("does not start a robot whose job left the dock and paused on the floor between two ticks before the slot, now in the no-water error", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    robot.faults = [210030]; // the tank has been empty since yesterday
    await tick(); // 09:30: on the dock
    // 09:31-09:34: the owner's dry clean leaves the dock and is paused on the floor; no tick sees it move,
    // only the last-job area and duration are new.
    robot.status = 5;
    robot.area = 900;
    robot.cleanS = 180;
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.status = 15; // the scheduled wet clean is refused
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect(await slot()).toBeNull();
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(robot.log).toEqual([]);
    expect((await slot())!.outcome).toBe("skipped");
  });

  it("does not start a robot whose job left the dock between two ticks and ran out of water on the floor before the slot", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    await tick(); // 09:30: on the dock
    // 09:31-09:34: the owner's wet clean leaves the dock and its own tank runs dry on the floor; no tick
    // sees it move, only the last-job area and duration are new.
    robot.status = 15;
    robot.faults = [210024];
    robot.area = 900;
    robot.cleanS = 180;
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect(await slot()).toBeNull();
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(robot.log).toEqual([]);
    expect((await slot())!.outcome).toBe("skipped");
  });

  it("does not start a robot seen cleaning before the slot that then ran out of water on the floor", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    robot.status = 16; // 09:30, 09:35: the owner's own wet clean
    await ticksUntil(robot, clock, AT_10 - 25 * MIN);
    robot.status = 15; // the robot's own tank ran dry mid-floor
    robot.faults = [210024];
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect(await slot()).toBeNull();
  });

  it("lastPlaceIsDock: on the dock only while the last status that tells the place was there and no job mark changed after it", async () => {
    expect(await lastPlaceIsDock(env.DB, clock.t + 1)).toBe(false); // no history: unknown
    await tick(); // 09:55: on the dock
    robot.status = 15;
    robot.faults = [210030];
    clock.advance(5 * MIN);
    await tick(); // 10:00: error, same job mark
    expect(await lastPlaceIsDock(env.DB, clock.t + 1)).toBe(true);
    expect(await lastPlaceIsDock(env.DB, clock.t + 1, { area: 45, timeS: 2700 })).toBe(true); // read now: the same mark
    expect(await lastPlaceIsDock(env.DB, clock.t + 1, { area: 9, timeS: 180 })).toBe(false); // read now: a new job
    robot.status = 5;
    robot.area = 900;
    robot.cleanS = 180;
    clock.advance(5 * MIN);
    await tick(); // 10:05: paused, with a new job mark
    expect(await lastPlaceIsDock(env.DB, clock.t)).toBe(true); // just before 10:05
    expect(await lastPlaceIsDock(env.DB, clock.t + 1)).toBe(false);
    robot.status = 9;
    clock.advance(5 * MIN);
    await tick(); // 10:10: back on the dock
    robot.status = 4;
    clock.advance(5 * MIN);
    await tick(); // 10:15: cleaning
    robot.status = 15;
    clock.advance(5 * MIN);
    await tick(); // 10:20: error after a status seen on the floor
    expect(await lastPlaceIsDock(env.DB, AT_10 + 15 * MIN)).toBe(true);
    expect(await lastPlaceIsDock(env.DB, clock.t + 1)).toBe(false);
  });

  it("replays what a real robot showed: the refused wet clean resets the job mark and pauses, the dry clean starts at the first check", async () => {
    // Seen on a real X20 Max: charging on the dock (2) with the last job's mark, then at the slot
    // 5 + [210030] with area and duration reset to 0; the dry clean then ran and docked 6 -> 2.
    await schedule();
    robot.status = 2;
    robot.area = 5000;
    robot.cleanS = 3000;
    clock.t = AT_10 - 30 * MIN + 39_000;
    await ticksUntil(robot, clock, AT_10 - 5 * MIN + 39_000);
    robot.status = 5;
    robot.faults = [210030];
    robot.area = 0;
    robot.cleanS = 0;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN + 39_000);
    expect(robot.log).toEqual([]);
    expect((await tick()).acted).toBe(true);
    expect(robot.log).toContain("action 2.1 []");
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("starts the dry clean when the robot sat in the no-water error on the dock and the refused job paused", async () => {
    await schedule();
    robot.status = 15;
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.status = 5;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("starts the dry clean when the refused job paused at the dock and the tick before the slot did not read the live faults", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    await ticksUntil(robot, clock, AT_10 - 25 * MIN); // 09:30, 09:35: on the dock
    robot.status = 15; // an earlier clean was refused: the no-water error on the dock
    robot.faults = [210030];
    robot.lastFault = 210030;
    await ticksUntil(robot, clock, AT_10 - 10 * MIN);
    robot.failProps.add("2.66");
    await ticksUntil(robot, clock, AT_10 - 5 * MIN); // 09:55: kept as error 15 with no faults
    robot.failProps.delete("2.66");
    robot.status = 5; // the scheduled wet clean is refused too and waits paused for a refill
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("does not resume a job that left the dock and was paused on the floor between two ticks before the slot", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    robot.faults = [210030]; // the tank has been empty since yesterday
    await tick(); // 09:30: on the dock
    // 09:31-09:34: the owner's dry clean leaves the dock and is paused on the floor; no tick sees it move.
    robot.status = 5;
    robot.area = 900;
    robot.cleanS = 180;
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect(await slot()).toBeNull();
  });

  it("does not resume a paused job when no kept status shows where the robot is", async () => {
    await schedule();
    clock.t = AT_10 - 10 * MIN; // first tick ever (fresh deploy): already paused, with no water
    robot.status = 5;
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
  });

  it("does not resume a paused job once the status that showed it on the floor was pruned", async () => {
    await schedule();
    clock.t = AT_10 - 3 * 24 * 60 * MIN - 10 * MIN;
    robot.status = 4; // the owner's clean, seen on the floor more than 3 days ago
    robot.faults = [210030];
    await tick();
    robot.status = 5; // paused there ever since, out of water
    clock.t = AT_10 - 10 * MIN;
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
  });

  it("does not forget what it saw of the robot before 3 days are over", async () => {
    const DAYS_3 = 3 * 24 * 60 * MIN;
    const seen = (at: number) => env.DB.prepare("INSERT INTO observations (at_ms, status) VALUES (?, 9)").bind(at).run();
    await seen(clock.t - DAYS_3 - MIN);
    await seen(clock.t - DAYS_3 + MIN);
    await tick();
    const { results } = await env.DB.prepare("SELECT at_ms FROM observations ORDER BY at_ms").all<{ at_ms: number }>();
    expect(results.map((r) => r.at_ms)).toEqual([clock.t - DAYS_3 + MIN, clock.t]);
  });

  it("does not resume a job the owner paused on the floor before the slot", async () => {
    await schedule();
    clock.t = AT_10 - 20 * MIN;
    robot.status = 4; // the owner's own dry clean, the tank has been empty since yesterday
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 - 10 * MIN);
    robot.status = 5; // paused mid-floor at 09:52
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
  });

  it("keeps trying to restore the mode while the robot is in error, and restores once it is free", async () => {
    await putSetting(env.DB, "pending_restore", { mode: 3, setMode: 1, suction: null, setSuction: null, sinceMs: clock.t - 20 * MIN, failures: 0 }, clock.t);
    robot.mode = 1;
    robot.status = 15;
    robot.faults = [210030];
    robot.setCode = -4001;
    await ticksUntil(robot, clock, clock.t + 60 * MIN);
    expect(await getSetting(env.DB, "pending_restore")).not.toBeNull();
    expect(await kinds()).not.toContain("mode_restore_failed");
    robot.status = 2;
    robot.faults = [];
    robot.setCode = 0;
    await tick();
    expect(robot.mode).toBe(3);
    expect(await kinds()).toContain("mode_restored");
  });

  it("falls back to the vacuum-only action when the robot ignores the first start", async () => {
    await schedule();
    robot.faults = [210030];
    robot.ignoreStarts = 1;
    await history();
    await tick();
    expect(robot.log).toEqual(["set 2.4=1", "action 2.1 []", "action 2.4 []"]);
    expect(robot.status).toBe(4);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("re-sends a start the robot did not act on, then gives up after two retries", async () => {
    await schedule();
    robot.ignoreStarts = 10;
    await history();
    await tick();
    expect((await slot())!.outcome).toBe("dry_accepted");
    expect(await getSetting(env.DB, "pending_start")).not.toBeNull();
    for (let i = 0; i < 3; i++) {
      clock.advance(5 * MIN);
      await tick();
    }
    expect(await getSetting(env.DB, "pending_start")).toBeNull();
    expect(await kinds()).toContain("start_failed");
  });

  it("does not re-send a start once the robot ran between two ticks", async () => {
    await schedule();
    robot.ignoreStarts = 10;
    await history();
    await tick();
    robot.finish(); // woke up late, cleaned, docked before the next tick
    robot.log = [];
    clock.advance(5 * MIN);
    await tick();
    expect(robot.log.filter((l) => l.startsWith("action"))).toEqual([]);
    expect(await getSetting(env.DB, "pending_start")).toBeNull();
  });

  it("re-sends a start that left the robot paused without moving", async () => {
    await schedule();
    robot.ignoreStarts = 10;
    await history();
    await tick();
    robot.status = 5;
    robot.ignoreStarts = 0;
    robot.log = [];
    clock.advance(5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect(robot.log).toContain("action 2.1 []");
    expect(robot.status).toBe(4);
  });

  it("does not restore the mode in the same tick as a re-sent start", async () => {
    await schedule();
    robot.ignoreStarts = 1000;
    await history();
    await tick(); // accepted, robot sits at the dock
    robot.ignoreStarts = 0;
    clock.advance(20 * MIN); // past the 15-minute restore wait
    await tick(); // re-sends and starts
    expect(robot.status).toBe(4);
    expect(robot.mode).toBe(1);
    expect(await kinds()).not.toContain("mode_restored");
  });

  it("does not start the dry clean over the owner's start that is still waiting to be confirmed", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    // 10:08:40: the owner refilled the tank and asked for a wet clean; the robot is slow to wake.
    clock.t = AT_10 + 8 * MIN + 40_000;
    robot.faults = [];
    robot.wakeAfterPolls = 100;
    const { data } = await callTool("start_cleaning", { mode: "wet" }, mcpDeps(robot, clock));
    expect(data.result).toBe("accepted");
    robot.log = [];
    clock.t = AT_10 + 10 * MIN + 2_000;
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect(await slot()).toBeNull(); // undecided: a later tick decides once the start is confirmed or given up
    expect(await getSetting(env.DB, "pending_start")).toMatchObject({ req: { mode: 3 } });
  });

  it("skips the slot at the end of the window while another start is still unconfirmed", async () => {
    await schedule();
    robot.status = 14;
    await ticksUntil(robot, clock, AT_10 + 175 * MIN);
    robot.status = 9;
    await putSetting(env.DB, "pending_start", { req: { mode: 3 }, requestedMs: clock.t - MIN, attempts: 0, label: "wet clean", mark: null }, clock.t);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect((await slot())!.outcome).toBe("skipped");
  });

  it("does not start when the robot's own schedule changed after the automation was set", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2816]}'; // the owner moved the wet clean in Mi Home
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(await slot()).toBeNull(); // a confirmation later in the window still counts
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(robot.log).toEqual([]);
    expect(await slot()).toEqual({ outcome: "skipped", detail: "the robot's schedule changed" });
    expect(await kinds()).toContain("auto_dry_skipped");
  });

  it("acts again once the times are confirmed after the robot's schedule changed", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2560],"x":1}';
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    await callTool("set_auto_dry", {}, mcpDeps(robot, clock)); // the owner says the times are still right
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  for (const other of [{ suction: "quiet" }, { wait_minutes: 15 }, { trigger: "missed" }, { enabled: true }]) {
    it(`does not take ${JSON.stringify(other)} for a confirmation of the times after the robot's schedule changed`, async () => {
      await schedule();
      await ticksUntil(robot, clock, AT_10 - 5 * MIN);
      robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2816]}'; // moved to 11:00 in Mi Home
      robot.faults = [210030];
      await ticksUntil(robot, clock, AT_10);
      const { data } = await callTool("set_auto_dry", other, mcpDeps(robot, clock));
      await ticksUntil(robot, clock, AT_10 + 30 * MIN);
      expect(robot.log).toEqual([]);
      expect(data.warning).toContain("the time of the wet clean has not been confirmed since then");
      expect(data.warning).toContain("set_auto_dry with the right time (times), or, if it is the same, without any field");
      const confirmed = await callTool("set_auto_dry", { days: ["daily"] }, mcpDeps(robot, clock));
      expect(confirmed.data.warning).toBeUndefined();
      expect((await tick()).acted).toBe(true);
    });
  }

  it("does not take another setting saved right after the robot's schedule changed for a confirmation either", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    await tick(); // 09:30: the robot's schedule as it was
    robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2816]}'; // 09:31: moved to 11:00 in Mi Home
    clock.t = AT_10 - 28 * MIN;
    await callTool("set_auto_dry", { suction: "quiet" }, mcpDeps(robot, clock)); // 09:32
    clock.t = AT_10 - 25 * MIN;
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 + 30 * MIN); // the 09:35 tick sees the change
    expect(await getSetting(env.DB, "robot_schedule_changed_ms")).toBe(AT_10 - 25 * MIN);
    expect(robot.log).toEqual([]);
  });

  it("settings of an older version: the times count as confirmed when they were saved, also after something else is saved", async () => {
    const { timesConfirmedMs: _, ...old } = { ...DEFAULT_CONFIG, times: ["10:00"] };
    for (const [changedMs, waits] of [[1000, false], [3000, true]] as const) {
      await resetDb();
      clock.t = 10_000;
      await putSetting(env.DB, "config", old, 2000);
      await putSetting(env.DB, "robot_schedule_changed_ms", changedMs, changedMs);
      const warning = async () => (await callTool("vacuum_status", {}, mcpDeps(robot, clock))).data.automation.warning;
      expect(!!(await warning())).toBe(waits);
      await callTool("set_auto_dry", { suction: "quiet" }, mcpDeps(robot, clock));
      expect(!!(await warning())).toBe(waits);
      expect(await getSetting(env.DB, "config")).toMatchObject({ timesConfirmedMs: 2000, suction: 1 });
    }
  });

  it("acts on the same day's slot when the times are confirmed after its check began", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2560],"x":1}';
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 + 10 * MIN); // the 10:10 check holds the slot
    expect(robot.log).toEqual([]);
    expect(await slot()).toBeNull();
    await callTool("set_auto_dry", {}, mcpDeps(robot, clock)); // 10:15, after reading the event
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("takes times confirmed before the next tick saw the robot's schedule change as confirmed", async () => {
    await schedule({ times: ["11:00"] });
    robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2816]}'; // 11:00
    clock.t = AT_10 - 30 * MIN;
    await tick(); // 09:30: the robot's schedule as it was
    robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2560]}'; // 09:31: the owner moves the wet clean to 10:00 in Mi Home
    clock.t = AT_10 - 28 * MIN;
    await callTool("set_auto_dry", { times: ["10:00"] }, mcpDeps(robot, clock)); // 09:32: and tells Claude the new time
    clock.t = AT_10 - 25 * MIN;
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 + 5 * MIN); // the 09:35 tick sees the change
    expect(await getSetting(env.DB, "robot_schedule_changed_ms")).toBeNull();
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("compares the confirmation with the last tick that read the robot's schedule, not with a tick that did not read it", async () => {
    await schedule({ times: ["11:00"] });
    robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2816]}'; // 11:00
    clock.t = AT_10 - 30 * MIN;
    await tick(); // 09:30: the robot's schedule as it was
    robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2560]}'; // 09:31: moved to 10:00 in Mi Home
    clock.t = AT_10 - 28 * MIN;
    await callTool("set_auto_dry", { times: ["10:00"] }, mcpDeps(robot, clock)); // 09:32: and told Claude
    clock.t = AT_10 - 25 * MIN;
    robot.faults = [210030];
    robot.failProps.add("2.19");
    await tick(); // 09:35: everything reads except the robot's schedule
    robot.failProps.delete("2.19");
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 5 * MIN); // the 09:40 tick sees the change
    expect(await getSetting(env.DB, "robot_schedule_changed_ms")).toBeNull();
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("does not take earlier saved times as confirmed when the robot's schedule went unread for more than 12 minutes before the change was seen", async () => {
    await schedule({ times: ["11:00"] });
    robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2816]}'; // 11:00
    clock.t = AT_10 - 30 * MIN;
    await tick(); // 09:30: the robot's schedule as it was
    clock.t = AT_10 - 28 * MIN;
    await callTool("set_auto_dry", { times: ["10:00"] }, mcpDeps(robot, clock)); // 09:32
    clock.t = AT_10 - 25 * MIN;
    robot.faults = [210030];
    robot.failProps.add("2.19");
    await ticksUntil(robot, clock, AT_10 - 20 * MIN); // 09:35 and 09:40 do not read it
    robot.failProps.delete("2.19");
    robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2560]}'; // changed sometime after 09:30
    await ticksUntil(robot, clock, AT_10 + 5 * MIN); // 09:45 sees the change, 15 minutes after the last read
    expect(await getSetting(env.DB, "robot_schedule_changed_ms")).toBe(AT_10 - 15 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
  });

  it("does not take times saved before the last tick that saw the old robot schedule as a confirmation", async () => {
    await schedule();
    clock.t = AT_10 - 30 * MIN;
    await callTool("set_auto_dry", {}, mcpDeps(robot, clock)); // 09:30
    await ticksUntil(robot, clock, AT_10 - 25 * MIN); // 09:30 and 09:35 see the robot's schedule as it was
    robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2816]}'; // 09:36: moved in Mi Home, nobody told Claude
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect(await getSetting(env.DB, "robot_schedule_changed_ms")).toBe(AT_10 - 20 * MIN);
  });

  it("waits while the station is busy and skips at the end of the window", async () => {
    await schedule();
    robot.status = 14;
    await history();
    await tick();
    expect(await slot()).toBeNull();
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect((await slot())!.outcome).toBe("skipped");
    expect((await slot())!.detail).toContain("the dock is working");
    expect(robot.log).toEqual([]);
  });

  it("does not start when quiet hours began after the scheduled time", async () => {
    await schedule();
    await history();
    robot.dnd = true;
    expect((await tick()).acted).toBe(false);
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect((await slot())!.outcome).toBe("skipped");
    expect((await slot())!.detail).toContain("quiet hours");
    expect(robot.log).toEqual([]);
  });

  it("waits for the battery to charge before starting", async () => {
    await schedule();
    robot.battery = 12;
    await history();
    expect((await tick()).acted).toBe(false);
    robot.battery = 60;
    clock.advance(5 * MIN);
    expect((await tick()).acted).toBe(true);
  });

  it("with a low battery keeps waiting for the charge, and starts anyway at the last check of the window", async () => {
    await schedule();
    robot.battery = 12;
    await history();
    await ticksUntil(robot, clock, AT_10 + 175 * MIN);
    expect(robot.log).toEqual([]);
    expect(await slot()).toBeNull();
    expect((await tick()).acted).toBe(true); // 13:00, the last check
    expect((await slot())!.outcome).toBe("dry_started");
  });

  it("keeps the old mode for restoring and retries when the start fails half-way", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    robot.throwOnce.add("setProps");
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("retry");
    expect(await getSetting(env.DB, "pending_restore")).toMatchObject({ mode: 3 });
    clock.advance(5 * MIN);
    expect((await tick()).acted).toBe(true);
    expect((await slot())!.outcome).toBe("dry_started");
    expect(robot.status).toBe(4);
  });

  it("puts the previous mode back after the dry clean ends", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    await tick();
    expect(robot.mode).toBe(1);
    clock.advance(5 * MIN);
    await tick(); // still cleaning: no restore
    expect(robot.mode).toBe(1);
    robot.finish();
    clock.advance(40 * MIN);
    await tick();
    expect(robot.mode).toBe(3);
    expect(await getSetting(env.DB, "pending_restore")).toBeNull();
    expect(await kinds()).toContain("mode_restored");
  });

  it("puts the mode back even when the robot docks with the water error", async () => {
    await schedule();
    robot.faults = [210030];
    robot.status = 15;
    await history();
    await tick();
    clock.advance(5 * MIN);
    await tick();
    robot.finish();
    robot.status = 15;
    clock.advance(40 * MIN);
    await tick();
    expect(robot.mode).toBe(3);
  });

  it("does not put the mode back while the dry clean is stuck on the floor in error", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    await tick(); // the dry clean starts
    clock.advance(5 * MIN);
    await tick(); // seen cleaning
    robot.status = 15; // stuck under the sofa mid-job
    robot.faults = [210030, 31];
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    expect(robot.mode).toBe(1);
    expect(robot.log.filter((l) => l.startsWith("set 2.4=3"))).toEqual([]);
    robot.finish(); // freed, finished and docked
    robot.faults = [210030];
    await tick();
    expect(robot.mode).toBe(3);
    expect(await kinds()).toContain("mode_restored");
  });

  it("nor while a mop clean waits on the floor because the robot's own tank ran dry", async () => {
    await callTool("start_cleaning", { mode: "mop_only" }, mcpDeps(robot, clock));
    clock.advance(5 * MIN);
    await tick(); // seen mopping
    clock.advance(5 * MIN);
    robot.status = 15;
    robot.faults = [210024];
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    expect(robot.mode).toBe(2);
    robot.faults = [210024, 210030]; // back on the dock, which has no water either
    await tick();
    expect(robot.mode).toBe(3);
  });

  it("nor when it left the dock and got stuck between two checks", async () => {
    robot.mode = 1;
    robot.startSteps = [{ status: 7 }];
    await callTool("start_cleaning", { mode: "wet" }, mcpDeps(robot, clock));
    clock.advance(4 * MIN);
    await tick(); // still washing the mop on the dock
    clock.advance(5 * MIN);
    robot.area = 20; // it has driven a little since
    robot.cleanS = 9;
    robot.status = 15;
    robot.faults = [210009];
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    expect(robot.mode).toBe(3);
  });

  it("after a manual dry clean that no tick saw, waits 15 minutes before putting the mode back", async () => {
    const t0 = clock.t;
    const { data } = await callTool("start_cleaning", { mode: "dry" }, mcpDeps(robot, clock));
    expect(data.result).toBe("started");
    robot.finish(); // a short clean that ended between two ticks
    clock.t = t0 + 10 * MIN;
    await tick();
    expect(robot.mode).toBe(1); // a job that was never seen may still be on its way
    clock.t = t0 + 16 * MIN;
    await tick();
    expect(robot.mode).toBe(3);
    expect(await kinds()).toContain("mode_restored");
  });

  it("after a manual dry clean seen cleaning, puts the mode back on the first tick after docking", async () => {
    const t0 = clock.t;
    await callTool("start_cleaning", { mode: "dry" }, mcpDeps(robot, clock));
    clock.t = t0 + 5 * MIN;
    await tick(); // cleaning: leave it
    expect(robot.mode).toBe(1);
    robot.finish();
    clock.t = t0 + 10 * MIN;
    await tick();
    expect(robot.mode).toBe(3);
    expect(await getSetting(env.DB, "pending_restore")).toBeNull();
  });

  it("leaves the mode alone when the owner changed it meanwhile", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    await tick();
    robot.finish();
    robot.mode = 2; // the owner picked "mop only" in Mi Home
    robot.log = [];
    clock.advance(40 * MIN);
    await tick();
    expect(robot.mode).toBe(2);
    expect(robot.log.filter((l) => l.startsWith("set"))).toEqual([]);
    expect(await kinds()).toContain("mode_restore_skipped");
  });

  it("restores the suction it changed for the dry clean", async () => {
    await schedule({ suction: 4 });
    robot.faults = [210030];
    await history();
    await tick();
    expect(robot.suction).toBe(4);
    robot.finish();
    clock.advance(40 * MIN);
    await tick();
    expect(robot.suction).toBe(2);
    expect(robot.mode).toBe(3);
  });

  it("does not start after an unknown state that only the check of another start saw", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    await putSetting(env.DB, "odd_seen_ms", clock.t - 2 * MIN, clock.t);
    await tick();
    expect(robot.log.filter((l) => l.startsWith("action "))).toEqual([]);
  });

  it("logs new fault codes and the robot's raw schedule", async () => {
    robot.faults = [210030];
    await tick();
    clock.advance(5 * MIN);
    await tick();
    expect((await kinds()).filter((x) => x === "faults")).toHaveLength(1); // a fault that lasts is told once
    robot.faults = [];
    robot.schedule = '{"changed":true}';
    clock.advance(5 * MIN);
    await tick();
    const k = await kinds();
    expect(k.filter((x) => x === "faults")).toHaveLength(2);
    expect(k.filter((x) => x === "robot_schedule")).toHaveLength(2);
    expect(await getSetting(env.DB, "robot_schedule_changed_ms")).toBe(clock.t);
  });

  it("records a cloud error once and recovers", async () => {
    robot.offline = true;
    await tick();
    clock.advance(5 * MIN);
    await tick();
    robot.offline = false;
    clock.advance(5 * MIN);
    await tick();
    const k = await kinds();
    expect(k.filter((x) => x === "cloud_error")).toHaveLength(1);
    expect(k).toContain("cloud_ok");
  });

  it("logs the same error of its own once, not at every check", async () => {
    await putSetting(env.DB, "config", { ...DEFAULT_CONFIG, times: ["10:xx"] }, 0);
    await ticksUntil(robot, clock, clock.t + 60 * MIN);
    expect((await kinds()).filter((k) => k === "tick_error")).toHaveLength(1);
  });

  it("starts nothing at a due slot while the automation is turned off", async () => {
    await schedule();
    robot.faults = [210030];
    await history();
    await callTool("set_auto_dry", { enabled: false }, mcpDeps(robot, clock));
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
    expect(await slot()).toBeNull();
    // Turned on after the scheduled time, it waits for the next one, and says so.
    const on = await callTool("set_auto_dry", { enabled: true }, mcpDeps(robot, clock));
    expect(on.data.next_check).toBe("Sun 2026-12-13 10:10");
    await ticksUntil(robot, clock, AT_10 + 4 * 60 * MIN);
    expect(robot.log).toEqual([]);
    expect(await slot()).toBeNull();
    await ticksUntil(robot, clock, AT_10 + 24 * 60 * MIN + 15 * MIN);
    expect(robot.status).toBe(4); // vacuuming
    expect((await env.DB.prepare("SELECT outcome FROM slots WHERE key = '2026-12-13T10:00'").first<{ outcome: string }>())!.outcome).toBe("dry_started");
  });

  it("turned on before the scheduled time, or saved as on while it was on, acts at that time", async () => {
    for (const [first, at] of [[false, -MIN], [true, 5 * MIN]] as const) {
      await resetDb();
      robot = new FakeRobot();
      clock = new Clock(AT_10 - 30 * MIN);
      await schedule({ enabled: first });
      robot.faults = [210030];
      await ticksUntil(robot, clock, AT_10 + at);
      await callTool("set_auto_dry", { enabled: true, wait_minutes: 10 }, mcpDeps(robot, clock));
      await ticksUntil(robot, clock, AT_10 + 20 * MIN);
      expect((await slot())?.outcome, String(first)).toBe("dry_started");
    }
  });

  it("counts a slot from the moment the automation was turned on, for the check and for the time it shows", () => {
    const cfg = { ...DEFAULT_CONFIG, times: ["10:00"], turnedOnMs: AT_10 };
    expect(dueSlots(cfg, AT_10 + 10 * MIN, TZ).map((s) => s.key)).toEqual(["2026-12-12T10:00"]);
    expect(nextCheck(cfg, AT_10 + MIN, TZ)).toBe(AT_10 + 10 * MIN);
    cfg.turnedOnMs = AT_10 + 1;
    expect(dueSlots(cfg, AT_10 + 10 * MIN, TZ)).toEqual([]);
    expect(nextCheck(cfg, AT_10 + MIN, TZ)).toBe(AT_10 + 24 * 60 * MIN + 10 * MIN);
  });

  it("does nothing without a Xiaomi session or when disabled, and reports a damaged secret", async () => {
    await schedule({ enabled: false });
    expect((await runTick(env.DB, tickDeps(null, clock))).ok).toBe(false);
    expect(await kinds()).toEqual([]);
    await runTick(env.DB, tickDeps(null, clock, { seedError: "it is not JSON" }));
    await runTick(env.DB, tickDeps(null, clock, { seedError: "it is not JSON" }));
    expect((await events()).filter((e) => e.message.includes("XIAOMI_SESSION"))).toHaveLength(1);
    expect((await tick()).acted).toBe(false);
    expect(robot.log).toEqual([]);
  });
});

describe("the time zone of the home", () => {
  let robot: FakeRobot;
  let clock: Clock;

  beforeEach(async () => {
    await resetDb();
    robot = new FakeRobot();
    clock = new Clock(AT_10 - 10 * MIN);
  });

  it("is judged in one place, and there is always a zone to show times in", () => {
    expect(homeZone("Europe/Kyiv")).toEqual({ tz: "Europe/Kyiv", problem: null, name: "Europe/Kyiv" });
    expect(homeZone("Etc/UTC")).toEqual({ tz: "Etc/UTC", problem: null, name: "Etc/UTC" });
    expect(homeZone(" Europe/Berlin\n")).toMatchObject({ tz: "Europe/Berlin", problem: null });
    expect(homeZone("")).toEqual({ tz: "UTC", problem: "missing", name: "" });
    expect(homeZone(undefined)).toEqual({ tz: "UTC", problem: "missing", name: "" });
    expect(homeZone("Kyiv")).toEqual({ tz: "UTC", problem: "invalid", name: "Kyiv" });
  });

  for (const tz of ["", "Kyiv"]) {
    it(`TIMEZONE "${tz}": nothing starts by itself, and the history says so once`, async () => {
      await schedule({ times: ["08:00", "10:00"] }); // 10:00 in Kyiv is 08:00 in UTC
      robot.faults = [210030];
      await ticksUntil(robot, clock, AT_10 + 180 * MIN, { tz });
      expect(robot.log).toEqual([]);
      const said = (await events()).filter((e) => !["faults", "robot_schedule"].includes(e.kind));
      expect(said).toHaveLength(1);
      expect(said[0]!.message).toContain("TIMEZONE");
      expect(said[0]!.message).toContain("Europe/Berlin");
      expect(said[0]!.message).toContain("wrangler.jsonc");
      if (tz) expect(said[0]!.message).toContain('"Kyiv"');
    });
  }

  it("does not hold back what the owner started: that start is still repeated", async () => {
    robot.ignoreStarts = 2;
    await callTool("start_cleaning", { mode: "wet" }, mcpDeps(robot, clock, { tz: "Kyiv" }));
    clock.advance(4 * MIN);
    expect((await runTick(env.DB, tickDeps(robot, clock, { tz: "Kyiv" }))).acted).toBe(true);
    expect(robot.status).toBe(16);
  });

  it("Etc/UTC is a time zone like any other", async () => {
    await schedule({ times: ["08:00"] });
    robot.faults = [210030];
    await ticksUntil(robot, clock, AT_10 + 10 * MIN, { tz: "Etc/UTC" });
    expect((await slot("2026-12-12T08:00"))!.outcome).toBe("dry_started");
    expect(await kinds()).not.toContain("timezone");
  });
});

describe("questions to the database", () => {
  // Cloudflare allows 1,000 in one run on the free plan, and a batch counts as one: https://developers.cloudflare.com/d1/platform/limits/
  it("a check that closes five scheduled cleans and starts a dry clean for the sixth stays far below the limit, with three days of history", async () => {
    await resetDb();
    const robot = new FakeRobot();
    robot.status = 1; // idle: the history has to tell where it is
    robot.ignoreStarts = 1;
    const times = ["10:00", "10:20", "10:40", "11:00", "11:20", "11:40"]; // six are the most that can be set
    await schedule({ times });
    const clock = new Clock(AT_10 + 115 * MIN);
    const seen = env.DB.prepare("INSERT INTO observations (at_ms, status, faults, mode, battery, area, clean_s, dnd) VALUES (?, 9, '[]', 3, 100, NULL, NULL, 0)");
    await env.DB.batch(Array.from({ length: 3 * 288 }, (_, i) => seen.bind(clock.t - (i + 1) * 5 * MIN)));
    // All six wait for another try; a stop after the fifth time closes five of them.
    const waits = env.DB.prepare("INSERT INTO slots (key, at_ms, outcome, detail, decided_ms) VALUES (?, ?, 'retry', 'the cloud did not answer', 0)");
    await env.DB.batch(times.map((time, i) => waits.bind(`2026-12-12T${time}`, AT_10 + i * 20 * MIN)));
    await putSetting(env.DB, "last_stop_ms", AT_10 + 90 * MIN, 0);
    let asked = 0;
    await runTick(hookedDb((ask) => (asked++, ask())), tickDeps(robot, clock));
    expect((await kinds()).filter((k) => k.startsWith("auto_dry"))).toEqual([...Array<string>(5).fill("auto_dry_skipped"), "auto_dry"]);
    expect(asked).toBeGreaterThan(50); // else this is not the long check that it was made for
    expect(asked).toBeLessThan(120); // 83 when this was written; one question for each observation would already be too many
  });
});
