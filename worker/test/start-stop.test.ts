// Starts that are stopped, overtaken by another start, cut off or not answered: the robot must not set off again.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { type Command, runCommand, saveAutoDry, startCleaning } from "../src/actions.ts";
import { SLEEPING } from "../src/models.ts";
import { DEFAULT_CONFIG } from "../src/schedule.ts";
import { claimStart, forgetRobot, getSetting, putSetting, releaseStart, startWaits, whyCancelled } from "../src/store.ts";
import { startClean } from "../src/start.ts";
import { FLOOR } from "../src/vacuum.ts";
import { runTick } from "../src/watchdog.ts";
import { AuthError } from "../src/xiaomi.ts";
import { callTool, Clock, dbWith, events, failingDb, FakeRobot, hookedDb, mcpDeps, resetDb, saveConfig, tickDeps, ticksUntil } from "./helpers.ts";

// Saturday 12 December 2026, 10:00 in Kyiv: the scheduled wet clean.
const AT_10 = Date.UTC(2026, 11, 12, 8, 0);
const MIN = 60_000;
/** Longer than any check: the robot sleeps through it. */
const NEVER = 1000;

let robot: FakeRobot;
let clock: Clock;

beforeEach(async () => {
  await resetDb();
  robot = new FakeRobot();
  clock = new Clock(AT_10 - 30 * MIN);
});

const isStart = (line: string) => /^action 2\.(1|4|16) /.test(line);
const starts = () => robot.log.filter(isStart);
const stops = () => robot.log.filter((l) => l === "action 2.2 []");
const command = (c: Command = "stop") => runCommand(env.DB, mcpDeps(robot, clock), c);
const start = (args: Parameters<typeof startCleaning>[2], over = {}) => startCleaning(env.DB, mcpDeps(robot, clock, over), args);
const tick = (over = {}) => runTick(env.DB, tickDeps(robot, clock, over));
const schedule = () => saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"] }, 0);
const slot = async () => (await env.DB.prepare("SELECT outcome FROM slots").first<{ outcome: string }>())?.outcome ?? null;
const pendingStart = () => getSetting(env.DB, "pending_start");
const kinds = async () => (await events()).map((e) => e.kind);

/** A `sleep` that runs `fn` once, `afterMs` from now. */
function during(afterMs: number, fn: () => Promise<unknown>) {
  const at = clock.t + afterMs;
  let done = false;
  return async (ms: number) => {
    const to = clock.t + ms;
    if (!done && to >= at) {
      done = true;
      clock.t = at;
      await fn();
    }
    clock.t = Math.max(clock.t, to);
  };
}

/** The next start command reaches the robot only after this command of the owner: the cloud had both on their way. */
function stopOvertakes(c: Command = "stop") {
  const action = robot.action.bind(robot);
  robot.action = async (siid, aiid, input) => {
    if (isStart(`action ${siid}.${aiid} `)) {
      robot.action = action;
      await command(c);
      robot.status = 9;
    }
    return action(siid, aiid, input);
  };
}

/**
 * Runs `work` with a stop given before its n-th question to the database or to the robot, for every n, as long as
 * the start is claimed at that moment. Afterwards no start command may have followed the stop, not even from the
 * cron in the next 20 minutes, the robot must not be cleaning, and the settings must be back. When the stop overtakes
 * a start command that is already on its way, the program itself has to send the stop again. `unclaimed`: also the
 * moments before the start is claimed and after it.
 */
async function stopAtEveryMoment(prepare: () => Promise<void>, work: (db: D1Database, client: FakeRobot) => Promise<unknown>, unclaimed = false) {
  let tried = 0;
  for (let n = 1, ended = false; !ended; n++) {
    await resetDb();
    robot = new FakeRobot();
    clock = new Clock(AT_10 - 30 * MIN);
    await prepare();
    const before = { mode: robot.mode, avoid: robot.carpetAvoidance };
    robot.wakeAfterPolls = NEVER;
    let step = 0;
    let stopped = false;
    const moment = async () => {
      if (++step !== n || !(unclaimed || (await startWaits(env.DB, clock.t)))) return;
      stopped = true;
      await command();
    };
    const client = new Proxy(robot, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          await moment();
          return value.apply(target, args);
        };
      },
    });
    await work(hookedDb(async (ask) => (await moment(), ask())), client);
    ended = step < n;
    if (!stopped) continue;
    tried++;
    // A start that reached the robot and was not stopped takes effect now.
    robot.wake();
    robot.wakeAfterPolls = 1;
    clock.advance(4 * MIN);
    await tick(); // a start that waits would be repeated here
    clock.advance(16 * MIN);
    await tick(); // and changed settings are put back here
    expect(FLOOR, `stop at moment ${n}: ${robot.log.join(", ")}`).not.toContain(robot.status);
    const stopAt = robot.log.lastIndexOf("action 2.2 []");
    expect(robot.log.slice(stopAt).filter(isStart), `stop at moment ${n}: ${robot.log.join(", ")}`).toEqual([]);
    expect(await pendingStart(), `moment ${n}`).toBeNull();
    expect({ mode: robot.mode, avoid: robot.carpetAvoidance }, `moment ${n}`).toEqual(before);
    // After an unconfirmed start command the history has its line about the start already.
    const told = (await events()).filter((e) => /command (came|stopped)/.test(e.message)).length;
    if (unclaimed) expect(told, `moment ${n}`).toBeGreaterThanOrEqual(starts().length ? 0 : 1);
    expect(told, `moment ${n}`).toBeLessThanOrEqual(1);
  }
  return tried;
}

describe("a start that got ready too late", () => {
  it("is not sent: the computer was asleep in the middle of it, and nobody expects the robot to set off now", async () => {
    robot.mode = 3;
    const { setProps } = robot;
    robot.setProps = async function (props) {
      clock.advance(3 * 60 * MIN);
      return setProps.call(this, props);
    };
    const r = await start({ mode: "dry" });
    expect(r).toMatchObject({ result: "failed", detail: expect.stringContaining("getting ready took too long") });
    expect(starts()).toEqual([]);
    robot.setProps = setProps;
    expect(await getSetting(env.DB, "pending_start")).toBeNull();
    await tick();
    await tick();
    expect(robot.mode).toBe(3); // put back
    expect(starts()).toEqual([]);
  });
});

describe("a stop while a start is being checked", () => {
  for (const c of ["stop", "dock", "pause"] as const) {
    it(`${c}: no second start command, and the cron does not repeat the start`, async () => {
      robot.wakeAfterPolls = NEVER;
      const r = await start({ mode: "wet" }, { sleep: during(7000, () => command(c)) });
      expect(r.result).toBe("cancelled");
      expect(starts()).toHaveLength(1);
      robot.status = 9;
      robot.wakeAfterPolls = 1;
      clock.advance(5 * MIN);
      await tick();
      expect(starts()).toHaveLength(1);
    });
  }

  it("near the end of the check: the cron does not send the start again", async () => {
    robot.ignoreStarts = 2;
    await start({ mode: "wet" }, { sleep: during(22_000, () => command()) });
    const sent = starts().length;
    clock.advance(4 * MIN);
    await tick();
    expect(starts()).toHaveLength(sent);
  });

  for (const seconds of [8, 14, 24]) {
    it(`${seconds} s into a wet start that began with the pre-wash: it is not repeated`, async () => {
      robot.startSteps = Array(7).fill({ status: 7 });
      const r = await start({ mode: "wet" }, { sleep: during(seconds * 1000, () => command()) });
      expect(r.result).toBe("cancelled");
      expect(await pendingStart()).toBeNull();
      robot.startSteps = null;
      clock.advance(4 * MIN);
      await tick();
      expect(starts()).toHaveLength(1);
    });
  }

  it("stopping the pre-wash counts as a stop too", async () => {
    robot.startSteps = [{ status: 7 }];
    await start({ mode: "wet" }, { sleep: during(12_000, () => command("stop_wash")) });
    clock.advance(4 * MIN);
    await tick();
    expect(starts()).toHaveLength(1);
  });

  it("during the automatic dry clean: nothing more is sent for that slot", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.wakeAfterPolls = NEVER;
    await tick({ sleep: during(8000, () => command()) });
    expect(await slot()).toBe("dry_cancelled");
    robot.wakeAfterPolls = 1;
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(starts()).toHaveLength(1);
    expect(robot.mode).toBe(3); // was switched to dry for it
  });

  it("while the cron repeats a start: it is not repeated again", async () => {
    robot.ignoreStarts = 99;
    await start({ mode: "wet" });
    const sent = starts().length;
    clock.advance(4 * MIN);
    await tick({ sleep: during(5000, () => command()) });
    expect(starts()).toHaveLength(sent + 1);
    expect(await kinds()).toContain("start_cancelled");
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    expect(starts()).toHaveLength(sent + 1);
  });

  it("with the robot's own button, before the program saw it move: no second command", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.wakeAfterPolls = NEVER;
    await tick({
      sleep: during(8000, async () => {
        robot.status = 5; // drove off and was paused: a new last job of 6 seconds
        robot.cleanS = 6;
        robot.area = 0;
      }),
    });
    expect(starts()).toHaveLength(1);
  });

  it("while the rooms are still being read: nothing is started", async () => {
    let stopped = false;
    const getProps = robot.getProps.bind(robot);
    robot.getProps = async (props) => {
      if (!stopped && props.some((p) => p.piid === 16)) {
        stopped = true;
        await command();
      }
      return getProps(props);
    };
    const r = await start({ mode: "dry", rooms: ["id 5"] });
    expect(r.result).toBe("cancelled");
    expect(robot.log.filter((l) => !l.startsWith("call "))).toEqual(["action 2.2 []"]); // the mode is not touched either
  });

  it("just after the program saw the robot move, before it answers: the answer does not say that it cleans", async () => {
    const db = hookedDb(async (ask, sql) => {
      // The looks are over: the start is confirmed, and no row has to wait for it any more.
      if (robot.status === 4 && sql.startsWith("DELETE FROM settings WHERE key = ?")) await command();
      return ask();
    });
    const r = await startCleaning(db, mcpDeps(robot, clock), { mode: "dry" });
    expect(stops()).toHaveLength(1);
    expect(r).toMatchObject({ result: "cancelled" });
  });

  it("when the dock has begun to work: the result keeps that the robot reacted", async () => {
    robot.startSteps = [{ status: 7 }];
    const cancelled = async () => (robot.status === 7 ? ("stopped" as const) : null);
    expect(await startClean(robot, { mode: 3 }, { timeoutMs: 25_000, pollMs: 5_000, now: clock.now, sleep: clock.sleep, cancelled })).toMatchObject({ outcome: "cancelled", sent: true, progress: "reacted" });
  });

  it("while the settings are still being read: the carpet settings are not changed after it", async () => {
    let stopped = false;
    const getProps = robot.getProps.bind(robot);
    robot.getProps = async (props) => {
      const answer = await getProps(props);
      if (!stopped && props.some((p) => p.siid === 2 && p.piid === 4)) {
        stopped = true;
        await command();
      }
      return answer;
    };
    expect((await start({ mode: "dry", carpets: "avoid" })).result).toBe("cancelled");
    expect(robot.log).toEqual(["action 2.2 []"]);
  });

  it("at every moment of a start: no start command follows it", async () => {
    const work = (db: D1Database, client: FakeRobot) => startCleaning(db, mcpDeps(client, clock), { mode: "dry", rooms: ["id 5"], carpets: "avoid" });
    expect(await stopAtEveryMoment(async () => {}, work)).toBeGreaterThan(12);
  }, 30_000);

  it("at every moment while the cron repeats a start: no start command follows it", async () => {
    const unconfirmed = async () => {
      robot.wakeAfterPolls = NEVER;
      await start({ mode: "wet" });
      clock.advance(4 * MIN);
      robot.log = [];
    };
    expect(await stopAtEveryMoment(unconfirmed, (db, client) => runTick(db, tickDeps(client, clock)))).toBeGreaterThan(8);
  }, 30_000);

  it("at every moment of the automatic dry clean: no start command follows it", async () => {
    const missed = async () => {
      await schedule();
      clock.t = AT_10 - 5 * MIN;
      await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    };
    expect(await stopAtEveryMoment(missed, (db, client) => runTick(db, tickDeps(client, clock)))).toBeGreaterThan(8);
  }, 30_000);

  it("just after a try of the automatic dry clean failed: the history does not say that the automation was turned off", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.throwOnce.add("setProps");
    await runTick(dbWith("UPDATE slots SET outcome = ?, detail = ?, tries", () => command()), tickDeps(robot, clock));
    const line = (await events()).find((e) => e.kind === "auto_dry_failed")!.message;
    expect(line).toContain("The program will not try again: stopped by a command.");
  });

  it("then an error of the cloud: the automatic dry clean is not tried again because of it", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    const setProps = robot.setProps.bind(robot);
    robot.setProps = async () => {
      robot.setProps = setProps;
      await command();
      throw new Error("no answer");
    };
    await tick();
    expect(await slot()).toBe("dry_cancelled");
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(starts()).toEqual([]);
  });

  it("between two tries of the automatic dry clean: there is no next try", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.throwOnce.add("setProps");
    await tick();
    expect(await slot()).toBe("retry");
    clock.advance(2 * MIN);
    await command();
    expect(await slot()).toBe("dry_cancelled");
    expect((await events()).at(-1)!.message).toContain("will not try again");
    clock.advance(3 * MIN);
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(starts()).toEqual([]);
  });

  it("after the mode was switched: it goes back", async () => {
    robot.wakeAfterPolls = NEVER;
    const r = await start({ mode: "dry", suction: "max" }, { sleep: during(7000, () => command()) });
    expect([robot.mode, robot.suction]).toEqual([1, 4]);
    expect(r.mode_will_be_restored).toBe("vacuum and mop");
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, clock.t + 20 * MIN);
    expect([robot.mode, robot.suction]).toEqual([3, 2]);
    expect(await getSetting(env.DB, "pending_restore")).toBeNull();
  });

  it("that did not reach the robot: the answer to the start is no success and says what may follow", async () => {
    robot.wakeAfterPolls = 3;
    const stop = async () => {
      robot.throwOnce.add("action 2.2"); // never reaches the robot
      await command().catch(() => {});
    };
    const r = await start({ mode: "wet" }, { sleep: during(7000, stop) });
    expect(r.result).toBe("cancelled");
    expect(r.detail).toContain('If the robot sets off all the same, say "stop" again.');
  });

  it("is not what a failing database means: the program goes on looking at the start", async () => {
    robot.wakeAfterPolls = 2;
    const failsAt = clock.t + 5000;
    const db = hookedDb(async (ask) => (clock.t === failsAt ? Promise.reject(new Error("D1_ERROR")) : ask()));
    expect((await startCleaning(db, mcpDeps(robot, clock), { mode: "wet" })).result).toBe("started");
  });

  it("that did not reach the cloud names the button on the robot", async () => {
    robot.throwOnce.add("action 2.2");
    await expect(command()).rejects.toThrow("use the button on the robot");
  });
});

describe("the owner stops a start with the robot's button or in Mi Home", () => {
  it("during the pre-wash: the start is not sent again, and the history says why", async () => {
    robot.startSteps = [{ status: 7 }];
    expect((await start({ mode: "wet" })).result).toBe("accepted");
    robot.status = 9;
    clock.advance(4 * MIN);
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    expect(starts()).toHaveLength(1);
    expect(await pendingStart()).toBeNull();
    const told = (await events()).filter((e) => e.kind === "start_unclear");
    expect(told).toHaveLength(1);
    expect(told[0]!.message).toContain("The dock had begun to work for this start");
    expect(told[0]!.message).toContain("the robot did not set off");
    expect(told[0]!.message).not.toContain("asleep");
  });

  it("a clean that the robot refused after the pre-wash is not sent again either, and its fault is named", async () => {
    robot.startSteps = [{ status: 7 }];
    await start({ mode: "wet" });
    robot.status = 9;
    robot.faults = [210030];
    clock.advance(4 * MIN);
    await tick();
    expect(starts()).toHaveLength(1);
    expect((await events()).at(-1)!.message).toContain("(210030)");
  });

  it("nor is a robot that comes back with a new fault taken for one that somebody stopped", async () => {
    robot.startSteps = [{ status: 6, faults: [210009] }];
    const r = await start({ mode: "wet" });
    expect(r).toMatchObject({ result: "failed", stoppedByHand: false });
    expect(r.detail).toBe("The start ended with an error: could not get back to the dock (210009) (now: going to the dock).");
  });

  it("nor is one that only washed the mop on the dock and then refused said to have set off", async () => {
    robot.startSteps = [{ status: 7 }, { status: 5, faults: [210030] }];
    const action = robot.action.bind(robot);
    robot.action = async (...a) => {
      [robot.area, robot.cleanS] = [0, 40]; // the last job is the refused one now, and it has a duration
      return action(...a);
    };
    const r = await start({ mode: "wet" });
    expect(r.result).toBe("failed");
    expect(r.detail).toBe("The start ended with an error: little or no water in the clean water tank (210030) (now: paused). Refill the water tank and try again.");
  });

  it("just after it set off: that start is over, whatever the robot shows later", async () => {
    // Sent home before the last job changed; then carried back with a live fault, so the mark is no proof.
    for (const fault of [[], [210026]]) {
      await resetDb();
      robot = new FakeRobot();
      robot.startSteps = [{ status: 6 }];
      const r = await start({ mode: "wet" });
      expect(r).toMatchObject({ result: "accepted", stoppedByHand: true });
      expect(r.detail).toContain("The command was not sent again");
      expect(await startWaits(env.DB, clock.t)).toBe(false);
      robot.startSteps = null;
      robot.status = 2;
      robot.faults = fault;
      await ticksUntil(robot, clock, clock.t + 30 * MIN);
      expect(starts()).toHaveLength(1);
    }
  });

  it("just after the automatic dry clean set off: the history does not say that the robot has not moved", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.startSteps = [{ status: 6 }];
    await tick();
    const told = (await events()).at(-1)!.message;
    expect(told).toContain("The robot set off, but it is no longer cleaning");
    expect(told).not.toContain("has not moved yet");
    robot.startSteps = null;
    robot.status = 9;
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(starts()).toHaveLength(1);
  });

  it("just after the repeated start set off: said once, and not sent a third time", async () => {
    robot.ignoreStarts = 2;
    await start({ mode: "wet" });
    const sent = starts().length;
    robot.startSteps = [{ status: 6 }];
    clock.advance(4 * MIN);
    await tick();
    expect((await events()).at(-1)).toMatchObject({ kind: "start_stopped", message: expect.stringContaining("it looks like somebody stopped it") });
    robot.startSteps = null;
    robot.status = 9;
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    expect(starts()).toHaveLength(sent + 1);
  });

  it("a status that does not read is not taken for a stop by hand", async () => {
    robot.wakeAfterPolls = NEVER;
    const unread = async () => {
      robot.failProps.add("2.2");
      robot.cleanS = 6; // the robot has set off: a new last job
    };
    const r = await start({ mode: "wet" }, { sleep: during(4000, unread) });
    expect(r.stoppedByHand).toBe(false);
    expect(await pendingStart()).not.toBeNull();
    expect(starts()).toHaveLength(1);
    expect(r.detail).toContain("The robot reacted (now: unknown), but it is not clear whether it is cleaning");
  });

  for (const [mode, status] of [["dry", 4], ["wet", 7]] as const) {
    it(`nothing reads after the ${mode} start command: no second one goes out blindly`, async () => {
      robot.wakeAfterPolls = NEVER;
      const getProps = robot.getProps.bind(robot);
      const until = clock.t + 18_000;
      const sleep = async (ms: number) => {
        clock.t += ms;
        robot.status = status; // it has set off
        robot.getProps = clock.t < until ? async () => Promise.reject(new Error("Xiaomi cloud did not answer in 15 s")) : getProps;
      };
      await start({ mode }, { sleep });
      expect(starts()).toHaveLength(1);
    });
  }

  it("only the first look after the start command reads: it is too old for a second one", async () => {
    robot.wakeAfterPolls = NEVER;
    const getProps = robot.getProps.bind(robot);
    const since = clock.t;
    robot.getProps = async (props) => {
      if (clock.t - since > 5000) throw new Error("Xiaomi cloud did not answer in 15 s");
      return getProps(props);
    };
    await start({ mode: "dry" });
    expect(starts()).toHaveLength(1);
  });

  it("the dock begins the wet clean of the robot's own schedule just after a dry start: no second command", async () => {
    robot.wakeAfterPolls = NEVER;
    await start({ mode: "dry" }, { sleep: during(4000, async () => (robot.status = 7)) });
    expect(starts()).toHaveLength(1);
  });

  it("nor is a second command sent then, in a dry clean of the owner or of the automation", async () => {
    const unread = async () => {
      robot.failProps.add("2.2");
      robot.cleanS = 6;
    };
    robot.wakeAfterPolls = NEVER;
    await start({ mode: "dry" }, { sleep: during(4000, unread) });
    expect(starts()).toHaveLength(1);
    await resetDb();
    robot = new FakeRobot();
    clock = new Clock(AT_10 - 5 * MIN);
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.wakeAfterPolls = NEVER;
    await tick({ sleep: during(4000, unread) });
    expect(starts()).toHaveLength(1);
  });

  /** Checks for 30 minutes while the robot cleans; returns the history lines about the start. */
  async function cleansOn(status: number) {
    robot.status = status;
    clock.advance(4 * MIN);
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    return (await events()).filter((e) => e.kind.startsWith("start_"));
  }

  it("taken for such a stop, but the robot cleans after all: the history says so once, and nothing is sent again", async () => {
    // From the middle of a room it goes to the dock for the pre-wash first.
    robot.status = 1;
    robot.startSteps = [{ status: 6 }, { status: 7 }, { status: 16 }];
    expect((await start({ mode: "wet" })).stoppedByHand).toBe(true);
    robot.status = 7;
    clock.advance(3 * MIN);
    await tick(); // not on the floor yet
    expect(await kinds()).not.toContain("start_confirmed");
    expect(await cleansOn(16)).toEqual([{ kind: "start_confirmed", message: expect.stringContaining("The start that looked stopped (vacuum and mop, the whole home) went on after all, or this is another clean: ") }]);
    expect(starts()).toHaveLength(1);

    // The time of the last job changes one look before the status.
    await resetDb();
    robot = new FakeRobot();
    robot.wakeAfterPolls = NEVER;
    const r = await start({ mode: "dry" }, { sleep: during(4000, async () => (robot.cleanS = 3)) });
    expect(r.stoppedByHand).toBe(true);
    expect(await cleansOn(4)).toHaveLength(1);
    expect(starts()).toHaveLength(1);
  });

  it("the same for the automatic dry clean", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.startSteps = [{ status: 6 }];
    await tick();
    expect(await cleansOn(4)).toEqual([{ kind: "start_confirmed", message: expect.stringContaining("The start that looked stopped (dry clean instead of the clean at 10:00) went on after all") }]);
    expect(starts()).toHaveLength(1);
  });

  it("the robot stays on the dock: that was told already, also when the automation is turned off meanwhile", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.startSteps = [{ status: 6 }];
    await tick();
    await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"], enabled: false }, clock.t);
    expect(await cleansOn(9)).toEqual([]);
    expect(await pendingStart()).toBeNull();
    expect(starts()).toHaveLength(1);
  });

  it("after it no start waits: neither the page nor the status tool says so, and the mop can be washed", async () => {
    robot.startSteps = [{ status: 6 }];
    await start({ mode: "wet" });
    robot.startSteps = null;
    robot.status = 2;
    const { data } = await callTool("vacuum_status", {}, mcpDeps(robot, clock));
    expect(data.waiting.start_not_confirmed_yet).toBeNull();
    expect((await command("wash_mop")).ok).toBe(true);
  });
});

describe("a start given while the robot drives home from the clean before", () => {
  /** The robot ignores the start, docks, and the dock washes the mop as after every clean. */
  async function ignored(before: number, next: number) {
    robot.status = before;
    robot.ignoreStarts = 1;
    const r = await start({ mode: "wet" }, { sleep: during(4000, async () => (robot.status = next)) });
    expect(r).toMatchObject({ result: "accepted", stoppedByHand: false });
    expect(starts()).toHaveLength(1); // nothing more while the dock works
  }

  it("the washing after that clean is not its reaction: the start is sent again once the dock is free", async () => {
    await ignored(6, 7);
    clock.advance(4 * MIN);
    await tick(); // still washing
    robot.status = 14;
    clock.advance(5 * MIN);
    await tick();
    expect(starts()).toHaveLength(1);
    robot.status = 9;
    clock.advance(5 * MIN);
    await tick();
    expect(starts()).toHaveLength(2);
    expect(robot.status).toBe(16);
    expect((await events()).filter((e) => e.kind.startsWith("start_")).map((e) => e.message)).toEqual(["The command was repeated (vacuum and mop, the whole home), and the robot started."]);
  });

  it("nor is the rest of the way home a stop by hand", async () => {
    robot.status = 6;
    robot.ignoreStarts = 9;
    const r = await start({ mode: "wet" }, { sleep: during(4000, async () => (robot.status = 13)) });
    expect(r.stoppedByHand).toBe(false);
    clock.advance(1 * MIN);
    await tick(); // still on its way
    robot.ignoreStarts = 0;
    robot.status = 2;
    clock.advance(5 * MIN);
    await tick();
    expect(robot.status).toBe(16);
  });

  it("paused by hand on that way: it is not started from the pause", async () => {
    robot.status = 6;
    robot.ignoreStarts = 9;
    await start({ mode: "wet" });
    const sent = starts().length;
    clock.advance(1 * MIN);
    await tick(); // still on its way
    robot.ignoreStarts = 0;
    robot.status = 5;
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    expect(starts()).toHaveLength(sent);
    expect(robot.status).toBe(5);
  });

  it("stopped by hand after it had cleaned: it is not sent again", async () => {
    robot.status = 6;
    robot.wakeAfterPolls = NEVER;
    const r = await start({ mode: "wet" }, { sleep: during(4000, async () => Object.assign(robot, { status: 2, cleanS: 6 })) });
    expect(r.stoppedByHand).toBe(true);
    clock.advance(4 * MIN);
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    expect(starts()).toHaveLength(1);
  });

  it("a clean that did begin is not started again", async () => {
    await ignored(6, 7);
    robot.finish(); // a whole short clean between two checks
    clock.advance(5 * MIN);
    await tick();
    expect(starts()).toHaveLength(1);
    expect(await kinds()).toContain("start_confirmed");
  });
});

describe("a stop that overtakes the start command", () => {
  for (const [c, name, after, sent] of [["stop", "stop the clean", "2.2", "stop the clean"], ["dock", "to the dock", "2.3", "to the dock"], ["pause", "pause", "2.2", "stop the clean"]] as const) {
    it(`${c}: the program sends "${sent}" after the start, and the answer and the history name it`, async () => {
      stopOvertakes(c);
      const r = await start({ mode: "wet" });
      expect(robot.log).toEqual([`action ${{ stop: "2.2", dock: "2.3", pause: "2.7" }[c]} []`, "action 2.1 []", `action ${after} []`]);
      expect(r.result).toBe("cancelled");
      expect(r.detail).toContain(`so the program sent "${sent}" after the start. If the robot sets off all the same, say "stop" again.`);
      expect(await events()).toEqual([{ kind: "stop_repeated", message: `The command "${name}" came while the start was on its way to the robot, so the program sent "${sent}" after the start.` }]);
      clock.advance(5 * MIN);
      await ticksUntil(robot, clock, clock.t + 20 * MIN);
      expect(FLOOR).not.toContain(robot.status);
      expect(starts()).toHaveLength(1);
    });
  }

  it("the second try of a start too", async () => {
    robot.ignoreStarts = 1;
    const action = robot.action.bind(robot);
    robot.action = async (siid, aiid, input) => {
      if (isStart(`action ${siid}.${aiid} `) && starts().length === 1) await command();
      return action(siid, aiid, input);
    };
    expect((await start({ mode: "wet" })).result).toBe("cancelled");
    expect(robot.log).toEqual(["action 2.1 []", "action 2.2 []", "action 2.1 []", "action 2.2 []"]);
  });

  it("the cloud gives no answer to that start: it may have arrived, so the stop goes out again too", async () => {
    robot.unclearActions.set("2.1", "throw");
    stopOvertakes();
    expect((await start({ mode: "wet" })).result).toBe("cancelled");
    expect(robot.log).toEqual(["action 2.2 []", "action 2.1 []", "action 2.2 []"]);
  });

  it("the automatic dry clean and the repeated start: their own line in the history says it", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    stopOvertakes();
    await tick();
    expect(stops()).toHaveLength(2);
    expect((await events()).filter((e) => /after the start/.test(e.message))).toEqual([{ kind: "auto_dry", message: expect.stringMatching(/a stop command came.*the program sent "stop the clean" after the start/) }]);

    await resetDb();
    robot = new FakeRobot();
    robot.ignoreStarts = 2;
    await start({ mode: "wet" });
    stopOvertakes();
    clock.advance(4 * MIN);
    await tick();
    expect(stops()).toHaveLength(2);
    expect((await events()).filter((e) => /after the start/.test(e.message))).toEqual([{ kind: "start_cancelled", message: expect.stringMatching(/a stop command came.*the program sent "stop the clean" after the start/) }]);
  });

  it("straight to the robot nothing is sent again: there the commands go one after another", async () => {
    (robot as { direct?: boolean }).direct = true;
    stopOvertakes();
    robot.wakeAfterPolls = NEVER;
    await start({ mode: "wet" });
    expect(stops()).toHaveLength(1);
  });

  it("straight to the robot no start command leaves after a stop, whichever question to the database the stop comes at", async () => {
    let tried = 0;
    for (let n = 1, ended = false; !ended; n++) {
      await resetDb();
      robot = new FakeRobot();
      (robot as { direct?: boolean }).direct = true;
      let asked = 0;
      const db = hookedDb(async (ask) => {
        if (++asked === n && (await startWaits(env.DB, clock.t)) && !starts().length) await command();
        return ask();
      });
      await startCleaning(db, mcpDeps(robot, clock), { mode: "wet" });
      ended = asked < n;
      if (!stops().length) continue;
      tried++;
      expect(robot.log, `question ${n}`).toEqual(["action 2.2 []"]);
    }
    expect(tried).toBeGreaterThan(2);
  });

  /** The first start is overtaken by a stop. Once the robot has it and has set off, `next` comes before the cloud answers. */
  function thenBeforeTheAnswer(next: () => Promise<unknown>) {
    const action = robot.action.bind(robot);
    robot.action = async (siid, aiid, input) => {
      if (!isStart(`action ${siid}.${aiid} `)) return action(siid, aiid, input);
      robot.action = action;
      await command();
      const answer = await action(siid, aiid, input);
      robot.status = 16;
      await next();
      return answer;
    };
  }

  it("a new start that is refused, because the robot has set off, does not use up the second stop", async () => {
    let second: Awaited<ReturnType<typeof start>> | undefined;
    thenBeforeTheAnswer(async () => (second = await start({ mode: "dry" })));
    expect((await start({ mode: "wet" })).result).toBe("cancelled");
    expect(second!.result).toBe("busy");
    expect(robot.log).toEqual(["action 2.2 []", "action 2.1 []", "action 2.2 []"]);
    expect(robot.status).toBe(1);
  });

  it("nothing is sent again after a newer start of the owner that went out", async () => {
    let second: Awaited<ReturnType<typeof start>> | undefined;
    robot.ignoreStarts = 1;
    thenBeforeTheAnswer(async () => {
      robot.status = 9;
      second = await start({ mode: "dry" });
    });
    expect((await start({ mode: "wet" })).result).toBe("cancelled");
    expect(second!.result).toBe("started");
    expect(stops()).toHaveLength(1);
    expect(robot.status).toBe(4);
  });

  it("a new start waits while the second stop is on its way: the cloud could deliver that one last", async () => {
    const action = robot.action.bind(robot);
    const meanwhile: Awaited<ReturnType<typeof start>>[] = [];
    robot.action = async (siid, aiid, input) => {
      if (aiid === 2 && stops().length === 1 && !meanwhile.length) {
        meanwhile.push(await start({ mode: "dry" }));
        await command(); // nor does one more stop open the way for it
        meanwhile.push(await start({ mode: "dry" }));
      }
      return action(siid, aiid, input);
    };
    stopOvertakes();
    await start({ mode: "wet" });
    expect(meanwhile.map((r) => r.result)).toEqual(["busy", "busy"]);
    expect(meanwhile[0]!.detail).toContain("the stop is just being sent once more. Try again in a few seconds.");
    expect(starts()).toHaveLength(1);
    expect((await start({ mode: "dry" })).result).toBe("started"); // and after it nothing holds it back
  });
});

describe("a stop and the scheduled cleans", () => {
  const commandAt = async (c: Command, atMs: number) => {
    clock.t = atMs;
    return command(c);
  };
  /** The history lines about a stop. */
  const stopLines = async () => (await events()).filter((e) => e.message.includes("stop command")).map((e) => e.message);

  for (const c of ["stop", "dock", "pause", "stop_wash"] as const) {
    it(`${c} during the pre-wash of the scheduled clean: no dry clean instead of it, one line in the history`, async () => {
      await schedule();
      await ticksUntil(robot, clock, AT_10);
      robot.status = 7;
      expect((await commandAt(c, AT_10 + 2 * MIN)).ok).toBe(true);
      robot.status = 9;
      clock.t = AT_10 + 5 * MIN;
      await ticksUntil(robot, clock, AT_10 + 180 * MIN);
      expect(starts()).toEqual([]);
      expect(await slot()).toBe("skipped");
      expect(await stopLines()).toEqual(["A stop command came at 10:00 or later, so no dry clean was started instead of the scheduled clean."]);
    });
  }

  it("counts from the scheduled minute on, not before it", async () => {
    for (const [from, outcome] of [[-60 * MIN, "dry_started"], [-1, "dry_started"], [0, "skipped"], [9 * MIN, "skipped"]] as const) {
      await resetDb();
      robot = new FakeRobot();
      await schedule();
      clock = new Clock(AT_10 + from);
      await command();
      robot = new FakeRobot();
      clock = new Clock(AT_10 - 5 * MIN);
      await ticksUntil(robot, clock, AT_10 + 10 * MIN);
      expect(await slot(), `${from}`).toBe(outcome);
    }
  });

  /** The owner's own start at 10:03, stopped at the robot; then the checks until the end of the window. */
  async function ownStartStopped(step: number, mode: string, faults: number[] = []) {
    await schedule();
    await ticksUntil(robot, clock, AT_10);
    clock.t = AT_10 + 3 * MIN;
    robot.startSteps = [{ status: step }];
    await start({ mode });
    robot.startSteps = null;
    robot.status = 9;
    robot.faults = faults;
    clock.t = AT_10 + 5 * MIN;
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
  }
  const BY_HAND = "Somebody may have stopped the robot by hand at about 10:00 or later, so no dry clean was started instead of the scheduled clean.";

  for (const [when, step, mode] of [["during the pre-wash", 7, "wet"], ["just after it set off", 6, "dry"]] as const) {
    it(`a stop by hand ${when} of the owner's own start counts too, in its own words`, async () => {
      await ownStartStopped(step, mode);
      expect(starts()).toHaveLength(1);
      expect(await slot()).toBe("skipped");
      expect((await events()).filter((e) => e.kind === "auto_dry_skipped").map((e) => e.message)).toEqual([BY_HAND]);
      expect(await stopLines()).toEqual([]);
    });
  }

  it("so does one after the program repeated that start", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10);
    clock.t = AT_10 + 1 * MIN;
    robot.ignoreStarts = 2;
    await start({ mode: "dry" });
    robot.startSteps = [{ status: 6 }];
    clock.t = AT_10 + 5 * MIN;
    await tick();
    const sent = starts().length;
    robot.startSteps = null;
    robot.status = 2;
    clock.t = AT_10 + 10 * MIN;
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(starts()).toHaveLength(sent);
    expect((await events()).filter((e) => e.kind === "auto_dry_skipped").map((e) => e.message)).toEqual([BY_HAND]);
  });

  it("a fault does not explain why a robot that had set off came back: that is a stop, also without water", async () => {
    await ownStartStopped(6, "dry", [210030]);
    expect(starts()).toHaveLength(1);
    expect(await slot()).toBe("skipped");
  });

  it("a start that the robot refused is no stop: the dry clean still goes out", async () => {
    await ownStartStopped(7, "wet", [210030]);
    expect(await slot()).toBe("dry_started");
  });

  it("nor is one that was stopped by hand before the scheduled time", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 - 5 * MIN);
    clock.t = AT_10 - 3 * MIN;
    robot.startSteps = [{ status: 6 }];
    await start({ mode: "dry" });
    robot.startSteps = null;
    robot.status = 2;
    clock.t = AT_10; // the first check that sees it
    await ticksUntil(robot, clock, AT_10 + 10 * MIN);
    expect(await slot()).toBe("dry_started");
  });

  it("a stop by hand belongs to one robot: it is forgotten with it", async () => {
    await putSetting(env.DB, "hand_stop_ms", clock.t, clock.t);
    await forgetRobot(env.DB, clock.t);
    expect(await getSetting(env.DB, "hand_stop_ms")).toBeNull();
  });

  it("while the automation waits for the battery: no dry clean later", async () => {
    await schedule();
    robot.battery = 10;
    await ticksUntil(robot, clock, AT_10 + 15 * MIN);
    await commandAt("stop", AT_10 + 20 * MIN);
    robot.status = 9;
    robot.battery = 90;
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(starts()).toEqual([]);
    expect(await stopLines()).toHaveLength(1);
  });

  it("with two times, one stop cancels only the one that has passed", async () => {
    await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00", "12:00"] }, 0);
    robot.battery = 10; // keeps 10:00 waiting
    await ticksUntil(robot, clock, AT_10 + 55 * MIN);
    await commandAt("stop", AT_10 + 60 * MIN);
    robot.status = 9;
    robot.battery = 90;
    await ticksUntil(robot, clock, AT_10 + 131 * MIN);
    const { results } = await env.DB.prepare("SELECT key, outcome FROM slots ORDER BY key").all();
    expect(results).toEqual([{ key: "2026-12-12T10:00", outcome: "skipped" }, { key: "2026-12-12T12:00", outcome: "dry_started" }]);
  });

  it("the owner's own start after the stop goes out and is followed up", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10);
    robot.status = 7;
    await commandAt("stop", AT_10 + 2 * MIN);
    robot.status = 9;
    robot.ignoreStarts = 2;
    robot.log = [];
    expect((await start({ mode: "wet", rooms: ["id 5"] })).result).toBe("accepted");
    clock.advance(4 * MIN);
    await tick(); // the program repeats it
    expect(robot.status).toBe(16);
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 30 * MIN);
    expect(starts().every((l) => l.startsWith("action 2.16"))).toBe(true);
    expect(robot.mode).toBe(3);
    expect((await events()).some((e) => e.message.includes("dry clean was started instead"))).toBe(true);
    expect(await slot()).not.toMatch(/^dry_/);
  });

  it("a stop during the automatic dry clean, then a new start by the owner in the same window: only that one runs", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.wakeAfterPolls = NEVER;
    await tick({
      sleep: during(8000, async () => {
        await command();
        robot.wakeAfterPolls = 1;
        expect((await start({ mode: "mop_only" })).result).toBe("started");
      }),
    });
    expect(await slot()).toBe("dry_cancelled");
    expect(starts()).toHaveLength(2);
    robot.finish();
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(starts()).toHaveLength(2);
    expect(robot.mode).toBe(3);
  });

  it("at every moment of the check that starts the dry clean: nothing follows it, and it is told once", async () => {
    const missed = async () => {
      await schedule();
      clock.t = AT_10 - 5 * MIN;
      await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    };
    expect(await stopAtEveryMoment(missed, (db, client) => runTick(db, tickDeps(client, clock)), true)).toBeGreaterThan(25);
  }, 60_000);

  it("a stop days after a retry that was left open changes and says nothing", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.throwOnce.add("setProps");
    await tick();
    expect(await slot()).toBe("retry");
    clock.advance(3 * 24 * 60 * MIN); // the computer slept
    const before = await events();
    await command();
    expect(await events()).toEqual(before);
    expect(await slot()).toBe("retry");
  });

  it("the line about a cancelled retry names the time of the scheduled clean", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.throwOnce.add("setProps");
    await tick();
    clock.advance(2 * MIN);
    await command();
    clock.advance(3 * MIN);
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(await stopLines()).toEqual(["A stop command came, so the program will not try again to start a dry clean instead of the scheduled clean at 10:00."]);
  });
});

describe("stop_wash during the pre-wash of a start", () => {
  for (const answer of [-704083036, "throw"] as const) {
    it(`cloud answer ${answer}: it still cancels the start that is being checked`, async () => {
      robot.startSteps = [{ status: 7 }];
      robot.unclearActions.set("2.31", answer);
      const r = await start({ mode: "wet" }, { sleep: during(12_000, () => command("stop_wash").catch(() => {})) });
      expect(r.result).toBe("cancelled");
      expect(await pendingStart()).toBeNull();
      robot.startSteps = null;
      clock.advance(4 * MIN);
      await ticksUntil(robot, clock, clock.t + 30 * MIN);
      expect(starts()).toHaveLength(1);
    });
  }

  it("that was not sent, because the dock is not working, cancels nothing", async () => {
    robot.wakeAfterPolls = 4;
    let washing: Awaited<ReturnType<typeof command>> | undefined;
    const r = await start({ mode: "wet" }, { sleep: during(4000, async () => (washing = await command("stop_wash"))) });
    expect(washing!.ok).toBe(false);
    expect(r.result).toBe("started");
    expect(await getSetting(env.DB, "last_stop_ms")).toBeNull();
  });
});

/** A database whose first `times` batches fail (the writes of a stop begin with one). */
function failing(times: number): D1Database {
  return new Proxy(env.DB, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key === "batch") {
        return async (list: D1PreparedStatement[]) => {
          if (times-- > 0) throw new Error("D1_ERROR: storage is not available");
          return target.batch(list);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("the database fails while the owner stops the robot", () => {
  for (const [c, action] of [["stop", "2.2"], ["dock", "2.3"], ["pause", "2.7"], ["stop_wash", "2.31"]] as const) {
    it(`${c} still reaches the robot, and the answer says what may follow`, async () => {
      robot.status = c === "stop_wash" ? 7 : 16;
      const r = await runCommand(failing(NEVER), mcpDeps(robot, clock), c);
      expect(robot.log).toEqual([`action ${action} []`]);
      expect(r.ok).toBe(true);
      expect(r.detail).toContain("could not save this stop");
      expect(r.detail).not.toContain("D1_ERROR");
    });
  }

  /** The login is read from the database before any command. */
  const loginFrom = (db: D1Database) => Object.assign(robot, { prepare: async () => void (await getSetting(db, "session")) });

  for (const [c, action] of [["stop", "2.2"], ["dock", "2.3"], ["pause", "2.7"], ["stop_wash", "2.31"]] as const) {
    it(`at the login, before ${c} could go out: it is read once more`, async () => {
      robot.status = c === "stop_wash" ? 7 : 16;
      loginFrom(failingDb("settings"));
      expect(await command(c)).toMatchObject({ ok: true });
      expect(robot.log).toEqual([`action ${action} []`]);
    });
  }

  it("and the login cannot be read at all: the error says that nothing was sent, and what to do instead", async () => {
    robot.status = 16;
    loginFrom(failingDb("settings", { times: NEVER }));
    await expect(command("dock")).rejects.toThrow('D1_ERROR: storage is not available. The command "to the dock" was not sent: use the button on the robot or the Mi Home app.');
    await expect(command("locate")).rejects.toThrow(/^D1_ERROR: storage is not available$/);
    expect(robot.log).toEqual([]);
  });

  it("for a moment only: the stop is saved after it was sent, and nothing more is said", async () => {
    robot.ignoreStarts = 2;
    await start({ mode: "wet" });
    const sent = starts().length;
    const r = await runCommand(failing(1), mcpDeps(robot, clock), "stop");
    expect(r.detail).not.toContain("could not save");
    expect(await pendingStart()).toBeNull();
    clock.advance(4 * MIN);
    await tick();
    expect(starts()).toHaveLength(sent);
  });
});

describe("the database fails and the cloud does not answer the stop either", () => {
  for (const [c, action] of [["stop", "2.2"], ["dock", "2.3"], ["pause", "2.7"], ["stop_wash", "2.31"]] as const) {
    it(`${c}: saving it is tried again, and the start that waited is not sent`, async () => {
      robot.ignoreStarts = 2;
      await start({ mode: "wet" });
      const sent = starts().length;
      if (c === "stop_wash") robot.status = 7;
      robot.unclearActions.set(action, "throw");
      const error = await runCommand(failing(1), mcpDeps(robot, clock), c).catch((e: Error) => e.message);
      expect(error).toContain("did not answer");
      expect(error).not.toContain("could not save");
      expect(await pendingStart()).toBeNull();
      robot.status = 9;
      clock.advance(4 * MIN);
      await tick();
      expect(starts()).toHaveLength(sent);
    });

    it(`${c}: when that fails too, the error says what may follow`, async () => {
      if (c === "stop_wash") robot.status = 7;
      robot.unclearActions.set(action, "throw");
      await expect(runCommand(failing(NEVER), mcpDeps(robot, clock), c)).rejects.toThrow(/did not answer in 15 s\..*could not save this stop/);
    });
  }
});

describe("the automation is turned off", () => {
  const off = () => saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"], enabled: false }, clock.t);

  it("while its dry clean waits to be repeated: it is not sent again, and the history says so once", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.ignoreStarts = 2;
    await tick();
    expect(await slot()).toBe("dry_accepted");
    const sent = starts().length;
    await off();
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(starts()).toHaveLength(sent);
    expect(await pendingStart()).toBeNull();
    expect((await events()).filter((e) => e.message.includes("The automation was turned off"))).toHaveLength(1);
    expect(robot.mode).toBe(3);
  });

  it("while its dry clean is being checked: no second command, and the first one is followed up", async () => {
    for (const wakes of [false, true]) {
      await resetDb();
      robot = new FakeRobot();
      clock = new Clock(AT_10 - 30 * MIN);
      await schedule();
      await ticksUntil(robot, clock, AT_10 + 5 * MIN);
      robot.ignoreStarts = 1;
      await tick({ sleep: during(20_000, off) });
      expect(starts()).toEqual(["action 2.1 []"]);
      expect(await slot()).toBe("dry_accepted");
      if (wakes) robot.status = 4;
      clock.advance(5 * MIN);
      await ticksUntil(robot, clock, AT_10 + 60 * MIN);
      expect(starts()).toHaveLength(1);
      expect((await events()).filter((e) => e.kind.startsWith("start_")).map((e) => e.message)).toEqual([
        wakes
          ? "The robot did start after all (dry clean instead of the clean at 10:00): vacuuming."
          : "The automation was turned off, so the program will not send this start again (dry clean instead of the clean at 10:00).",
      ]);
    }
  });

  it("while its dry clean is being checked: what is kept about that start does not promise to repeat it", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.ignoreStarts = 1;
    await tick({ sleep: during(20_000, off) });
    const { detail } = (await env.DB.prepare("SELECT detail FROM slots").first<{ detail: string }>())!;
    expect(detail).toContain("the robot has not moved yet");
    expect(detail).toMatch(/The Worker will check again\.$/);
  });

  it("while its dry clean is repeated, and on again before the next check: what was called off stays off", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.ignoreStarts = 2;
    await tick();
    const sent = starts().length;
    robot.mode = 3; // the repeat writes the mode first
    const setProps = robot.setProps.bind(robot);
    robot.setProps = async (props) => {
      robot.setProps = setProps;
      await off();
      return setProps(props);
    };
    clock.advance(5 * MIN);
    await tick();
    expect((await events()).at(-1)!.message).toContain("The start will not be sent again");
    await schedule();
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(starts()).toHaveLength(sent);
    expect((await events()).filter((e) => e.kind.startsWith("start_"))).toHaveLength(1);
  });

  it("while its dry clean waits to be repeated, and on again before the next check: it is not sent again", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.ignoreStarts = 2;
    await tick();
    const sent = starts().length;
    await saveAutoDry(env.DB, mcpDeps(robot, clock), { enabled: false });
    clock.advance(MIN);
    await saveAutoDry(env.DB, mcpDeps(robot, clock), { enabled: true });
    clock.advance(4 * MIN);
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(starts()).toHaveLength(sent);
    expect(await pendingStart()).toBeNull();
    expect((await events()).filter((e) => e.message.includes("The automation was turned off"))).toHaveLength(1);
  });

  /** Pressed twice: on again, but for the next scheduled clean. */
  const offAndOn = async () => {
    await saveAutoDry(env.DB, mcpDeps(robot, clock), { enabled: false });
    clock.t += 1000;
    await saveAutoDry(env.DB, mcpDeps(robot, clock), { enabled: true });
  };

  it("and on again while its dry clean is being checked or repeated: no other command goes out", async () => {
    for (const phase of ["first", "repeat"]) {
      await resetDb();
      robot = new FakeRobot();
      clock = new Clock(AT_10 - 30 * MIN);
      await schedule();
      await ticksUntil(robot, clock, AT_10 + 5 * MIN);
      robot.ignoreStarts = phase === "first" ? 1 : 3;
      if (phase === "repeat") {
        await tick();
        clock.advance(5 * MIN);
      }
      const sent = starts().length;
      await tick({ sleep: during(20_000, offAndOn) });
      expect(starts(), phase).toHaveLength(sent + 1);
      clock.advance(5 * MIN);
      await ticksUntil(robot, clock, AT_10 + 60 * MIN);
      expect(starts(), phase).toHaveLength(sent + 1);
      expect(await pendingStart(), phase).toBeNull();
      expect((await events()).filter((e) => e.message.includes("he automation was turned off")).length, phase).toBeGreaterThan(0);
    }
  });

  it("and on again before the first command: nothing is sent", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    const setProps = robot.setProps.bind(robot);
    robot.setProps = async (props) => {
      robot.setProps = setProps;
      await offAndOn();
      return setProps(props);
    };
    await tick();
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(starts()).toEqual([]);
    expect(await slot()).toBe("dry_cancelled");
  });

  it("while another try is promised: the history takes the promise back, and turning it on does not bring it back", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.throwOnce.add("setProps");
    await tick();
    expect((await events()).at(-1)!.message).toContain("will try again in 5 minutes");
    expect(await slot()).toBe("retry");
    await offAndOn();
    expect(await env.DB.prepare("SELECT outcome, detail FROM slots").first()).toEqual({ outcome: "dry_cancelled", detail: "the automation was turned off" });
    expect((await events()).at(-1)!.message).toBe("The automation was turned off, so the program will not try again to start a dry clean instead of the scheduled clean at 10:00.");
    await ticksUntil(robot, clock, AT_10 + 4 * 60 * MIN);
    expect(starts()).toEqual([]);
    expect((await events()).filter((e) => e.message.includes("turned off"))).toHaveLength(1);
  });

  it("and the cloud refused both commands: no other try is promised", async () => {
    for (const how of [() => saveAutoDry(env.DB, mcpDeps(robot, clock), { enabled: false }), offAndOn]) {
      await resetDb();
      robot = new FakeRobot();
      clock = new Clock(AT_10 - 30 * MIN);
      await schedule();
      await ticksUntil(robot, clock, AT_10 + 5 * MIN);
      robot.refuseActions.add("2.1").add("2.4");
      const action = robot.action.bind(robot);
      robot.action = async (siid, aiid, input) => {
        const answer = await action(siid, aiid, input);
        if (aiid === 4) await how();
        return answer;
      };
      await tick();
      expect(starts()).toHaveLength(2);
      expect(await slot()).toBe("dry_cancelled");
      expect((await events()).at(-1)!.message).toMatch(/could not be started: .* The program will not try again: the automation was turned off\.$/);
      await ticksUntil(robot, clock, AT_10 + 60 * MIN);
      expect(starts()).toHaveLength(2);
    }
  });

  it("another setting saved while another try waits, or a save the database half fails: the try goes on, the switch counts as saved", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.throwOnce.add("setProps");
    await tick();
    await saveAutoDry(env.DB, mcpDeps(robot, clock), { suction: "max" });
    expect(await slot()).toBe("retry");
    expect((await saveAutoDry(failing(1), mcpDeps(robot, clock), { enabled: false })).config.enabled).toBe(false);
    expect(await slot()).toBe("retry");
    await saveAutoDry(env.DB, mcpDeps(robot, clock), { enabled: false });
    expect(await slot()).toBe("dry_cancelled");
  });

  it("while its dry clean is repeated: no second command either", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.ignoreStarts = 9;
    await tick();
    const sent = starts().length;
    clock.advance(5 * MIN);
    await tick({ sleep: during(20_000, off) });
    expect(starts()).toHaveLength(sent + 1);
  });

  it("before the first command: nothing is sent, and the history gives the true reason", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    const setProps = robot.setProps.bind(robot);
    robot.setProps = async (props) => {
      robot.setProps = setProps;
      await off();
      return setProps(props);
    };
    await tick();
    expect(starts()).toEqual([]);
    expect(await slot()).toBe("dry_cancelled");
    const told = (await events()).at(-1)!.message;
    expect(told).toContain("the automation was turned off");
    expect(told).not.toContain("stop command");
  });

  it("and then an error of the cloud: the history does not promise another try", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.setProps = async () => {
      await off();
      throw new Error("no answer");
    };
    await tick();
    expect(await slot()).toBe("dry_cancelled");
    expect((await events()).at(-1)!.message).not.toContain("will try again");
  });

  it("and the cloud refused the first command: no second one, and no other try is promised", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.refuseActions.add("2.1");
    const action = robot.action.bind(robot);
    robot.action = async (siid, aiid, input) => {
      if (aiid === 1) await off();
      return action(siid, aiid, input);
    };
    await tick();
    expect(starts()).toEqual(["action 2.1 []"]);
    expect(await slot()).toBe("dry_cancelled");
  });

  it("while a start of the owner is being checked: its second command still goes out", async () => {
    await schedule();
    robot.ignoreStarts = 1;
    expect((await start({ mode: "dry" }, { sleep: during(5000, off) })).result).toBe("started");
    expect(starts()).toHaveLength(2);
  });

  it("after one repeat: the second one is not sent either", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.ignoreStarts = 9;
    await tick();
    clock.advance(5 * MIN);
    await tick();
    const sent = starts().length;
    await off();
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(starts()).toHaveLength(sent);
  });

  it("a start of the owner is still repeated", async () => {
    await off();
    robot.ignoreStarts = 2;
    await start({ mode: "dry" });
    clock.advance(4 * MIN);
    await tick();
    expect(robot.status).toBe(4);
  });

  it("with its dry clean already on the floor: that is said as before", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.ignoreStarts = 2;
    await tick();
    await off();
    robot.status = 4;
    clock.advance(5 * MIN);
    await tick();
    expect(await kinds()).toContain("start_confirmed");
  });
});

describe("commands that do not stop", () => {
  for (const c of ["resume", "locate"] as const) {
    it(`${c} during a start leaves it alone`, async () => {
      robot.wakeAfterPolls = 3;
      const action = robot.action.bind(robot);
      // "resume" has nothing to resume on the dock.
      robot.action = async (siid, aiid, input) => (siid === 2 && aiid === 8 ? { code: 0 } : action(siid, aiid, input));
      const r = await start({ mode: "wet" }, { sleep: during(7000, () => command(c)) });
      expect(r.result).toBe("started");
      expect(starts()).toHaveLength(1);
    });
  }

  it("resume after a pause that cancelled the start: the robot goes on, and the program sends nothing", async () => {
    const r = await start({ mode: "wet" }, { sleep: during(4000, () => command("pause")) });
    expect(r.result).toBe("cancelled");
    await command("resume");
    expect(robot.status).toBe(16);
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, clock.t + 20 * MIN);
    expect(starts()).toHaveLength(1);
  });
});

describe("one start at a time", () => {
  it("a new start right after a stop goes out while the stopped one is still finishing, and is not mixed up with it", async () => {
    robot.wakeAfterPolls = NEVER;
    let second: Awaited<ReturnType<typeof start>> | undefined;
    const first = await start(
      { mode: "wet" },
      {
        sleep: during(7000, async () => {
          await command();
          robot.wakeAfterPolls = 1;
          second = await start({ mode: "dry" });
        }),
      },
    );
    expect(second!.result).toBe("started");
    expect(first.result).toBe("cancelled"); // although the robot now moves: that is the second start
    expect(robot.log).toEqual(["action 2.1 []", "action 2.2 []", "set 2.4=1", "action 2.1 []"]);
    robot.finish();
    clock.advance(20 * MIN);
    await tick();
    expect(robot.mode).toBe(3);
  });

  it("a stopped start that ends later does not delete what the new one saved", async () => {
    robot.wakeAfterPolls = NEVER;
    await start(
      { mode: "wet" },
      {
        sleep: during(7000, async () => {
          await command();
          await start({ mode: "dry" });
        }),
      },
    );
    expect(await pendingStart()).toMatchObject({ req: { mode: 1 }, attempts: 0 });
    robot.wakeAfterPolls = 1;
    clock.advance(4 * MIN);
    await tick();
    expect(robot.status).toBe(4); // the new start is followed up
  });

  it("another start in the last seconds of a slow check waits too", async () => {
    robot.wakeAfterPolls = NEVER;
    let second: Awaited<ReturnType<typeof start>> | undefined;
    const t0 = clock.t;
    // The looks take 4 seconds each, so the check ends later than its 25 seconds.
    const sleep = async (ms: number) => {
      clock.t += ms + 4000;
      if (clock.t - t0 > 26_000) second ??= await startCleaning(env.DB, mcpDeps(robot, new Clock(clock.t)), { mode: "wet" });
    };
    await start({ mode: "dry" }, { sleep });
    expect(second).toMatchObject({ result: "busy" });
  });

  it("a start that took too long does not end the next one when it finishes at last", async () => {
    expect(await claimStart(env.DB, { id: "slow", untilMs: 1000 }, 0)).toBe(true);
    expect(await claimStart(env.DB, { id: "next", untilMs: 9000 }, 2000)).toBe(true);
    await releaseStart(env.DB, "slow");
    expect(await whyCancelled(env.DB, "next")).toBeNull();
    expect(await claimStart(env.DB, { id: "third", untilMs: 9000 }, 3000)).toBe(false);
  });

  it("the cron does not repeat an older start once a newer one waits", async () => {
    const old = { req: { mode: 3 as const }, requestedMs: clock.t - 5 * MIN, attempts: 0, label: "wet", mark: null };
    await putSetting(env.DB, "pending_start", old, clock.t);
    // Between the tick's look at the saved start and its claim the owner stops, starts again, and that start is saved.
    let armed = true;
    const db = new Proxy(env.DB, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value;
        return (sql: string) => {
          const st = target.prepare(sql);
          if (!sql.includes("'start_in_progress', ?, ?") || !armed) return st;
          armed = false;
          return {
            bind: (...args: unknown[]) => ({
              run: async () => {
                await putSetting(env.DB, "pending_start", { ...old, req: { mode: 1 }, requestedMs: clock.t }, clock.t);
                return st.bind(...args).run();
              },
            }),
          };
        };
      },
    });
    await runTick(db, tickDeps(robot, clock));
    expect(armed).toBe(false);
    expect(starts()).toEqual([]);
    expect(await pendingStart()).toMatchObject({ req: { mode: 1 }, requestedMs: clock.t });
  });

  it("a start that is refused because the dock is busy with the first one: that one is still followed up", async () => {
    robot.startSteps = [{ status: 7 }]; // washes the mop first
    expect(await start({ mode: "wet" })).toMatchObject({ result: "accepted" });
    const waits = await pendingStart();
    expect(await start({ mode: "wet" })).toMatchObject({ result: "busy" });
    expect(await pendingStart()).toEqual(waits);
    robot.status = 9; // the washing is over, and the robot never sets off
    clock.advance(5 * MIN);
    await tick();
    expect(await kinds()).toContain("start_unclear");
  });

  it("the same for the automatic dry clean", async () => {
    await schedule();
    robot.ignoreStarts = 2;
    await ticksUntil(robot, clock, AT_10 + 10 * MIN);
    robot.status = 5; // the start left it paused, without moving
    expect(await start({ mode: "dry" })).toMatchObject({ result: "busy" });
    await tick();
    expect(robot.status).toBe(4);
  });

  it("the refusal says so when the program may still send the first one again: it may be another clean than the one asked for now", async () => {
    robot.ignoreStarts = 2;
    await start({ mode: "wet" });
    robot.status = 5;
    expect((await start({ mode: "dry" })).detail).toBe('The robot is already busy: paused. Stop it first or wait until it finishes. The program may still send the start before this one again (vacuum and mop, the whole home): say "stop" if you do not want that.');
    await command("dock");
    robot.status = 5;
    expect((await start({ mode: "dry" })).detail).toBe("The robot is already busy: paused. Stop it first or wait until it finishes.");
  });

  it("two starts at once: only the first is sent, the second says why", async () => {
    robot.wakeAfterPolls = 3;
    let second: Awaited<ReturnType<typeof start>> | undefined;
    const first = await start({ mode: "wet", rooms: ["id 5"] }, { sleep: during(3000, async () => (second = await start({ mode: "wet", rooms: ["id 7"] }))) });
    expect(first.result).toBe("started");
    expect(second!.result).toBe("busy");
    expect(second!.detail).toContain("another start is being sent");
    expect(starts()).toEqual(['action 2.16 ["5"]']);
  });

  it("the automatic dry clean does not start from a pause that came after the program had looked", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    const read = robot.getProps.bind(robot);
    robot.getProps = async (props) => {
      if (await startWaits(env.DB, clock.t)) robot.status = 5; // the owner's own clean, paused at the robot
      return read(props);
    };
    await tick();
    expect(starts()).toEqual([]);
    expect(await slot()).toBe("retry");
  });

  it("the cron sends no dry clean over a clean that is being started", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.wakeAfterPolls = 8;
    await start({ mode: "wet", rooms: ["id 5"] }, { sleep: during(4000, () => tick()) });
    expect(starts().every((l) => l.startsWith("action 2.16"))).toBe(true);
    expect(robot.mode).toBe(3);
  });

  it("the cron does not put the mode back while the next dry clean starts, but does after it", async () => {
    await start({ mode: "dry" });
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    robot.finish();
    robot.wakeAfterPolls = 4;
    robot.log = [];
    clock.advance(2 * MIN);
    await start({ mode: "dry" }, { sleep: during(4000, () => tick()) });
    expect(robot.log).toEqual(["action 2.1 []"]);
    robot.finish();
    await ticksUntil(robot, clock, clock.t + 20 * MIN);
    expect(robot.mode).toBe(3);
  });

  it("a dry clean asked for while the cron puts the mode back does not lose the mode of the owner", async () => {
    await start({ mode: "dry" });
    await ticksUntil(robot, clock, clock.t + 5 * MIN);
    robot.finish();
    const setProps = robot.setProps.bind(robot);
    let second: Awaited<ReturnType<typeof start>> | undefined;
    robot.setProps = async (props) => {
      robot.setProps = setProps;
      const res = await setProps(props); // the robot has taken it, the answer is on its way
      second = await start({ mode: "dry" });
      return res;
    };
    await tick();
    expect(second).toMatchObject({ result: "busy", detail: expect.stringContaining("putting settings back") });
    expect(robot.mode).toBe(3);
    expect((await start({ mode: "dry" })).result).toBe("started"); // right after it
    robot.finish();
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, clock.t + 60 * MIN);
    expect(robot.mode).toBe(3);
    expect(await getSetting(env.DB, "pending_restore")).toBeNull();
  });

  it("putting the mode back is no start: nothing says that one waits, and the mop can be washed", async () => {
    await start({ mode: "dry" });
    await ticksUntil(robot, clock, clock.t + 5 * MIN);
    robot.finish();
    const setProps = robot.setProps.bind(robot);
    let waits: boolean | undefined;
    let wash: Awaited<ReturnType<typeof command>> | undefined;
    robot.setProps = async (props) => {
      waits = await startWaits(env.DB, clock.t);
      wash = await command("wash_mop");
      return setProps(props);
    };
    await tick();
    expect(waits).toBe(false);
    expect(wash!.ok).toBe(true);
    expect(robot.mode).toBe(3);
  });

  it("a stop and a new dry clean while the cron puts the mode back: the new note stays", async () => {
    await start({ mode: "dry" });
    await ticksUntil(robot, clock, clock.t + 5 * MIN);
    robot.finish();
    const setProps = robot.setProps.bind(robot);
    robot.setProps = async (props) => {
      robot.setProps = setProps;
      const res = await setProps(props);
      await command();
      expect((await start({ mode: "dry" })).result).toBe("started");
      return res;
    };
    await tick();
    expect(await getSetting(env.DB, "pending_restore")).toMatchObject({ mode: 3, setMode: 1 });
    robot.finish();
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, clock.t + 60 * MIN);
    expect(robot.mode).toBe(3);
  });

  // A clean in the same mode changes nothing in the row of the old mode: only the robot shows it. As long as the robot has not set off,
  // or when a stop came at once, the robot looks free: then only what is saved shows it.
  for (const [what, mode, code, ending] of [
    ["began, in another mode", "mop_only", 2, "runs"],
    ["began, in the same mode", "dry", 1, "runs"],
    ["was sent, in another mode", "mop_only", 2, "waits"],
    ["was sent, in the same mode", "dry", 1, "waits"],
    ["was sent and stopped, in another mode", "mop_only", 2, "stopped"],
  ] as const) {
    it(`the cron does not put the mode back over a clean that ${what}, just before it`, async () => {
      await start({ mode: "dry" });
      await ticksUntil(robot, clock, clock.t + 5 * MIN);
      robot.finish();
      clock.advance(5 * MIN);
      // The cron has read what there is to put back, and that the robot is free; then the owner's next clean starts.
      robot.wakeAfterPolls = ending === "runs" ? 1 : NEVER;
      const next = async () => {
        expect((await start({ mode })).result).toBe(ending === "runs" ? "started" : "accepted");
        if (ending === "stopped") await command();
      };
      await runTick(dbWith("VALUES ('start_in_progress'", next), tickDeps(robot, clock));
      expect(robot.mode).toBe(code);
      expect(await getSetting(env.DB, "pending_restore")).toMatchObject({ mode: 3, setMode: code });
      robot.wake();
      clock.advance(5 * MIN);
      await tick();
      robot.finish();
      clock.advance(5 * MIN);
      await ticksUntil(robot, clock, clock.t + 60 * MIN);
      expect(robot.mode).toBe(3);
    });
  }

  /** A mode to put back, and a robot that shows something else at the second look of the check, just before that. */
  async function atSecondLook(change: () => void) {
    await putSetting(env.DB, "pending_restore", { mode: 3, setMode: 1, suction: null, setSuction: null, sinceMs: clock.t - 20 * MIN, failures: 0 }, clock.t);
    robot.mode = 1;
    const getProps = robot.getProps.bind(robot);
    let looks = 0;
    robot.getProps = async (props) => {
      if (++looks === 2) change();
      return getProps(props);
    };
  }

  for (const [what, before, change] of [
    ["the robot cleans", 9, () => (robot.status = 4)],
    ["a status that the program does not know", 9, () => (robot.status = 77)],
    ["the robot sleeps", 9, () => (robot.status = SLEEPING)],
    ["the status does not read", 9, () => robot.failProps.add("2.2")],
    ["an error in the room where the robot stood idle", 1, () => Object.assign(robot, { status: 15, faults: [31] })],
  ] as const) {
    it(`nothing is put back when the second look shows: ${what}`, async () => {
      robot.status = before;
      await atSecondLook(change);
      expect((await tick()).ok).toBe(true);
      expect(robot.log).toEqual([]);
      Object.assign(robot, { status: 9, faults: [] });
      robot.failProps.clear();
      clock.advance(5 * MIN);
      await tick();
      expect(robot.log).toEqual(["set 2.4=3"]);
    });
  }

  it("a mode that the owner chose just before the second look stays", async () => {
    await atSecondLook(() => (robot.mode = 2));
    await tick();
    expect(robot.log).toEqual([]);
    expect(await kinds()).toContain("mode_restore_skipped");
  });

  it("a second look that fails is no error of the check: the dry clean that is due still starts, and the mode goes back later", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    await atSecondLook(() => robot.throwOnce.add("getProps"));
    expect(await tick()).toMatchObject({ ok: true, acted: true });
    expect(await slot()).toBe("dry_started");
    expect(await kinds()).not.toContain("tick_error");
    clock.advance(5 * MIN);
    await tick();
    robot.finish();
    clock.advance(5 * MIN);
    await tick();
    expect(robot.mode).toBe(3);
  });

  it("nor the carpet settings while the next clean that must avoid them starts", async () => {
    await start({ mode: "wet", carpets: "avoid" });
    await ticksUntil(robot, clock, clock.t + 20 * MIN);
    robot.finish();
    robot.wakeAfterPolls = 4;
    clock.advance(2 * MIN);
    await start({ mode: "wet", carpets: "avoid" }, { sleep: during(1000, () => tick()) });
    expect([robot.carpetAvoidance, robot.carpetMethod]).toEqual([true, 1]);
  });

  it("the mop is not washed while a start is being checked", async () => {
    robot.wakeAfterPolls = NEVER;
    let wash: Awaited<ReturnType<typeof command>> | undefined;
    await start({ mode: "wet" }, { sleep: during(1000, async () => (wash = await command("wash_mop"))) });
    expect(wash!.ok).toBe(false);
    expect(robot.log).not.toContain("action 2.19 []");
  });

  /** A start whose run ends in the middle, as when the process is killed: nothing after the first look is done. */
  async function cutOff(): Promise<void> {
    robot.wakeAfterPolls = NEVER;
    let reached = () => {};
    const looking = new Promise<void>((resolve) => (reached = resolve));
    void start({ mode: "wet" }, { sleep: () => (reached(), new Promise(() => {})) });
    await looking;
    robot.wakeAfterPolls = 1;
  }

  it("a run that was cut off holds the next start back for a short time only", async () => {
    await cutOff();
    clock.advance(20_000);
    expect((await start({ mode: "wet" })).result).toBe("busy");
    clock.advance(70_000);
    expect((await start({ mode: "wet" })).result).toBe("started");
  });

  it("a stop clears what a run that was cut off left", async () => {
    await cutOff();
    clock.advance(20_000);
    await command();
    expect((await start({ mode: "wet" })).result).toBe("started");
  });

  it("a stop also ends an automatic dry clean whose run was cut off", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 10 * MIN - 1);
    await env.DB.prepare("INSERT INTO slots (key, at_ms, outcome, detail, decided_ms) VALUES ('2026-12-12T10:00', ?, 'starting', NULL, ?)").bind(AT_10, clock.t).run();
    await putSetting(env.DB, "start_in_progress", { id: "gone", untilMs: clock.t + 160_000 }, clock.t);
    await command();
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(starts()).toEqual([]);
  });

  for (const [what, change] of [["quiet hours have begun", () => (robot.dnd = true)], ["the schedule in the robot itself has changed", () => (robot.schedule = '{"id":[1],"on":[1],"week":[127],"time":[2561]}')]] as const) {
    it(`the automatic dry clean is not repeated once ${what}, a start of the owner is`, async () => {
      for (const own of [false, true]) {
        await resetDb();
        [robot, clock] = [new FakeRobot(), new Clock(AT_10 - 30 * MIN)];
        await schedule();
        await ticksUntil(robot, clock, AT_10 + (own ? 0 : 5) * MIN);
        robot.ignoreStarts = 2;
        if (own) await start({ mode: "dry" });
        else await tick();
        const sent = starts().length;
        change();
        clock.advance(5 * MIN);
        await tick();
        expect(starts().length > sent).toBe(own);
        if (!own) expect((await events()).at(-1)).toEqual({ kind: "start_failed", message: `The robot did not start (dry clean instead of the clean at 10:00), and ${what} since then. It was not started again.` });
      }
    });
  }

  it("the automatic dry clean is repeated in quiet hours that were on at the scheduled time already, as it was started in them", async () => {
    robot.dnd = true;
    await schedule();
    robot.ignoreStarts = 2;
    await ticksUntil(robot, clock, AT_10 + 20 * MIN);
    expect(starts()).toHaveLength(3);
    expect(robot.status).toBe(4);
  });

  it("a room clean is not repeated after the map was rebuilt", async () => {
    robot.ignoreStarts = 2;
    await start({ mode: "wet", rooms: ["id 5"] });
    robot.mapUid = 78;
    robot.log = [];
    clock.advance(4 * MIN);
    await tick();
    expect(robot.log).toEqual([]);
    expect((await events()).at(-1)!.message).toContain("the map has changed since then");
  });
});

describe("what the robot showed before it set off", () => {
  it("a state that the program does not know, seen only between two checks: no automatic clean, for the scheduled one may have run", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10);
    clock.t = AT_10 + 2 * MIN;
    robot.startSteps = [{ status: 99 }];
    await start({ mode: "wet" });
    robot.status = 9;
    const sent = starts().length;
    clock.t = AT_10 + 5 * MIN;
    await ticksUntil(robot, clock, AT_10 + 180 * MIN);
    expect(starts()).toHaveLength(sent);
    expect(await slot()).toBe("skipped");
  });

  it("the same, seen by a second start that is refused because of it: the first one is not sent again", async () => {
    robot.ignoreStarts = 9;
    await start({ mode: "wet" });
    const sent = starts().length;
    robot.status = 99;
    expect(await start({ mode: "wet" })).toMatchObject({ result: "busy" });
    robot.status = 9;
    clock.advance(5 * MIN);
    await tick();
    expect(starts()).toHaveLength(sent);
    expect(await kinds()).toContain("start_unclear");
  });

  it("a state that the program does not know is no doubt any more once it has cleaned, also when it has left the floor since", async () => {
    robot.startSteps = [{ status: 1005 }, { status: 4 }, { status: 9 }]; // it vacuums, though a wet clean was asked for: the program looks on
    const r = await start({ mode: "wet" });
    expect(r).toMatchObject({ result: "started", gone: true });
    expect(await getSetting(env.DB, "odd_seen_ms")).toBeNull(); // else the next scheduled clean would be "not clear"
  });
});

describe("the robot is idle (status 1)", () => {
  it("on the floor after a stopped clean: no automatic clean", async () => {
    await schedule();
    robot.status = 16;
    await ticksUntil(robot, clock, AT_10 - 20 * MIN);
    robot.status = 1;
    await ticksUntil(robot, clock, AT_10 + 20 * MIN);
    expect(robot.log).toEqual([]);
  });

  it("on the dock, as the history shows: the automatic clean starts", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 - 10 * MIN);
    robot.status = 1;
    robot.faults = [210030]; // no water is the very case it is for
    await ticksUntil(robot, clock, AT_10 + 10 * MIN);
    expect(await slot()).toBe("dry_started");
  });

  it("with another fault now or since the scheduled time: it may be stuck on the floor, so no automatic clean", async () => {
    for (const stillThere of [true, false]) {
      await resetDb();
      robot = new FakeRobot();
      clock = new Clock(AT_10 - 30 * MIN);
      await schedule();
      await ticksUntil(robot, clock, AT_10);
      robot.status = 1; // drove off at 10:00 and got stuck before the 10:05 check
      robot.faults = [210009];
      await ticksUntil(robot, clock, AT_10 + 5 * MIN);
      if (!stillThere) robot.faults = [];
      await ticksUntil(robot, clock, AT_10 + 180 * MIN);
      expect(robot.log).toEqual([]);
      expect(await slot()).toBe("skipped");
      expect((await events()).at(-1)!.message).toContain("it is not clear whether it is on the dock");
    }
  });
});

describe("the start command is out, and the database fails while the result is saved", () => {
  const SAVE = "INSERT INTO settings (key, value, updated_ms) SELECT ?"; // "pending_start"
  const RELEASE = "DELETE FROM settings WHERE key = 'start_in_progress' AND json_extract";
  const startWith = (db: D1Database) => startCleaning(db, mcpDeps(robot, clock), { mode: "dry" });

  for (const after of [false, true]) {
    it(`once (${after ? "the answer" : "the question"} is lost): the start stays under watch`, async () => {
      robot.ignoreStarts = 2;
      expect(await startWith(failingDb(SAVE, { after }))).toMatchObject({ result: "accepted" });
      expect(await pendingStart()).toMatchObject({ req: { mode: 1 } });
      clock.advance(5 * MIN);
      await tick();
      expect(robot.status).toBe(4);
    });
  }

  it("again and again: the answer tells what the robot did, and that nobody may follow it up", async () => {
    robot.ignoreStarts = 2;
    const r = await startWith(failingDb(SAVE, { times: NEVER }));
    expect(r.result).toBe("accepted");
    expect(r.detail).toContain("the program may not check this start again");
    expect(await pendingStart()).toBeNull();
  });

  it("the automatic dry clean that the robot did not take: it is sent again, however long the database is away", async () => {
    for (const times of [1, 2, 3, 4, 6, 12]) {
      await resetDb();
      [robot, clock] = [new FakeRobot(), new Clock(AT_10 - 30 * MIN)];
      await schedule();
      await ticksUntil(robot, clock, AT_10 + 5 * MIN);
      robot.ignoreStarts = 2;
      let left = -1;
      const away = hookedDb(async (ask, sql) => {
        if (left < 0 && sql.startsWith(SAVE)) left = times;
        if (left <= 0) return ask();
        left--;
        throw new Error("D1_ERROR: storage is not available");
      });
      await runTick(away, tickDeps(robot, clock)).catch(() => {}); // away for longer than the check
      expect(robot.status, String(times)).toBe(9);
      clock.advance(5 * MIN);
      await ticksUntil(robot, clock, clock.t + 10 * MIN);
      expect(robot.status, String(times)).toBe(4);
    }
  });

  it("the result is saved, and only the question after it fails: one saved start, and no other try beside it", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.ignoreStarts = 2;
    const broken = failingDb("SELECT (SELECT value FROM settings WHERE key = 'config')", { times: NEVER });
    let saved = false;
    const db = hookedDb(async (ask, sql) => {
      if (saved && sql.startsWith("SELECT (SELECT value")) await broken.prepare(sql).first();
      saved ||= sql.startsWith(SAVE);
      return ask();
    });
    await runTick(db, tickDeps(robot, clock));
    expect(await slot()).toBe("dry_accepted");
    expect(await pendingStart()).toMatchObject({ req: { mode: 1 }, attempts: 0 });
  });

  it("the question what goes back after the clean is no reason to hide that the robot cleans", async () => {
    for (const times of [1, NEVER]) {
      await resetDb();
      robot = new FakeRobot();
      const broken = failingDb("SELECT value, updated_ms FROM settings WHERE key = ?", { times });
      const db = { prepare: (q: string) => (robot.status === 4 ? broken : env.DB).prepare(q), batch: env.DB.batch.bind(env.DB) } as D1Database;
      expect(await startWith(db)).toMatchObject({ result: "started", detail: "The robot started: vacuuming.", restore_after_clean: times === 1 ? 'mode "vacuum and mop"' : null });
    }
  });

  it("a robot that cleans has started, whatever becomes of the claim", async () => {
    expect(await startWith(failingDb(RELEASE, { times: NEVER }))).toMatchObject({ result: "started", detail: "The robot started: vacuuming." });
  });

  it("the automatic dry clean at the last check: no message that it failed, while it cleans", async () => {
    for (const sql of [RELEASE, "SELECT (SELECT value FROM settings WHERE key = 'config')"]) {
      await resetDb();
      [robot, clock] = [new FakeRobot(), new Clock(AT_10 - 30 * MIN)];
      await schedule();
      robot.battery = 10; // waits for the last check
      await ticksUntil(robot, clock, AT_10 + 170 * MIN);
      clock.t = AT_10 + 176 * MIN;
      const broken = failingDb(sql);
      // Only once the robot cleans: before that nothing is out yet.
      const db = { prepare: (q: string) => (robot.status === 4 ? broken : env.DB).prepare(q), batch: env.DB.batch.bind(env.DB) } as D1Database;
      await runTick(db, tickDeps(robot, clock));
      expect(robot.status).toBe(4);
      expect((await events()).at(-1)!.message).toContain("A dry clean of the whole home was started.");
      expect(await slot()).toBe("dry_started");
    }
  });
});

describe("the cloud does not answer a start command", () => {
  for (const answer of [-704083036, "throw"] as const) {
    it(`${answer}: the program looks at the robot before it sends anything else`, async () => {
      for (const a of ["2.1", "2.4", "2.16"]) robot.unclearActions.set(a, answer);
      const r = await start({ mode: "dry" });
      expect(r.result).toBe("started");
      expect(starts()).toHaveLength(1);
    });
  }

  it("and the robot has not moved by the end of the check: said as it is, not as a refusal", async () => {
    robot.unclearActions.set("2.1", "throw");
    robot.wakeAfterPolls = 9; // sets off later
    const r = await start({ mode: "wet" });
    expect(r.result).toBe("failed");
    expect(r.detail).toContain("It is not clear whether the command arrived");
  });

  it("because the login has expired: then the command never reached the robot, and the answer does not say to watch it", async () => {
    const act = robot.action.bind(robot);
    robot.action = async (siid, aiid, input) => {
      if (aiid === 1 || aiid === 4) throw new AuthError(401, "expired");
      return act(siid, aiid, input);
    };
    const r = await start({ mode: "dry" });
    expect(r.result).toBe("failed");
    expect(r.detail).toContain("The robot did not accept the command");
  });

  describe("and the database fails at the question whether a stop came, right before the second command:", () => {
    /** Two questions are asked at this moment: after the last look without a reaction (the wait goes on without an answer) and before the second command. */
    const run = (fails: (asked: number) => boolean, after: "stopped" | null = null, lookedMs = 15_000) => {
      const questions = { since: clock.t + lookedMs, asked: 0 }; // the first command gets 60 % of the 25 seconds
      const cancelled = async () => {
        if (!starts().length || clock.t < questions.since) return null;
        if (fails(++questions.asked)) throw new Error("D1_ERROR");
        return questions.asked > 2 ? after : null;
      };
      return startClean(robot, { mode: 1 }, { timeoutMs: 25_000, pollMs: 5_000, now: clock.now, sleep: clock.sleep, cancelled });
    };
    const askedBeforeTheSecond = (n: number) => n === 2;

    it("the robot sets off after the first one: started, without a second command", async () => {
      robot.wakeAfterPolls = 4;
      const r = await run(askedBeforeTheSecond);
      expect(r).toMatchObject({ outcome: "started", sent: true, progress: "running" });
      expect(r.steps).toContain("no second command: the database did not answer, so a stop may have come meanwhile");
      expect(starts()).toEqual(["action 2.1 []"]);
    });

    it("the robot does not move: the start was accepted and stays under watch", async () => {
      robot.ignoreStarts = 9;
      expect(await run(askedBeforeTheSecond)).toMatchObject({ outcome: "accepted", sent: true, progress: "none" });
      expect(starts()).toHaveLength(1);
    });

    it("a stop had come: the next question finds it", async () => {
      robot.ignoreStarts = 9;
      expect(await run(askedBeforeTheSecond, "stopped")).toMatchObject({ outcome: "cancelled", sent: true });
      expect(starts()).toHaveLength(1);
    });

    it("the first one was refused: nothing can run, so the error is told", async () => {
      robot.refuseActions.add("2.1");
      await expect(run(() => true, null, 0)).rejects.toThrow("D1_ERROR"); // a refused command is not looked after
      expect(starts()).toHaveLength(1);
    });
  });

  it("only the second one got no answer: the first was accepted, so the start stays under watch", async () => {
    robot.ignoreStarts = 2;
    robot.unclearActions.set("2.4", "throw");
    const r = await start({ mode: "dry" });
    expect(starts()).toEqual(["action 2.1 []", "action 2.4 []"]);
    expect(r.result).toBe("accepted");
    expect(r.detail).toContain("The command was accepted, but the robot has not moved yet");
    expect(await pendingStart()).not.toBeNull();
  });

  it("but the robot reacted and then reported a fault: it got the command, so the automation does not try again", async () => {
    await schedule();
    await ticksUntil(robot, clock, AT_10 + 5 * MIN);
    robot.unclearActions.set("2.1", "throw");
    robot.startSteps = [{ status: 1005 }, { status: 15, faults: [210009] }];
    await tick();
    expect(await slot()).toBe("dry_failed");
    clock.advance(5 * MIN);
    await ticksUntil(robot, clock, AT_10 + 60 * MIN);
    expect(starts()).toHaveLength(1);
  });
});
