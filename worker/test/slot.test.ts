// The rules of the automation, without a robot and without a database. What it does with a robot is in watchdog.test.ts.
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/schedule.ts";
import { closingOf, judge, type SlotDecision, type SlotFacts, type SlotSigns, slotSigns } from "../src/slot.ts";
import type { Observation } from "../src/store.ts";

/** The scheduled clean was missed, and the robot stands on the dock. */
const MISSED: SlotSigns = {
  lastCheck: false,
  job: "no",
  stop: "no",
  otherStart: false,
  timesDoubtful: false,
  watched: "yes",
  docked: "yes",
  quiet: false,
  lowBattery: false,
  water: "there",
  onlyWithoutWater: false,
};

describe("the rules", () => {
  // what is different from MISSED, what an earlier check does, what the last check does
  const rows: [Partial<SlotSigns>, SlotDecision, SlotDecision][] = [
    [{}, "start", "start"],
    [{ docked: "paused" }, "start", "start"],
    [{ job: "robot" }, "robot_worked", "robot_worked"],
    [{ job: "dock" }, "dock_worked", "dock_worked"],
    [{ job: "maybe" }, "wait", "dock_worked"],
    [{ job: "in_gap" }, "worked_in_gap", "worked_in_gap"],
    [{ stop: "command" }, "stop_command", "stop_command"],
    [{ stop: "hand" }, "stopped_by_hand", "stopped_by_hand"],
    [{ otherStart: true }, "wait", "other_start"],
    [{ timesDoubtful: true }, "wait", "times_doubtful"],
    [{ watched: "odd" }, "wait", "unknown_state"],
    [{ watched: "no" }, "wait", "not_watched"],
    [{ quiet: true }, "wait", "quiet_hours"],
    [{ docked: "no" }, "wait", "not_on_dock"],
    [{ lowBattery: true }, "wait", "start"],
    [{ onlyWithoutWater: true, water: "missing" }, "start", "start"],
    [{ onlyWithoutWater: true }, "has_water", "has_water"],
    [{ onlyWithoutWater: true, water: "unread" }, "wait", "has_water"],
    // with two reasons the stronger one is given
    [{ job: "robot", stop: "command" }, "robot_worked", "robot_worked"],
    [{ stop: "command", otherStart: true }, "stop_command", "stop_command"],
    [{ otherStart: true, timesDoubtful: true }, "wait", "other_start"],
    [{ watched: "odd", docked: "no" }, "wait", "unknown_state"],
    [{ quiet: true, docked: "no" }, "wait", "quiet_hours"],
    [{ lowBattery: true, onlyWithoutWater: true }, "wait", "has_water"],
  ];
  for (const [change, earlier, last] of rows) {
    it(`${JSON.stringify(change)}: ${earlier}, at the last check ${last}`, () => {
      expect(judge({ ...MISSED, ...change })).toBe(earlier);
      expect(judge({ ...MISSED, ...change, lastCheck: true })).toBe(last);
    });
  }

  it("in all 25,920 combinations: a dry clean starts only when nothing speaks against it, and the last check never waits", () => {
    const values: { [K in keyof SlotSigns]: SlotSigns[K][] } = {
      lastCheck: [false, true],
      job: ["no", "robot", "dock", "maybe", "in_gap"],
      stop: ["no", "command", "hand"],
      otherStart: [false, true],
      timesDoubtful: [false, true],
      watched: ["yes", "no", "odd"],
      docked: ["yes", "paused", "no"],
      quiet: [false, true],
      lowBattery: [false, true],
      water: ["there", "missing", "unread"],
      onlyWithoutWater: [false, true],
    };
    let all: Partial<SlotSigns>[] = [{}];
    for (const [k, list] of Object.entries(values)) all = all.flatMap((x) => list.map((v) => ({ ...x, [k]: v })));
    expect(all).toHaveLength(25_920);
    for (const x of all as SlotSigns[]) {
      const clear = x.job === "no" && x.stop === "no" && !x.otherStart && !x.timesDoubtful && x.watched === "yes" && x.docked !== "no" && !x.quiet;
      const wanted = !x.onlyWithoutWater || x.water === "missing";
      const decision = judge(x);
      if ((decision === "start") !== (clear && wanted && (!x.lowBattery || x.lastCheck))) expect.fail(`${decision}: ${JSON.stringify(x)}`);
      if (x.lastCheck && decision === "wait") expect.fail(`waits at the last check: ${JSON.stringify(x)}`);
    }
  });
});

const AT = Date.UTC(2026, 11, 12, 8, 0);
const MIN = 60_000;
const NO_WATER = 210030;
const STUCK = 210009;

describe("what the facts mean", () => {
  const seen = (minutes: number, status: number | null, faults: number[] = []): Observation => ({ at_ms: AT + minutes * MIN, status, faults, mode: 3, battery: 100, area: 45, clean_s: 2700, dnd: false });
  /** Fifteen minutes after the scheduled time. `prior`: the observation right before it. */
  const facts = (status: number, faults: number[], prior: Observation, place: SlotFacts["place"], latched = false): SlotFacts => ({
    slot: { key: "2026-12-12T10:00", atMs: AT, time: "10:00", date: "2026-12-12" },
    now: AT + 15 * MIN,
    triedBefore: false,
    cfg: { ...DEFAULT_CONFIG, times: ["10:00"] },
    robot: { status, faults, faultsFromLatched: latched, mode: 3, suction: 2, water: 2, battery: 100, lastFault: null, areaM2: 45, cleaningS: 2700, cleaningMin: 45, cleaningConfig: null, dndActive: false, scheduleRaw: null },
    observations: [prior, seen(4, status, faults), seen(9, status, faults)],
    lastJob: prior,
    place,
    saved: {},
  });
  const still = facts(9, [], seen(-1, 9), null);
  /** `still` with other facts; `robot` adds to its robot. */
  const but = ({ robot, ...rest }: Partial<Omit<SlotFacts, "robot">> & { robot?: Partial<SlotFacts["robot"]> }): SlotFacts => ({ ...still, ...rest, robot: { ...still.robot, ...robot } });
  const gap = { observations: [seen(-1, 9)], now: AT + 30 * MIN };
  const signs: [what: string, facts: SlotFacts, signs: Partial<SlotSigns>][] = [
    ["a robot that stood on the dock all the time", still, MISSED],
    ["a check with another one after it", but({ now: AT + 175 * MIN }), { lastCheck: false }],
    ["the last check of the window", but({ now: AT + 176 * MIN }), { lastCheck: true }],
    ["a stop in the scheduled minute", but({ saved: { last_stop_ms: AT } }), { stop: "command" }],
    ["a stop before it", but({ saved: { last_stop_ms: AT - 1, hand_stop_ms: AT - 1 } }), { stop: "no" }],
    ["a stop by hand in the scheduled minute", but({ saved: { hand_stop_ms: AT } }), { stop: "hand" }],
    ["both", but({ saved: { last_stop_ms: AT, hand_stop_ms: AT + MIN } }), { stop: "command" }],
    ["a start that is being checked", but({ saved: { start_in_progress: { id: "a", untilMs: still.now + 1 } } }), { otherStart: true }],
    ["a start that waits to be confirmed", but({ saved: { pending_start: {} as never } }), { otherStart: true }],
    ["one whose time is over", but({ saved: { start_in_progress: { id: "a", untilMs: still.now } } }), { otherStart: false }],
    ["an unknown state since the scheduled time", but({ observations: [seen(-1, 9), seen(4, 128), seen(9, 9)] }), { watched: "odd" }],
    ["one and a gap", but({ ...gap, saved: { odd_seen_ms: AT + MIN } }), { watched: "odd" }],
    ["a gap", but(gap), { watched: "no" }],
    ["checks that could not read the status", but({ observations: [seen(-1, 9), seen(4, null), seen(9, null)] }), { watched: "no" }],
    ["a gap, but there is no water and the area of the last job is the same", but({ ...gap, robot: { faults: [NO_WATER] } }), { watched: "yes", job: "no" }],
    ["the same, and the area does not read", but({ ...gap, robot: { faults: [NO_WATER], areaM2: null } }), { watched: "no" }],
    ["the area of the last job changed", but({ robot: { areaM2: 20 } }), { job: "robot" }],
    ["it changed in a gap that began long before", but({ ...gap, observations: [], lastJob: seen(-300, 9), robot: { areaM2: 20 } }), { job: "in_gap" }],
    ["the dock worked", but({ observations: [seen(-1, 9), seen(4, 7), seen(9, 9)] }), { job: "dock" }],
    ["the dock worked, and the fault list does not read", but({ observations: [seen(-1, 9), seen(4, 7), seen(9, 9)], robot: { faultsFromLatched: true, faults: [NO_WATER] } }), { job: "maybe" }],
    ["the dock worked, and there is no water", but({ observations: [seen(-1, 9), seen(4, 7), seen(9, 9)], robot: { faults: [NO_WATER] } }), { job: "no" }],
    ["quiet hours that began after the scheduled time", but({ robot: { dndActive: true } }), { quiet: true }],
    ["quiet hours that were on before", but({ robot: { dndActive: true }, observations: [{ ...seen(-1, 9), dnd: true }, seen(4, 9), seen(9, 9)] }), { quiet: false }],
    ["a battery of 20 %", but({ robot: { battery: 20 } }), { lowBattery: false }],
    ["a battery of 19 %", but({ robot: { battery: 19 } }), { lowBattery: true }],
  ];
  for (const [what, f, expected] of signs) {
    it(`${what}: ${expected === MISSED ? "the clean was missed" : JSON.stringify(expected)}`, () => {
      expect(slotSigns(f)).toMatchObject(expected);
    });
  }

  const rows: [what: string, facts: SlotFacts, docked: SlotSigns["docked"]][] = [
    ["charged", facts(9, [], seen(-1, 9), null), "yes"],
    ["charging", facts(2, [], seen(-1, 9), null), "yes"],
    ["drying the mop", facts(14, [], seen(-1, 9), null), "no"],
    ["idle, and the history shows the dock", facts(1, [], seen(-1, 9), "dock"), "yes"],
    ["idle, and the history shows nothing", facts(1, [], seen(-1, 1), null), "no"],
    ["idle with a fault that is not about water", facts(1, [STUCK], seen(-1, 9), "dock"), "no"],
    ["idle, and there was such a fault since the scheduled time", { ...facts(1, [], seen(-1, 9), "dock"), observations: [seen(-1, 9), seen(4, 1, [STUCK]), seen(9, 1)] }, "no"],
    ["idle, and the fault list did not read", facts(1, [NO_WATER], seen(-1, 9), "dock", true), "no"],
    ["paused without water, on the dock right before", facts(5, [NO_WATER], seen(-1, 9), "dock"), "paused"],
    ["paused without water, but a job left the dock before", facts(5, [NO_WATER], seen(-1, 9), "away"), "no"],
    ["paused with water", facts(5, [], seen(-1, 9), "dock"), "no"],
    ["paused before already, and the history shows the dock", facts(5, [NO_WATER], seen(-1, 5), "dock"), "paused"],
    ["paused before already, and the history shows nothing", facts(5, [NO_WATER], seen(-1, 5), null), "no"],
    ["in error for no water, on the dock right before", facts(15, [NO_WATER], seen(-1, 9), "dock"), "yes"],
    ["in error for no water, and the history shows nothing", facts(15, [NO_WATER], seen(-1, 5), null), "yes"],
    ["in error for no water, but away from the dock before", facts(15, [NO_WATER], seen(-1, 5), "away"), "no"],
    ["in error for more than water, and before only for no water", facts(15, [NO_WATER, STUCK], seen(-1, 15, [NO_WATER]), "dock"), "yes"],
    ["in error for more than water, and before too", facts(15, [NO_WATER, STUCK], seen(-1, 15, [NO_WATER, STUCK]), "dock"), "no"],
    ["in error for more than water, paused before", facts(15, [NO_WATER, STUCK], seen(-1, 5), "dock"), "no"],
  ];
  for (const [what, f, expected] of rows) {
    it(`${what}: ${expected === "no" ? "not " : ""}on the dock${expected === "paused" ? ", on pause" : ""}`, () => {
      expect(slotSigns(f).docked).toBe(expected);
      expect(slotSigns(f).job).toBe("no");
    });
  }

  it("the history names the fault that the robot reports, and says whether another try was waiting", () => {
    expect(closingOf("not_on_dock", facts(1, [STUCK], seen(-1, 9), "dock")).message).toBe(
      "The scheduled clean at 10:00 did not start, but no dry clean was started: the robot is idle, but it is not clear whether it is on the dock; the robot reports: could not get back to the dock (210009).",
    );
    expect(closingOf("quiet_hours", but({ robot: { faults: [STUCK] } })).message).toContain(": quiet hours began; the robot reports: could not get back to the dock (210009).");
    expect(closingOf("robot_worked", still).message).toContain("so no dry clean was started instead");
    expect(closingOf("robot_worked", but({ triedBefore: true })).message).toContain("so the program will not try again to start a dry clean instead");
  });
});
