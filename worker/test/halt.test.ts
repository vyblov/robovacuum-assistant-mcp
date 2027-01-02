// After stop, pause and "to the dock" the program looks at the robot, says what it did, and sends a command that the
// robot seems to have missed once more.
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Command, defaultDeps, type Deps, runCommand, startCleaning } from "../src/actions.ts";
import { judgeHalt } from "../src/halt.ts";
import { cancelStart, claimStart, forgetRobot, getSetting, putSetting } from "../src/store.ts";
import { Clock, events, failingDb, FakeRobot, hookedDb, mcpDeps, resetDb } from "./helpers.ts";

const T0 = Date.UTC(2026, 11, 12, 7, 30);
const MIN = 60_000;
const SENT = { stop: "action 2.2 []", dock: "action 2.3 []", pause: "action 2.7 []" } as const;
type Halting = keyof typeof SENT;

let robot: FakeRobot;
let clock: Clock;

beforeEach(async () => {
  await resetDb();
  robot = new FakeRobot();
  clock = new Clock(T0);
});

const command = (c: Command = "stop", over: Partial<Deps> = {}) => runCommand(env.DB, mcpDeps(robot, clock, over), c);
const start = (args: Parameters<typeof startCleaning>[2]) => startCleaning(env.DB, mcpDeps(robot, clock), args);
const stops = () => robot.log.filter((l) => l === SENT.stop);
/** A start that the cloud took, and the robot has not moved yet. */
const startWaits = () => putSetting(env.DB, "pending_start", { req: { mode: 1 }, requestedMs: clock.t, attempts: 0, label: "dry", mark: null }, clock.t);

/** A `sleep` that runs `fn` once, at the first moment that is `afterMs` from now or later. */
function at(afterMs: number, fn: () => unknown) {
  const due = clock.t + afterMs;
  let done = false;
  return async (ms: number) => {
    clock.t += ms;
    if (done || clock.t < due) return;
    done = true;
    await fn();
  };
}

describe("after stop, pause and dock the program looks whether the robot obeys", () => {
  for (const [c, status] of [["stop", 2], ["dock", 6], ["pause", 5]] as const) {
    it(`${c}: obeyed, and said at the first look`, async () => {
      robot.status = 16;
      const r = await command(c);
      expect(r).toMatchObject({ ok: true, obeyed: true, status });
      expect(clock.t - T0).toBe(5000);
      expect(robot.log).toEqual([SENT[c]]);
      expect([...robot.asked]).toEqual(["2.2"]); // nothing but the status
      expect(await events()).toEqual([]);
    });

    it(`${c}: never obeyed. ${c === "pause" ? "It is not sent twice" : "It is sent once more"}, and the answer does not call it done`, async () => {
      robot.status = 16;
      robot.ignoreHalts = 9;
      const r = await command(c);
      expect(r).toMatchObject({ ok: false, obeyed: false, status: 16 });
      expect(r.detail).toMatch(/but the robot is still cleaning \(now: vacuuming and mopping\).*say ".*" again, or press the button on the robot/);
      expect(clock.t - T0).toBe(15_000);
      expect(robot.log).toEqual(c === "pause" ? [SENT[c]] : [SENT[c], SENT[c]]);
      expect((await events()).map((e) => e.kind)).toEqual(c === "pause" ? [] : ["stop_repeated"]);
    });
  }

  it("the second stop goes out after 10 seconds, and then the robot obeys", async () => {
    robot.status = 4;
    robot.ignoreHalts = 1;
    const sentMs: number[] = [];
    const action = robot.action.bind(robot);
    robot.action = async (...a) => (sentMs.push(clock.t - T0), action(...a));
    const r = await command();
    expect(sentMs).toEqual([0, 10_000]);
    expect(r).toMatchObject({ ok: true, obeyed: true, status: 2, detail: 'The command "stop the clean" was accepted. The robot was still cleaning, so the program sent "stop the clean" once more, and the robot is not moving (now: charging).' });
    expect(await events()).toEqual([{ kind: "stop_repeated", message: 'The robot was still cleaning after the command "stop the clean", so the program sent it once more. Now: charging.' }]);
  });

  it("a robot that still shows its old status at 5 seconds, and the new one at 10: nothing is sent twice", async () => {
    for (const c of ["stop", "dock", "pause"] as const) {
      await resetDb();
      robot = new FakeRobot();
      robot.status = 4;
      robot.haltLag = 1;
      expect(await command(c)).toMatchObject({ ok: true, obeyed: true });
      expect(robot.log).toEqual([SENT[c]]);
    }
  });

  it("when nothing can be read, the answer says that, and nothing is sent again", async () => {
    robot.status = 4;
    robot.failProps.add("2.2");
    const r = await command();
    expect(r).toMatchObject({ ok: true, obeyed: null, status: null });
    expect(r.detail).toContain("could not see whether the robot obeyed");
    expect(stops()).toHaveLength(1);
  });

  it("one look that fails is not the end", async () => {
    robot.status = 4;
    robot.throwOnce.add("getProps");
    expect(await command()).toMatchObject({ ok: true, obeyed: true });
  });

  /** Which looks fail: the 1st, 2nd or 3rd, at 5, 10 and 15 s. */
  const blind = (...failing: number[]) => {
    const getProps = robot.getProps.bind(robot);
    let looks = 0;
    robot.getProps = async (props) => {
      if (failing.includes(++looks)) throw new Error("no answer");
      return getProps(props);
    };
  };

  it("the last look fails: that the robot still cleaned at 10 seconds is said, what it did before that is no answer", async () => {
    robot.status = 16;
    robot.ignoreHalts = 9;
    blind(3);
    expect(await command("pause")).toMatchObject({ ok: false, obeyed: false, status: 16 });
    blind(2, 3);
    expect(await command("pause")).toMatchObject({ ok: true, obeyed: null, status: null });
    // Standing still at 10 seconds proves nothing either when a start is on its way.
    robot.status = 9;
    await startWaits();
    blind(3);
    expect(await command("pause")).toMatchObject({ obeyed: null, status: null, starting: true });
  });

  it("only the last look shows that the robot goes on: the stop is sent again, and the answer claims no result", async () => {
    robot.status = 4;
    robot.ignoreHalts = 1;
    blind(1, 2);
    const r = await command();
    expect(stops()).toHaveLength(2);
    expect(r).toMatchObject({ ok: false, obeyed: false, late: true });
    expect(r.detail).toContain('the program has just sent "stop the clean" after it and has not seen the robot since. Look at the robot');
    expect((await events())[0]!.message).not.toContain("Now:");
  });

  it("the cloud gave no confirmation, and the robot obeyed", async () => {
    robot.status = 4;
    robot.unclearActions.set("2.2", -704083036);
    expect(await command()).toMatchObject({ ok: true, obeyed: true, detail: expect.stringContaining("sent without a confirmation, and the robot is not moving") });
  });

  it("a robot that stays where it is has not gone to the dock", async () => {
    robot.status = 5;
    robot.ignoreHalts = 9;
    const r = await command("dock");
    expect(r).toMatchObject({ ok: false, obeyed: false, status: 5 });
    expect(r.detail).toMatch(/has not set off to the dock \(now: paused\)\.$/);
    expect(robot.log).toEqual([SENT.dock]);
    robot.status = 1; // shown on the dock, and by a robot that was stopped on the floor
    expect((await command("dock")).detail).toMatch(/has not set off to the dock \(now: .*\)\. It may be on the dock already\.$/);
  });

  it("refused, or the robot is offline: said at once, without looking", async () => {
    robot.refuseActions.add("2.2");
    expect((await command()).obeyed).toBeUndefined();
    robot.refuseActions.clear();
    robot.unclearActions.set("2.2", -704042011);
    expect(await command()).toMatchObject({ ok: false, detail: expect.stringContaining("the robot is offline") });
    expect(clock.t).toBe(T0);
    expect([...robot.asked]).toEqual([]);
  });

  for (const [what, fail] of [["does not leave", () => Promise.reject(new Error("no network"))], ["is refused", () => ({ code: -704042011 })]] as const) {
    it(`a second stop that ${what} is not told as sent, and the next look sends it`, async () => {
      for (const failures of [1, 2]) {
        await resetDb();
        robot = new FakeRobot();
        robot.status = 4;
        robot.ignoreHalts = 1;
        const sentMs: number[] = [];
        const began = clock.t;
        const action = robot.action.bind(robot);
        robot.action = async (...a) => {
          sentMs.push(clock.t - began);
          return sentMs.length > 1 && sentMs.length <= 1 + failures ? fail() : action(...a);
        };
        const r = await command();
        expect(sentMs).toEqual([0, 10_000, 15_000]);
        expect(r.detail.includes("sent \"stop the clean\"")).toBe(failures === 1);
        expect(await events()).toHaveLength(failures === 1 ? 1 : 0);
        expect(robot.status).toBe(failures === 1 ? 2 : 4);
      }
    });
  }

  it("the database fails during one look: that is no newer command", async () => {
    robot.status = 4;
    robot.haltLag = 1;
    const db = hookedDb(async (ask) => (clock.t === T0 + 5000 ? Promise.reject(new Error("D1_ERROR")) : ask()));
    const r = await runCommand(db, mcpDeps(robot, clock), "stop");
    expect(r).toMatchObject({ ok: true, obeyed: true, status: 2 });
    expect(r.newer).toBeUndefined();
  });

  it("without the database there is no second stop: nobody knows what the owner did since", async () => {
    robot.status = 16;
    robot.ignoreHalts = 9;
    const broken = hookedDb(async () => Promise.reject(new Error("D1_ERROR")));
    expect(await runCommand(broken, mcpDeps(robot, clock), "stop")).toMatchObject({ ok: false, obeyed: false });
    expect(stops()).toHaveLength(1);
    // "Resume" goes out as well.
    robot.status = 5;
    expect(await runCommand(broken, mcpDeps(robot, clock), "resume")).toMatchObject({ ok: true });
    expect(robot.status).toBe(16);
  });

  it("a computer that slept meanwhile sends no stop from before", async () => {
    robot.status = 16;
    robot.ignoreHalts = 1;
    await command("stop", { sleep: async () => clock.advance(60 * MIN) });
    expect(stops()).toHaveLength(1);
  });
});

describe("the dock works after the command", () => {
  it("without a start before it: 'to the dock' is obeyed, and after a stop it is not known what follows", async () => {
    for (const status of [7, 12]) {
      expect(judgeHalt("dock", status)).toBe(true);
      expect([judgeHalt("stop", status), judgeHalt("pause", status)]).toEqual([null, null]);
    }
    expect([judgeHalt("dock", 14), judgeHalt("stop", 14), judgeHalt("pause", 14)]).toEqual([true, true, true]); // drying
  });

  for (const c of ["stop", "dock", "pause"] as const) {
    for (const [status, work] of [[7, "washing the mop on the dock"], [12, "pre-wash"], [14, "drying the mop"]] as const) {
      it(`${c} at ${status} with a start on its way: the robot may still set off, and the answer says so`, async () => {
        await startWaits();
        robot.status = status;
        robot.ignoreHalts = 9;
        const r = await command(c);
        expect(r).toMatchObject({ ok: true, obeyed: null, status });
        expect(r.detail, work).toMatch(/but the dock is still working \(now: .*\), so the robot may still set off\. If it does, say "stop" again\./);
        expect(r.detail.includes('"Stop washing the mop" ends the washing.')).toBe(status !== 14);
        expect(clock.t - T0).toBe(15_000);
      });
    }
  }
});

describe("a start was on its way when the stop came", () => {
  it("standing still does not end the look early, and the answer names that start", async () => {
    for (const c of ["stop", "dock", "pause"] as const) {
      await resetDb();
      clock = new Clock(T0);
      await startWaits();
      const r = await command(c);
      expect(r).toMatchObject({ ok: true, obeyed: true, starting: true });
      expect(r.detail).toContain('A start was on its way before this command. If the robot still sets off, say "stop" again.');
      expect(clock.t - T0).toBe(15_000);
    }
  });

  it("the robot sets off 8 seconds after the stop, and nobody else is there to see it: the stop is sent again", async () => {
    // The run that sent the start was cut off; its claim is still there.
    await putSetting(env.DB, "start_in_progress", { id: "cut off", untilMs: T0 + 85_000 }, T0);
    const r = await command("stop", { sleep: at(8000, () => (robot.status = 4)) });
    expect(stops()).toHaveLength(2);
    expect(robot.status).toBe(2);
    expect(r).toMatchObject({ ok: true, obeyed: true, status: 2 });
    expect(r.detail).toContain('The robot was still cleaning, so the program sent "stop the clean" once more');
  });

  it("a second press of Stop knows about that start too", async () => {
    await startWaits();
    let second: Awaited<ReturnType<typeof command>> | undefined;
    const first = await command("stop", {
      sleep: at(5000, async () => {
        const before = clock.t;
        second = await command();
        expect(clock.t - before).toBe(15_000);
      }),
    });
    expect(second).toMatchObject({ obeyed: true, starting: true });
    expect(first).toMatchObject({ obeyed: null, newer: true });
    clock.advance(MIN);
    expect((await command()).starting).toBeUndefined(); // much later that start is over
  });
});

describe("something newer comes while the program looks", () => {
  for (const [what, go] of [["a start", () => start({ mode: "dry" })], ["'resume'", () => command("resume")]] as const) {
    it(`${what} of the owner is not stopped, and the look ends`, async () => {
      robot.status = 16;
      robot.ignoreHalts = 1;
      const r = await command("stop", {
        sleep: at(5000, async () => {
          robot.status = 9;
          await go();
        }),
      });
      expect([4, 16]).toContain(robot.status);
      expect(r).toMatchObject({ obeyed: null, newer: true, detail: 'The command "stop the clean" was accepted. Another command came after it, so the program did not look any longer whether the robot obeyed this one.' });
      expect(stops()).toHaveLength(1);
    });
  }

  it("a start that is refused, because the robot goes on, does not use up the second stop", async () => {
    robot.status = 4;
    robot.ignoreHalts = 1;
    let second: Awaited<ReturnType<typeof start>> | undefined;
    const r = await command("stop", { sleep: at(3000, async () => (second = await start({ mode: "wet" }))) });
    expect(second!.result).toBe("busy");
    expect(stops()).toHaveLength(2);
    expect(r).toMatchObject({ ok: true, obeyed: true, status: 2 });
  });

  for (const [what, go, says] of [
    ["a start", async () => (await start({ mode: "dry" })).detail, "The clean was not started: the stop is just being sent once more. Try again in a few seconds."],
    ["'resume'", async () => (await command("resume")).detail, 'The stop is just being sent once more. Say "resume" again in a few seconds.'],
  ] as const) {
    it(`${what} while the second stop is on its way waits: the cloud could deliver that stop last`, async () => {
      robot.status = 4;
      robot.ignoreHalts = 1;
      const action = robot.action.bind(robot);
      let said = "";
      robot.action = async (siid, aiid, input) => {
        if (aiid === 2 && stops().length === 1) said = await go();
        return action(siid, aiid, input);
      };
      const r = await command();
      expect(said).toContain(says);
      expect(robot.log).toEqual([SENT.stop, SENT.stop]);
      expect(r).toMatchObject({ ok: true, obeyed: true, status: 2 }); // the refused one does not end the look either
      expect(await command("resume")).toMatchObject({ ok: true });
      expect(robot.status).toBe(16);
    });
  }

  for (const [what, go] of [
    ["a start is getting ready", () => claimStart(env.DB, { id: "new", untilMs: clock.t + MIN }, clock.t)],
    ["one more stop has come", () => cancelStart(env.DB, clock.t, { id: "new", command: "stop" })],
  ] as const) {
    it(`${what} while the robot answers the look at 10 seconds: this stop is not sent again`, async () => {
      robot.status = 4;
      robot.ignoreHalts = 9;
      const getProps = robot.getProps.bind(robot);
      robot.getProps = async (props) => {
        if (clock.t === T0 + 10_000) await go();
        return getProps(props);
      };
      await command();
      expect(stops()).toHaveLength(1);
    });
  }

  it("a login with another robot: that one gets no stop that was meant for the old one", async () => {
    robot.status = 4;
    robot.ignoreHalts = 1;
    await command("stop", { sleep: at(5000, () => forgetRobot(env.DB, clock.t)) });
    expect(stops()).toHaveLength(1);
  });

  it("'resume' long after a pause, and the database fails just then: no old stop follows it", async () => {
    for (const times of [1, 2]) {
      await resetDb();
      [robot, clock] = [new FakeRobot(), new Clock(T0)];
      robot.status = 4;
      await command("pause");
      clock.advance(20 * MIN);
      const r = await runCommand(failingDb("DELETE FROM settings WHERE key = 'halt'", { times }), mcpDeps(robot, clock), "resume");
      expect(r.ok).toBe(true);
      expect(robot.log).toEqual([SENT.pause, "action 2.8 []"]);
    }
  });

  it("'resume' while the program only puts settings back goes out as before", async () => {
    robot.status = 5;
    await putSetting(env.DB, "start_in_progress", { id: "settings", untilMs: T0 + MIN, restore: true }, T0);
    expect(await command("resume")).toMatchObject({ ok: true });
    expect(robot.status).toBe(16);
  });
});

/**
 * Several requests at once, with the real timers of the program but on a clock of its own: it goes on to the next timer
 * only when nobody asks the database any more. `plan`: what begins after how many milliseconds. `around`: in the way of
 * every question to the database. Returns the answers, and when each of them came.
 */
async function atTheSameTime<T>(plan: [number, (db: D1Database, deps: Deps) => Promise<T>][], around: Parameters<typeof hookedDb>[0] = (ask) => ask()): Promise<{ answer: T; ms: number }[]> {
  const turn = setTimeout.bind(globalThis);
  let asking = 0;
  const db = hookedDb((ask, sql) =>
    around(async () => {
      asking++;
      return ask().finally(() => asking--);
    }, sql),
  );
  vi.useFakeTimers({ now: T0, toFake: ["setTimeout", "clearTimeout", "Date"] });
  const deps = { ...defaultDeps(env), client: robot };
  const out: { answer: T; ms: number }[] = [];
  let open = plan.length;
  plan.forEach(([ms, run], i) => setTimeout(() => void run(db, deps).then((answer) => (out[i] = { answer, ms: Date.now() - T0 }), (e) => (out[i] = { answer: e as T, ms: -1 })).finally(() => open--), ms));
  const idle = async () => {
    do await new Promise((done) => turn(done, 0));
    while (asking);
  };
  for (await idle(); open; await idle()) await vi.advanceTimersToNextTimerAsync();
  return out;
}
const now = () => Date.now() - T0;
afterEach(() => void vi.useRealTimers());

describe("with real waiting", () => {
  const stop = (db: D1Database, deps: Deps) => runCommand(db, deps, "stop");
  const slowly = (ms: number) => new Promise((done) => setTimeout(done, ms));

  it("slow answers of the cloud do not add up: the owner hears something after 35 seconds at the latest", async () => {
    // Each call takes 14.9 s, just under the limit of one call (API_TIMEOUT_MS), but for so many quick looks at the beginning.
    for (const quick of [0, 1, 2]) {
      await resetDb();
      robot = new FakeRobot();
      robot.status = 4;
      robot.ignoreHalts = 1;
      const action = robot.action.bind(robot);
      const getProps = robot.getProps.bind(robot);
      let looks = 0;
      let sent = 0;
      robot.action = async (...a) => (sent++, await slowly(14_900), action(...a));
      robot.getProps = async (props) => (await slowly(looks++ < quick ? 300 : 14_900), getProps(props));
      const [r] = await atTheSameTime([[0, stop]]);
      expect(r!.ms, `${quick}`).toBeLessThanOrEqual(35_000);
      // What a quick look saw after 5 seconds is no answer when the next one does not come back in time.
      expect(r!.answer, `${quick}`).toMatchObject(quick === 1 ? { ok: true, obeyed: null } : { ok: false, obeyed: false });
      // A second stop that the answer would cut off is not sent; one that is on its way is told as that.
      expect([sent, r!.answer.late, (await events()).length], `${quick}`).toEqual(quick === 2 ? [2, true, 1] : [1, undefined, 0]);
      vi.useRealTimers();
    }
  });

  it("no answer at all after the stop: said after 20 seconds, and nothing is sent later", async () => {
    robot.status = 4;
    robot.ignoreHalts = 1;
    const getProps = robot.getProps.bind(robot);
    robot.getProps = async (props) => (await slowly(21_000), getProps(props));
    const [r] = await atTheSameTime<unknown>([[0, stop], [60_000, async () => {}]]);
    expect(r).toMatchObject({ ms: 20_000, answer: { obeyed: null, status: null } });
    expect(stops()).toHaveLength(1);
  });

  it("a database that does not answer any more does not keep the answer back", async () => {
    robot.status = 4;
    const [r] = await atTheSameTime([[0, stop]], (ask) => (now() < 4000 ? ask() : new Promise(() => {})));
    expect(r!.answer).toMatchObject({ ok: true, obeyed: true });
    expect(r!.ms).toBeLessThanOrEqual(15_000);
  });

  it("one start and two stops: only the newest looks, so the robot is not asked more often than every 4 seconds", async () => {
    const asked: number[] = [];
    const getProps = robot.getProps.bind(robot);
    robot.getProps = async (props) => (asked.push(now()), getProps(props));
    robot.wakeAfterPolls = 1000;
    const [begun, first, second] = await atTheSameTime<unknown>([[0, (db, deps) => startCleaning(db, deps, { mode: "wet" })], [2000, stop], [6500, stop]]);
    expect(begun!.answer).toMatchObject({ result: "cancelled" });
    expect(first!.answer).toMatchObject({ newer: true });
    expect(second!.answer).toMatchObject({ obeyed: true, starting: true });
    expect(asked).toEqual([0, 11_500, 16_500, 21_500]); // before the start, and then only for the second stop
  });

  it("nor does a start that has seen the robot move and still looks at its mode", async () => {
    const asked: number[] = [];
    const getProps = robot.getProps.bind(robot);
    robot.getProps = async (props) => (asked.push(now()), getProps(props));
    robot.startSteps = [{ status: 4 }]; // it vacuums, though a wet clean was asked for
    const [begun] = await atTheSameTime<unknown>([[0, (db, deps) => startCleaning(db, deps, { mode: "wet" })], [7000, stop]]);
    expect(begun!.answer).toMatchObject({ result: "cancelled" });
    expect(asked.slice(0, 3)).toEqual([0, 5000, 12_000]); // the third one is the look of the stop
  });

  it("'to the dock' 3 seconds after a stop: that one is sent again, and the answer and the history name it", async () => {
    robot.status = 4;
    robot.ignoreHalts = 2;
    const [first, second] = await atTheSameTime([[0, stop], [3000, (db, deps) => runCommand(db, deps, "dock")]]);
    expect(first!.answer).toMatchObject({ newer: true });
    expect(robot.log).toEqual([SENT.stop, SENT.dock, SENT.dock]);
    expect(second!.answer.detail).toContain('so the program sent "to the dock" once more');
    expect(await events()).toEqual([{ kind: "stop_repeated", message: 'The robot was still cleaning after the command "to the dock", so the program sent it once more. Now: going to the dock.' }]);
  });

  it("the program has sent a stop again, and then the owner says 'resume': the history tells of that stop all the same", async () => {
    robot.status = 16;
    robot.ignoreHalts = 1;
    const [first] = await atTheSameTime([[0, stop], [11_500, (db, deps) => runCommand(db, deps, "resume")]]);
    expect(first!.answer).toMatchObject({ newer: true });
    expect(robot.log).toEqual([SENT.stop, SENT.stop, "action 2.8 []"]);
    expect(await events()).toEqual([{ kind: "stop_repeated", message: 'The robot was still cleaning after the command "stop the clean", so the program sent it once more.' }]);
  });

  /** So long a command (by its number) needs to reach the robot, and its answer to come back. */
  function takes(times: Record<number, [number, number]>) {
    const action = robot.action.bind(robot);
    robot.action = async (siid, aiid, input) => {
      const [there, back] = times[aiid] ?? [0, 0];
      if (there) await slowly(there);
      const answer = await action(siid, aiid, input);
      if (back) await slowly(back);
      return answer;
    };
  }

  /** A start that needs 7 s to reach the robot, and its answer 1 s more; `c` comes after 2 s. */
  function overtaken(c: Halting) {
    takes({ 1: [7000, 1000] });
    return atTheSameTime<unknown>([[0, (db, deps) => startCleaning(db, deps, { mode: "wet" })], [2000, (db, deps) => runCommand(db, deps, c)]]);
  }

  for (const [what, go, back, ends] of [
    ["'resume'", (db: D1Database, deps: Deps) => runCommand(db, deps, "resume"), 0, 16],
    ["a start", (db: D1Database, deps: Deps) => startCleaning(db, deps, { mode: "dry" }), 0, 4],
    ["a start that the cloud has not answered yet", (db: D1Database, deps: Deps) => startCleaning(db, deps, { mode: "dry" }), 10_000, 4],
  ] as const) {
    it(`the database fails when the stop comes and is back when the cloud answers it: ${what} given in between is not stopped`, async () => {
      robot.status = 16;
      takes({ 2: [500, 8000], 1: [0, back] });
      await atTheSameTime<unknown>([[0, stop], [3000, go]], (ask) => (now() < 100 ? Promise.reject(new Error("D1_ERROR")) : ask()));
      expect(stops()).toHaveLength(1);
      expect(robot.status).toBe(ends);
    });
  }

  for (const [what, toRobot, lost] of [["after the stop was answered", 7000, false], ["while the stop still looks", 4000, false], ["and its answer is lost", 7000, true]] as const) {
    it(`a stop that overtakes "resume" is sent again: it arrives ${what}`, async () => {
      for (const c of ["stop", "dock", "pause"] as const) {
        await resetDb();
        robot = new FakeRobot();
        robot.status = 5;
        if (lost) robot.unclearActions.set("2.8", "throw");
        takes({ 8: [toRobot, 1000] });
        const [resumed, halted] = await atTheSameTime<unknown>([[0, (db, deps) => runCommand(db, deps, "resume")], [2000, (db, deps) => runCommand(db, deps, c)]]);
        const name = { stop: "stop the clean", dock: "to the dock", pause: "pause" }[c];
        const again = c === "dock" ? "to the dock" : "stop the clean";
        expect(robot.log).toEqual([SENT[c], "action 2.8 []", c === "dock" ? SENT.dock : SENT.stop]);
        const says = `The command "${name}" came while "resume" was on its way to the robot, so the program sent "${again}" after "resume".`;
        expect(resumed!.answer).toMatchObject({ ok: false, newer: true, detail: `${says} If the robot goes on all the same, say "stop" again.` });
        expect(await events()).toEqual([{ kind: "stop_repeated", message: says }]);
        expect(halted!.answer).toMatchObject({ ok: true, obeyed: true });
        if (toRobot === 4000) expect(halted!.answer).toMatchObject({ detail: expect.stringContaining(`"Resume" was on its way, so the program sent "${again}"`) });
        vi.useRealTimers();
      }
    });
  }

  it("a 'resume' that was refused, or went straight to the robot, is followed by no second stop", async () => {
    for (const direct of [false, true]) {
      robot = new FakeRobot();
      robot.status = 5;
      if (direct) (robot as { direct?: boolean }).direct = true;
      else robot.refuseActions.add("2.8");
      takes({ 8: [1000, 1000] });
      await atTheSameTime<unknown>([[0, (db, deps) => runCommand(db, deps, "resume")], [1500, stop]]); // after it had arrived
      expect(stops()).toHaveLength(1);
      vi.useRealTimers();
    }
  });

  it("the start that was overtaken sends the stop again while the stop still looks: the answer to the stop says so", async () => {
    for (const [c, says] of [["stop", 'sent "stop the clean" once more'], ["pause", 'sent "stop the clean" after it']] as [Halting, string][]) {
      await resetDb();
      robot = new FakeRobot();
      const [, halted] = await overtaken(c);
      expect(halted!.answer).toMatchObject({ ok: true, obeyed: true, starting: true, detail: expect.stringContaining(`A start was on its way, so the program ${says}, and the robot is not moving`) });
      expect(robot.log).toEqual([SENT[c], "action 2.1 []", SENT.stop]);
      expect(await getSetting(env.DB, "start_in_progress")).toBeNull();
      vi.useRealTimers();
    }
  });

  it("the stop that the start has sent again is not sent a third time, also when the robot goes on", async () => {
    robot.ignoreHalts = 9;
    const [, halted] = await overtaken("stop");
    expect(robot.log).toEqual([SENT.stop, "action 2.1 []", SENT.stop]);
    expect(halted!.answer).toMatchObject({ ok: false, obeyed: false, status: 16, detail: expect.stringContaining('A start was on its way, so the program sent "stop the clean" once more, but') });
    expect(await events()).toEqual([{ kind: "stop_repeated", message: expect.stringContaining("came while the start was on its way to the robot") }]);
  });

  it("the start could not send the stop again: the look does it", async () => {
    const action = robot.action.bind(robot);
    robot.action = async (...a) => {
      if (a[1] === 2 && stops().length === 1 && now() < 10_000) throw new Error("no network");
      return action(...a);
    };
    const [begun, halted] = await overtaken("stop");
    expect(robot.log).toEqual([SENT.stop, "action 2.1 []", SENT.stop]);
    expect(begun!.answer).toMatchObject({ result: "cancelled", detail: expect.stringContaining("It had been sent already.") });
    expect(halted!.answer).toMatchObject({ ok: true, obeyed: true, detail: expect.stringContaining("The robot was still cleaning, so the program sent") });
  });
});
