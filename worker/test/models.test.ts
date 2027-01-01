// Other models of the family: only what their specification has, unknown statuses, unsupported models.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { listRooms } from "../src/rooms.ts";
import { roomNamesFromMap } from "../src/map.ts";
import { handleMcp } from "../src/mcp.ts";
import { MODELS, STATUS_SETS } from "../src/models.generated.ts";
import { forModel, isUnfamiliar, OTHER_STATUS, profileOf, VERIFIED } from "../src/models.ts";
import { DEFAULT_CONFIG, saveConfig } from "../src/schedule.ts";
import { CloudClient, readSeed, type Seed } from "../src/session.ts";
import { addObservation, getSetting, putSetting } from "../src/store.ts";
import { ACTIVE, BUSY, CONSUMABLE_IDS, DOCKED_IDLE, FLOOR, missingFunctions, STATUS_TEXT } from "../src/vacuum.ts";
import { runTick } from "../src/watchdog.ts";
import { b64, utf8 } from "../src/xiaomi.ts";
import { BASE, callTool, Clock, events, FakeRobot, mcpDeps, resetDb, tickDeps, ticksUntil } from "./helpers.ts";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 12, 14, 0);
const X20 = "xiaomi.vacuum.d109gl";

let robot: FakeRobot;
let clock: Clock;

beforeEach(async () => {
  await resetDb();
  clock = new Clock(NOW);
});

function use(code: string): FakeRobot {
  robot = new FakeRobot();
  robot.model = `xiaomi.vacuum.${code}`;
  return robot;
}
const tool = (name: string, args: Record<string, unknown> = {}) => callTool(name, args, mcpDeps(robot, clock));
const actions = () => robot.log.filter((l) => l.startsWith("action"));

async function instructions(): Promise<string> {
  const req = new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    }),
  });
  const raw = await (await handleMcp(req, env, mcpDeps(robot, clock))).text();
  const json = raw.trimStart().startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
  return JSON.parse(json).result.instructions;
}

/**
 * Read from the raw specifications by hand-written code other than the generator: modes, most passes,
 * missing ids ("!" = action), and status numbers that differ from the X20 Max (-n = missing).
 */
const EXPECTED: Record<string, [string, number, string, string]> = {
  c107: ["1234", 3, "", ""],
  d101: ["1234", 3, "18.1 19.1 19.2 !2.18 !18.1 !19.1", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  d102cn: ["1234", 3, "2.73 19.1 19.2 !19.1", "12=Sleeping 13=Relocation"],
  d102ev: ["1234", 3, "", ""],
  d102gl: ["1234", 3, "", ""],
  d105: ["1234", 3, "", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  d109gl: ["1234", 3, "", ""],
  d110cn: ["1234", 3, "", ""],
  e101gb: ["1234", 3, "!2.32", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  ov21cn: ["1234", 3, "", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  ov21gl: ["1234", 3, "", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  ov31cn: ["1234", 3, "", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  ov31gl: ["1234", 3, "", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  ov42cn: ["1234", 3, "", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  ov42gl: ["1234", 3, "", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  ov43gb: ["1234", 3, "", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  ov51gl: ["1234", 3, "", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  ov71gl: ["1234", 3, "18.1 19.1 19.2 !2.20 !18.1 !19.1", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  ov81cn: ["1234", 2, "18.1 19.1 19.2 !2.18 !2.19 !2.20 !2.31 !2.32 !18.1 !19.1", "-12 -14 -20 24=GoChargeInStationAssistingCleaning"],
  ov81gl: ["1234", 3, "", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  pv11cn: ["134", 3, "!2.5", "24=GoChargeInStationAssistingCleaning 25=SelfChecking 26=Summoning 27=SweepSummoning"],
  pv11gl: ["134", 3, "!2.5", "24=GoChargeInStationAssistingCleaning 25=SelfChecking 26=Summoning 27=SweepSummoning"],
  pv21cn: ["134", 3, "9.1 9.2 !2.5 !9.1", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning 25=SelfChecking 26=Summoning"],
  pv21gl: ["134", 3, "9.1 9.2 !2.5 !9.1", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning 25=SelfChecking 26=Summoning"],
  pv31cn: ["1234", 3, "", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
  pv32cn: ["134", 3, "9.1 9.2 18.1 !2.5 !2.19 !9.1 !18.1", "24=GoChargeInStationAssistingCleaning"],
  pv32gl: ["134", 3, "9.1 9.2 18.1 !2.5 !2.19 !9.1 !18.1", "24=GoChargeInStationAssistingCleaning"],
  pv51gl: ["1234", 3, "18.1 !2.19 !2.20 !2.31 !2.32 !18.1", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning 25=SelfChecking 26=Summoning 27=SweepSummoning"],
  pv81gl: ["1234", 3, "18.1 19.1 19.2 !2.18 !2.19 !2.20 !2.31 !2.32 !18.1 !19.1", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning 25=SelfChecking 26=Summoning 27=SweepSummoning"],
  qv12cn: ["134", 2, "19.2 !2.5", "-15 -16 -17 25=SelfChecking 26=Summoning"],
  qv12gl: ["134", 2, "18.1 19.2 !2.5 !18.1", "-15 -16 -17 25=SelfChecking 26=Summoning"],
  qv22cn: ["134", 2, "19.2 !2.5", "-7 -13 -15 -16 -17 25=SelfChecking"],
  qv32cn: ["134", 2, "9.1 9.2 18.1 19.2 !2.5 !9.1", "-7 -13 -15 -16 -17 22=Sleeping"],
  qv32gl: ["134", 2, "9.1 9.2 18.1 19.2 !2.5 !9.1", "-7 -13 -15 -16 -17 22=Sleeping"],
  qv41cn: ["134", 3, "9.1 9.2 18.1 !2.5 !2.19 !9.1 !18.1", "24=GoChargeInStationAssistingCleaning"],
  qv41gl: ["134", 3, "9.1 9.2 18.1 !2.5 !2.19 !9.1 !18.1", "24=GoChargeInStationAssistingCleaning"],
  qv42gl: ["1234", 3, "9.1 9.2 18.1 !9.1 !18.1", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning 25=SelfChecking 26=Summoning 27=SweepSummoning"],
  qv71gl: ["1234", 3, "18.1 19.1 19.2 !2.20 !18.1 !19.1", "22=StationAssistingCleaning 23=StationAssistingCleaned 24=GoChargeInStationAssistingCleaning"],
};

describe("the model table", () => {
  it("says what the specifications say", () => {
    expect(Object.keys(MODELS).map((m) => m.split(".")[2]).sort()).toEqual(Object.keys(EXPECTED).sort());
    const x20 = STATUS_SETS[0]!;
    for (const [code, [modes, passes, lacks, statuses]] of Object.entries(EXPECTED)) {
      const row = MODELS[`xiaomi.vacuum.${code}`]!;
      expect(row.modes.join(""), code).toBe(modes);
      expect(Math.max(...row.passes), code).toBe(passes);
      expect(row.lacks.map((l) => l.replace("action ", "!")).sort(), code).toEqual(lacks.split(" ").filter(Boolean).sort());
      const own = STATUS_SETS[row.statusSet]!;
      const diff = Array.from({ length: 60 }, (_, n) => n).filter((n) => x20[n] !== own[n]);
      expect(diff.map((n) => (own[n] === undefined ? `-${n}` : `${n}=${own[n]}`)).join(" "), code).toBe(statuses);
    }
  });

  it("has the X20 Max with everything, as the only verified model", () => {
    expect(VERIFIED).toEqual([X20]);
    const p = profileOf(X20)!;
    expect(p.verified).toBe(true);
    expect(MODELS[X20]!.lacks).toEqual([]);
    expect(p.lacks).toEqual(["18.1", "action 18.1"]); // in the specification, but the robot has no place for detergent
    expect(missingFunctions(p)).toEqual(["detergent counter"]);
    for (let n = 1; n <= 21; n++) expect(p.statusOf(n)).toBe(n);
    expect(isUnfamiliar(p.statusOf(22))).toBe(true);
    expect(profileOf("xiaomi.vacuum.test1")).toBeNull();
    expect(profileOf("toString")).toBeNull();
    expect(profileOf("")).toBeNull();
  });

  it("every model has vacuum-only and wet cleaning, and a label for each of its statuses", () => {
    expect(Object.keys(MODELS)).toHaveLength(38);
    for (const model of Object.keys(MODELS)) {
      const p = profileOf(model)!;
      for (const mode of [1, 3, 4]) expect(p.modes, model).toContain(mode);
      expect(p.passes, model).toContain(2);
      for (const raw of Object.keys(STATUS_SETS[p.statusSet]!)) expect(STATUS_TEXT[p.statusOf(Number(raw))], `${model} ${raw}`).toBeTruthy();
    }
  });

  it("a status of another model is in none of the lists that mean free, docked or cleaning", () => {
    for (const s of [...Object.values(OTHER_STATUS), 1000, 1022]) {
      expect(isUnfamiliar(s)).toBe(true);
      for (const list of [DOCKED_IDLE, FLOOR, BUSY, ACTIVE]) expect((list as readonly number[]).includes(s)).toBe(false);
    }
  });
});

describe("a family model without some functions", () => {
  for (const model of Object.keys(MODELS)) {
    it(`${model} is never asked for, or sent, what it does not have`, async () => {
      use(model.split(".")[2]!);
      const p = profileOf(model)!;
      const missing = missingFunctions(p);
      await tool("vacuum_status");
      await tool("vacuum_consumables");
      await tool("list_rooms");
      for (const part of CONSUMABLE_IDS) await tool("reset_consumable", { part });
      for (const command of ["empty_dust", "wash_mop", "stop_wash", "dry_mop", "stop_dry", "locate"]) {
        robot.status = command.startsWith("stop") ? 14 : 9;
        const { data } = await tool("vacuum_command", { command });
        const lacks = missing.includes(command.replace("_", " "));
        // Without status 14 (ov81cn) the program never sees the station drying, so a stop is refused.
        if (profileOf(model)!.hasStatus(14) || !command.startsWith("stop")) expect(data.ok, `${model} ${command}`).toBe(!lacks);
        if (lacks) expect(data.detail).toContain("has no command");
      }
      robot.status = 9;
      robot.startSteps = [{ status: 4 }]; // every model has this one; 16 is missing in some
      expect((await tool("start_cleaning", { mode: "wet", carpets: "avoid", passes: 2 })).data.result, model).toBe("started");
      await runTick(env.DB, tickDeps(robot, clock));
      const lacksProps = p.lacks.filter((l) => !l.startsWith("action "));
      expect(lacksProps.filter((l) => robot.asked.has(l)), model).toEqual([]);
      const lacksActions = p.lacks.filter((l) => l.startsWith("action "));
      expect(lacksActions.filter((l) => actions().some((a) => a.startsWith(`${l} `))), model).toEqual([]);
    });
  }

  it("explains a mode or a number of passes the model does not have, before anything is sent", async () => {
    use("qv12gl");
    for (const args of [{ mode: "mop_only" }, { mode: "dry", passes: 3 }]) {
      const res = await tool("start_cleaning", args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("xiaomi.vacuum.qv12gl");
      expect(res.text).toContain("Nothing was sent to the robot");
    }
    expect(robot.asked.size).toBe(0);
    expect(robot.log).toEqual([]);
    expect((await tool("start_cleaning", { mode: "dry", passes: 2 })).data.result).toBe("started");
  });

  it("shows only the counters the model has", async () => {
    use("pv81gl");
    const { data } = await tool("vacuum_consumables");
    expect(data.consumables.map((c: { part: string }) => c.part)).toEqual(["mop", "main_brush", "side_brush", "filter"]);
    use("qv12gl");
    const bag = (await tool("vacuum_consumables")).data.consumables.find((c: { part: string }) => c.part === "dust_bag");
    expect(bag).toMatchObject({ percent_left: 30 });
    expect(bag.hours_left).toBeUndefined();
  });

  it("does not call the mode wrong when the model has no mopping status", async () => {
    use("qv12gl").startSteps = [{ status: 4 }];
    expect((await tool("start_cleaning", { mode: "wet" })).data.detail).toBe("The robot started: vacuuming.");
    use("d102gl").startSteps = [{ status: 4 }];
    expect((await tool("start_cleaning", { mode: "wet" })).data.detail).toContain('"vacuuming", not "vacuum and mop"');
  });

  it("shows detergent for a model that counts it, but not for the X20 Max", async () => {
    use("d102gl");
    expect((await tool("vacuum_consumables")).data.consumables.at(-1)).toMatchObject({ part: "detergent", percent_left: 40 });
    use("d109gl");
    expect((await tool("vacuum_consumables")).data.consumables.map((c: { part: string }) => c.part)).not.toContain("detergent");
    expect(robot.asked.has("18.1")).toBe(false);
    const { data } = await tool("reset_consumable", { part: "detergent" });
    expect(data.ok).toBe(false);
    expect(data.detail).not.toContain("specification");
    expect(robot.log).toEqual([]);
  });

  it("says truthfully why a counter is not reset", async () => {
    use("qv32gl"); // it has the reset action, but no level to show
    expect((await tool("reset_consumable", { part: "detergent" })).data.detail).toContain('has no counter "detergent"');
    use("pv81gl");
    expect((await tool("reset_consumable", { part: "detergent" })).data.detail).toContain("has no reset for the counter");
  });

  it("uses the one carpet setting d102cn has, and puts it back", async () => {
    use("d102cn");
    const { data } = await tool("start_cleaning", { mode: "dry", carpets: "avoid" });
    expect(data.result).toBe("started");
    expect(robot.log[0]).toBe("set 2.21=true");
    expect(robot.asked.has("2.73")).toBe(false);
    clock.advance(5 * MIN);
    await runTick(env.DB, tickDeps(robot, clock));
    robot.finish();
    clock.advance(30 * MIN);
    await runTick(env.DB, tickDeps(robot, clock));
    expect(robot.carpetAvoidance).toBe(false);
    expect(robot.mode).toBe(3);
  });

  it("an offline robot is still reported as offline", async () => {
    use("pv81gl").offline = true;
    expect((await tool("vacuum_status")).data.robot.error).toContain("is offline");
    expect((await tool("vacuum_consumables")).text).toContain("is offline");
  });
});

describe("saying that a model is untested", () => {
  it("in the instructions, the status and the answer to a start; not for the X20 Max", async () => {
    use("ov81cn");
    const text = await instructions();
    expect(text).toContain("xiaomi.vacuum.ov81cn");
    expect(text).toContain("Nobody has tried this model");
    expect(text).toContain("empty dust");
    const { data } = await tool("vacuum_status");
    expect(data.model.support).toBe("experimental: nobody has tried it on a real robot yet");
    expect(data.model.not_in_this_model).toContain("wash mop");
    expect((await tool("start_cleaning")).data.model_note).toContain("Nobody has tried the model");

    use("d109gl");
    expect(await instructions()).toMatch(/^Controls the user's robot vacuum, a Xiaomi Robot Vacuum X20 Max, through the Xiaomi cloud\. Answer in the language the user writes or speaks in;/);
    expect((await tool("vacuum_status")).data.model).toEqual({ name: `Xiaomi Robot Vacuum X20 Max (${X20})`, support: "tried on a real robot", not_in_this_model: ["detergent counter"] });
    expect((await tool("start_cleaning")).data.model_note).toBeUndefined();
  });
});

describe("the length of the instructions", () => {
  it("stays under 2000 characters for every model: Claude Code cuts longer ones", async () => {
    const long: string[] = [];
    for (const model of Object.keys(MODELS)) {
      use(model.replace("xiaomi.vacuum.", ""));
      const { length } = await instructions();
      if (length >= 2000) long.push(`${model}: ${length}`);
    }
    expect(long).toEqual([]);
  });
});

describe("the language of the answers", () => {
  it("is the user's own: the instructions do not take the user for a Ukrainian speaker, and give examples with their meaning", async () => {
    use("d109gl");
    const text = await instructions();
    expect(text).not.toMatch(/speaks Ukrainian/);
    expect(text).toContain("the texts that the tools return are in English, so say them in the user's language");
    for (const example of [
      "'dry clean', 'just vacuum' = mode dry",
      "'wet clean' = mode wet",
      "'the whole home' = no rooms",
      "'only the hallway' = rooms: ['hallway']",
      "'leave the carpets alone' = carpets: 'avoid'",
      "in the nominative if that language has cases (in Ukrainian: 'на кухні' -> 'кухня')",
    ]) {
      expect(text).toContain(example);
    }
  });
});

describe("a status the program does not know", () => {
  // 22 on the X20 Max is not in its specification; 22 on ov21gl is "station assisting cleaning"; 13 on d102cn is "relocation".
  const cases = [
    ["d109gl", 22, "unknown state 22"],
    ["ov21gl", 22, "the dock is helping with the clean"],
    ["ov21gl", 99, "unknown state 99"],
    ["d102cn", 13, "finding out where it is"],
    ["qv12gl", 26, "going where it was called"],
  ] as const;

  it("is neither free nor on the dock: no start and no dock command is sent", async () => {
    for (const [code, status, text] of cases) {
      use(code).status = status;
      expect((await tool("vacuum_status")).data.robot.status).toBe(text);
      const res = await tool("start_cleaning");
      expect(res.data.result, code).toBe("busy");
      expect(res.data.detail).toContain(text);
      for (const command of ["empty_dust", "wash_mop", "dry_mop", "stop_wash", "stop_dry"]) {
        expect((await tool("vacuum_command", { command })).data.ok, `${code} ${command}`).toBe(false);
      }
      expect(robot.log).toEqual([]);
      // The owner can always stop it.
      expect((await tool("vacuum_command", { command: "stop" })).data.ok).toBe(true);
    }
  });

  it("a status that does not read is not free either", async () => {
    use("ov21gl").failProps.add("2.2");
    expect((await tool("start_cleaning")).data.result).toBe("failed");
    expect(robot.log).toEqual([]);
  });

  it("after a start it is not a proof, and no second command is sent", async () => {
    use("ov21gl").startSteps = [{ status: 22 }];
    const { data } = await tool("start_cleaning", { mode: "wet", rooms: ["id 5"] });
    expect(data.result).toBe("accepted");
    expect(data.detail).toContain("it is not clear");
    expect(actions()).toHaveLength(1);
    // The cron does not send it again either, and gives up after a while without calling it a failure.
    await ticksUntil(robot, clock, clock.t + 30 * MIN);
    expect(actions()).toHaveLength(1);
    const kinds = (await events()).map((e) => e.kind);
    expect(kinds).toContain("start_unclear");
    expect(kinds).not.toContain("start_failed");
  });

  it("a start after which it was seen is not sent again from the dock or from a pause", async () => {
    // The status is seen by a tick, or only while start_cleaning was waiting.
    for (const seenByTick of [true, false]) {
      for (const then of [9, 5]) {
        await resetDb();
        use("ov21gl").startSteps = [{ status: 22 }];
        expect((await tool("start_cleaning", { mode: "wet" })).data.result).toBe("accepted");
        if (seenByTick) await runTick(env.DB, tickDeps(robot, clock));
        robot.status = then;
        clock.advance(5 * MIN);
        await ticksUntil(robot, clock, clock.t + 10 * MIN);
        expect(actions(), `${seenByTick} ${then}`).toEqual(["action 2.1 []"]);
        expect(await getSetting(env.DB, "pending_start")).toBeNull();
      }
    }
  });

  it("a start is not sent again whichever way the status was seen, and no dry clean replaces it", async () => {
    const cases: [string, () => void, number][] = [
      ["then the dock while waiting", () => { robot.startSteps = [{ status: 22 }, { status: 9 }]; }, 1],
      ["by one tick only", () => { robot.ignoreStarts = 2; }, 2],
    ];
    for (const [name, setup, sent] of cases) {
      await resetDb();
      use("ov21gl");
      setup();
      await tool("start_cleaning");
      if (robot.ignoreStarts === 0 && sent === 2) {
        robot.status = 22;
        await runTick(env.DB, tickDeps(robot, clock));
        robot.status = 9;
      }
      clock.advance(5 * MIN);
      await ticksUntil(robot, clock, clock.t + 10 * MIN);
      expect(actions(), name).toHaveLength(sent);
      expect((await events()).map((e) => e.kind), name).toContain("start_unclear");
    }
  });

  it("a second request refused because of the status keeps the first one under watch", async () => {
    for (const [status, resent] of [[null, true], [22, false]] as const) {
      await resetDb();
      use("d109gl").ignoreStarts = 2;
      expect((await tool("start_cleaning")).data.result).toBe("accepted");
      if (status === null) robot.failProps.add("2.2");
      else robot.status = status;
      expect((await tool("start_cleaning")).data.started).toBeUndefined();
      robot.failProps.clear();
      robot.status = 9;
      const before = actions().length;
      clock.advance(5 * MIN);
      await runTick(env.DB, tickDeps(robot, clock));
      expect(actions().length > before, String(status)).toBe(resent);
    }
  });

  it("an old no-water fault does not fail a dry clean that began with such a status", async () => {
    use("pv11gl").startSteps = [{ status: 25 }, { status: 2 }, { status: 4 }];
    robot.faults = [210030];
    expect((await tool("start_cleaning")).data.result).toBe("started");
  });

  it("asleep after a start: no promise to repeat it", async () => {
    use("qv32gl").status = 22;
    robot.ignoreStarts = 5;
    const { data } = await tool("start_cleaning");
    expect(data.result).toBe("accepted");
    expect(data.detail).toContain("is asleep");
    expect(data.detail).toContain("may not be sent again");
    const before = actions().length;
    await runTick(env.DB, tickDeps(robot, clock));
    robot.status = 9;
    clock.advance(5 * MIN);
    await runTick(env.DB, tickDeps(robot, clock));
    expect(actions()).toHaveLength(before);
    expect((await events()).find((e) => e.kind === "start_unclear")!.message).toContain("was asleep");
  });

  it("a new fault in it does not mean that the start failed", async () => {
    use("ov21gl").startSteps = [{ status: 22, faults: [210060] }];
    const { data } = await tool("start_cleaning", { mode: "wet" });
    expect(data.result).toBe("accepted");
    expect(await getSetting(env.DB, "pending_start")).not.toBeNull();
  });

  it("holds back the settings until the robot is surely free", async () => {
    use("ov21gl");
    await tool("start_cleaning", { mode: "dry" });
    clock.advance(5 * MIN);
    await runTick(env.DB, tickDeps(robot, clock));
    robot.finish();
    robot.status = 24;
    clock.advance(30 * MIN);
    await runTick(env.DB, tickDeps(robot, clock));
    expect(robot.mode).toBe(1);
    robot.status = 2;
    clock.advance(5 * MIN);
    await runTick(env.DB, tickDeps(robot, clock));
    expect(robot.mode).toBe(3);
  });

  it("asleep: a clean the user asks for is sent, dock commands are not", async () => {
    for (const [code, raw] of [["d102cn", 12], ["qv32gl", 22]] as const) {
      use(code).status = raw;
      expect((await tool("vacuum_command", { command: "wash_mop" })).data.ok).toBe(false);
      expect((await tool("vacuum_command", { command: "empty_dust" })).data.ok).toBe(false);
      expect(robot.log).toEqual([]);
      expect((await tool("start_cleaning")).data.result, code).toBe("started");
      await resetDb();
    }
  });
});

describe("the automatic dry clean on another model", () => {
  /** 10:00 in Kyiv on the same day. */
  const SLOT = Date.UTC(2026, 11, 12, 8, 0);

  async function run(code: string, during: (n: number) => number, setup: (n: number) => void = () => {}): Promise<void> {
    use(code);
    clock = new Clock(SLOT - 30 * MIN);
    await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"], windowMinutes: 45 }, clock.t - 24 * 60 * MIN);
    for (let n = -6; n <= 10; n++) {
      robot.status = during(n);
      setup(n);
      await runTick(env.DB, tickDeps(robot, clock));
      if (actions().length) return;
      clock.t = SLOT + (n + 1) * 5 * MIN;
    }
  }

  it("starts when the robot sat idle the whole time", async () => {
    await run("ov21gl", () => 9);
    expect(actions()).toEqual(["action 2.1 []"]);
  });

  it("does not start when the robot was in an unknown status after the scheduled time", async () => {
    await run("ov21gl", (n) => (n === 1 ? 22 : 9));
    expect(actions()).toEqual([]);
    expect((await events()).find((e) => e.kind === "auto_dry_skipped")!.message).toContain("cannot judge");
  });

  // Asleep for a while after the scheduled time, then free, is not "on the dock the whole time" either.
  for (const [code, status, name] of [["ov21gl", 99, "unknown"], ["d102cn", 13, "relocation"], ["d102cn", 12, "asleep"]] as const) {
    it(`does not start when ${code} stays or was in status ${status} (${name})`, async () => {
      await run(code, (n) => (n >= 0 ? status : 9));
      expect(actions()).toEqual([]);
      await resetDb();
      await run(code, (n) => (n >= 0 && n < 5 ? status : 9));
      expect(actions()).toEqual([]);
    });
  }

  for (const [code, seen, then] of [["pv11gl", 26, 5], ["pv11gl", 26, 15], ["ov21gl", 99, 9], ["d102cn", 12, 5], ["d109gl", 22, 5]] as const) {
    it(`a no-water fault does not change that (${code}: ${seen}, then ${then})`, async () => {
      await run(code, (n) => (n < 1 ? 9 : n === 1 ? seen : then), (n) => { robot.faults = n >= 0 ? [210030] : []; });
      expect(actions()).toEqual([]);
      expect(robot.log).toEqual([]);
    });
  }

  it("ticks whose status did not read do not count as watched", async () => {
    await run("d109gl", () => 9, (n) => { if (n >= 0 && n < 5) robot.failProps.add("2.2"); else robot.failProps.delete("2.2"); });
    expect(actions()).toEqual([]);
  });

  it("an unknown status just before the scheduled time is a gap in the history", async () => {
    // Ticks 2 minutes off the slot; the robot is back on the dock at the first one after it.
    use("pv11gl");
    clock = new Clock(SLOT - 32 * MIN);
    await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"], windowMinutes: 45 }, clock.t - 24 * 60 * MIN);
    robot.status = 26;
    await ticksUntil(robot, clock, SLOT - 2 * MIN);
    robot.status = 9;
    await ticksUntil(robot, clock, SLOT + 45 * MIN);
    expect(actions()).toEqual([]);
  });

  it("does not follow an unknown status that only a start saw", async () => {
    use("ov21gl");
    clock = new Clock(SLOT - 30 * MIN);
    await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"], windowMinutes: 45 }, clock.t - 24 * 60 * MIN);
    await ticksUntil(robot, clock, SLOT + 5 * MIN);
    clock.t = SLOT + 6 * MIN;
    robot.startSteps = [{ status: 22 }];
    expect((await tool("start_cleaning", { mode: "wet" })).data.result).toBe("accepted");
    robot.status = 9;
    clock.t = SLOT + 10 * MIN;
    await ticksUntil(robot, clock, SLOT + 45 * MIN);
    expect(actions()).toEqual(["action 2.1 []"]);
  });

  it("sends no second command when the robot falls asleep after the first", async () => {
    await run("qv32gl", () => 9, () => { robot.startSteps = [{ status: 22 }]; });
    expect(actions()).toEqual(["action 2.1 []"]);
  });

  it("is not sent to a robot that fell asleep between two reads", async () => {
    use("qv32gl");
    clock = new Clock(SLOT - 30 * MIN);
    await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"], windowMinutes: 45 }, clock.t - 24 * 60 * MIN);
    const getProps = robot.getProps.bind(robot);
    robot.getProps = async (props) => {
      // The tick reads the battery too, the start does not.
      robot.status = props.some((p) => p.siid === 3) ? 9 : 22;
      return getProps(props);
    };
    await ticksUntil(robot, clock, SLOT + 45 * MIN);
    expect(robot.log).toEqual([]);
    expect((await events()).some((e) => e.kind === "auto_dry_failed")).toBe(true);
  });
});

describe("rooms of an untested model", () => {
  const json = (attrs: unknown[], info: unknown[] = []) => JSON.stringify({ room_attrs: attrs, map_room_info: info });

  it("takes the names only when every reading of an entry gives the same room", () => {
    const info = [{ grid_id: 10, room_id: 7 }, { grid_id: 11, room_id: 9 }];
    const strict = (attrs: unknown[], i: unknown[] = info) => [...roomNamesFromMap(json(attrs, i), [3, 5, 7], true)];
    expect(strict([{ room_id: 3, name: "b" }, { grid_id: 10, name: "c" }, { id: 11, name: "gone" }, { id: 4 }])).toEqual([[3, "b"], [7, "c"]]);
    expect(strict([{ id: 10, room_name: "c" }])).toEqual([[7, "c"]]);
    const refused: [unknown[], unknown[]?][] = [
      [[{ id: 3, name: "a" }, { id: 5, name: "b" }], [{ grid_id: 3, room_id: 5 }, { grid_id: 5, room_id: 3 }]], // room id or grid id?
      [[{ id: 5, grid_id: 10, name: "a" }]],
      [[{ room_id: 3, grid_id: 10, name: "a" }]],
      [[{ room_id: 3, name: "a" }, { room_id: 3, name: "b" }]],
      [[{ id: 99, name: "a" }]],
      [[{ id: 3, name: "a" }], []], // the number of a room, but maybe a grid id
      [[{ id: 3, name: "a" }], [{ grid: 3, room: 5 }]],
      [[{ room_id: 3, name: "a" }, { name: "b" }]],
      [[null]],
    ];
    for (const [attrs, i] of refused) expect(() => strict(attrs, i), JSON.stringify(attrs)).toThrow("has an unknown format");
    // The X20 Max keeps its own order of guesses.
    expect([...roomNamesFromMap(json([{ id: 5, name: "a" }, null]), [3, 5, 7])]).toEqual([[5, "a"]]);
  });

  /** A map file in the older, unencrypted format. */
  const mapFile = async (text: string) =>
    utf8(b64(new Uint8Array(await new Response(new Blob([utf8(text)]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer())));

  it("refuses to clean a room whose name in the map is not certain, and says how to go on", async () => {
    const overlapping = json([{ id: 5, name: "kitchen" }], [{ grid_id: 5, room_id: 3 }]);
    for (const text of [overlapping, json([{ id: 99, name: "kitchen" }]), '{"rooms_v2":[{"id":5,"name":"kitchen"}]}']) {
      await resetDb();
      use("pv11gl").mapBlob = await mapFile(text);
      const res = await tool("start_cleaning", { rooms: ["kitchen"] });
      expect(res.isError, text).toBe(true);
      expect(res.text).toContain("has an unknown format");
      expect(actions()).toEqual([]);
      const { note } = (await tool("list_rooms")).data;
      expect(note).toContain("name_room");
      expect(note).not.toContain("in Mi Home or"); // naming them there would not help
    }
    await tool("name_room", { room_id: 5, name: "kitchen" });
    expect((await tool("start_cleaning", { rooms: ["kitchen"] })).data.result).toBe("started");
    expect(actions()).toEqual(['action 2.16 ["5"]']);
  });

  it("does not take a room list without a map id: a rebuilt map would go unnoticed", async () => {
    use("pv11gl").roomsRaw = '{"rooms":[{"id":3,"name":"kitchen"}]}';
    expect((await tool("start_cleaning", { rooms: ["kitchen"] })).text).toContain("in an unknown format");
    expect((await tool("name_room", { room_id: 3, name: "x" })).text).toContain("in an unknown format");
    use("d109gl").roomsRaw = '{"rooms":[{"id":3,"name":"kitchen"}]}';
    expect((await listRooms(env.DB, robot, NOW)).rooms).toHaveLength(1);
  });

  it("refuses to clean by room when the room list or the name cannot be understood", async () => {
    for (const raw of ['{"room_list":[[3,"x"]]}', "3,5,7", '{"rooms":[3,5],"map_uid":1}', '{"rooms":[null],"map_uid":1}', "%%"]) {
      use("pv11gl").roomsRaw = raw;
      const res = await tool("start_cleaning", { rooms: ["id 3"] });
      expect(res.isError, raw).toBe(true);
      expect(res.text).toContain("in an unknown format");
      expect(actions()).toEqual([]);
    }
    use("pv11gl"); // an empty map blob
    const res = await tool("start_cleaning", { rooms: ["kitchen"] });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("The names on the map could not be read");
    expect(actions()).toEqual([]);
  });
});

describe("a model that is not supported", () => {
  for (const model of ["xiaomi.vacuum.b108gl", "dreame.vacuum.r2228o", "roborock.vacuum.a15", "xiaomi.vacuum.test1", ""]) {
    it(`"${model}": says so, and nothing at all reaches the robot`, async () => {
      use("d109gl").model = model;
      // Work left over from before must not be sent either.
      await putSetting(env.DB, "pending_restore", { mode: 3, setMode: 1, suction: null, setSuction: null, sinceMs: NOW - 60 * MIN, failures: 0 }, NOW);
      await putSetting(env.DB, "pending_start", { req: { mode: 1 }, requestedMs: NOW - 5 * MIN, attempts: 0, label: "x", mark: null }, NOW);
      const calls: [string, Record<string, unknown>][] = [
        ["start_cleaning", {}],
        ["start_cleaning", { rooms: ["id 3"] }],
        ["vacuum_consumables", {}],
        ["reset_consumable", { part: "filter" }],
        ["list_rooms", {}],
        ["name_room", { room_id: 3, name: "x" }],
        ["set_auto_dry", { times: ["10:00"] }],
        ...["stop", "pause", "resume", "dock", "locate", "empty_dust", "wash_mop", "stop_dry"].map((command): [string, Record<string, unknown>] => ["vacuum_command", { command }]),
      ];
      for (const [name, args] of calls) {
        const res = await tool(name, args);
        expect(res.isError, name).toBe(true);
        expect(res.text).toContain("is not supported");
      }
      const { data } = await tool("vacuum_status");
      expect(data.model.support).toBe("not supported");
      expect(data.robot.error).toContain("is not supported");
      expect(data.automation.next_check).toBeNull();
      expect(data.automation.warning).toContain("is not supported");
      const text = await instructions();
      expect(text).toContain("NOT supported");
      expect(text).not.toContain("every 5 minutes");
      const report = await runTick(env.DB, tickDeps(robot, clock));
      expect(report.ok).toBe(false);
      expect((await events()).at(-1)!.message).toContain("is not supported");
      expect(robot.asked.size).toBe(0);
      expect(robot.log).toEqual([]);
      expect(() => forModel(robot)).toThrow("is not supported");
    });
  }
});

describe("another robot after a new login", () => {
  const seed = (over: Partial<Seed>): Seed => ({
    version: 1,
    issuedAt: 1000,
    vaultKey: "vault-key",
    did: "111",
    model: X20,
    session: { userId: "1", passToken: "p", deviceId: "d", userAgent: "a", ssecurity: "s", serviceToken: "t", region: "de" } as Seed["session"],
    ...over,
  });
  const client = (over: Partial<Seed>) => new CloudClient(env.DB, seed(over), { fetch: () => Promise.reject(new Error("no network")), now: () => NOW });

  async function leaveState(): Promise<void> {
    await client({}).prepare();
    for (const key of ["pending_start", "pending_restore", "rooms", "room_aliases", "robot_schedule_raw"]) await putSetting(env.DB, key, { x: 1 }, NOW);
    await putSetting(env.DB, "config", { times: ["10:00"] }, NOW - MIN);
    await addObservation(env.DB, { at_ms: NOW, status: 9, faults: [], mode: 1, battery: 90, area: 1, clean_s: 1, dnd: false });
  }
  const observations = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM observations").first<{ n: number }>())!.n;

  it("nothing left from the old robot reaches the new one", async () => {
    await leaveState();
    await client({ issuedAt: 2000, did: "222" }).prepare();
    for (const key of ["pending_start", "pending_restore", "rooms", "room_aliases", "robot_schedule_raw"]) expect(await getSetting(env.DB, key), key).toBeNull();
    expect(await observations()).toBe(0);
    expect(await getSetting(env.DB, "robot_schedule_changed_ms")).toBe(NOW); // the automation waits for a confirmation
    expect((await getSetting<{ times: string[] }>(env.DB, "config"))!.times).toEqual(["10:00"]);
    expect((await events()).some((e) => e.kind === "robot_changed")).toBe(true);
    // The Worker version with the old secret, still running for a moment, touches neither the robot nor the state.
    const p = { req: { mode: 1 }, requestedMs: NOW - 5 * MIN, attempts: 0, label: "x", mark: null };
    await putSetting(env.DB, "pending_start", p, NOW);
    await expect(client({}).prepare()).rejects.toThrow("with another robot");
    expect((await runTick(env.DB, tickDeps(client({}), clock))).ok).toBe(false);
    expect(await getSetting(env.DB, "pending_start")).toEqual(p);
    expect(await observations()).toBe(0);
  });

  it("is noticed after an upgrade too, when the saved login does not name its robot", async () => {
    const dropDid = () => env.DB.prepare("UPDATE settings SET value = json_remove(value, '$.did') WHERE key = 'session'").run();
    await leaveState();
    await dropDid();
    await client({}).prepare();
    expect((await getSetting<{ did: string }>(env.DB, "session"))!.did).toBe("111");
    expect(await getSetting(env.DB, "pending_restore")).toEqual({ x: 1 });
    await dropDid();
    await client({ issuedAt: 2000, did: "222" }).prepare();
    expect(await getSetting(env.DB, "pending_restore")).toBeNull();
  });

  it("times confirmed as the first thing after the login count", async () => {
    await leaveState();
    const next = client({ issuedAt: 2000, did: "222" });
    expect((await callTool("set_auto_dry", { times: ["10:00"] }, mcpDeps(next, clock))).isError).toBe(false);
    expect(await getSetting(env.DB, "robot_schedule_changed_ms")).toBe(NOW);
    clock.advance(MIN);
    await next.prepare();
    expect((await callTool("vacuum_status", {}, mcpDeps(next, clock))).data.automation.warning).toBeUndefined();
  });

  it("a new login with the same robot keeps everything", async () => {
    await leaveState();
    await client({ issuedAt: 2000 }).prepare();
    expect(await getSetting(env.DB, "pending_restore")).toEqual({ x: 1 });
    expect(await observations()).toBe(1);
  });

  it("is noticed before a tick or a tool uses the saved state", async () => {
    for (const act of [
      (c: CloudClient) => runTick(env.DB, tickDeps(c, clock)),
      (c: CloudClient) => callTool("start_cleaning", {}, mcpDeps(c, clock)),
      (c: CloudClient) => callTool("vacuum_command", { command: "wash_mop" }, mcpDeps(c, clock)),
    ]) {
      await resetDb();
      await leaveState();
      await act(client({ issuedAt: 2000, did: "222" }));
      expect(await getSetting(env.DB, "pending_restore")).toBeNull();
      expect(await getSetting(env.DB, "pending_start")).toBeNull();
    }
  });

  it("a saved login without a model is not taken for the X20 Max", () => {
    const { model: _, ...rest } = seed({});
    const read = readSeed(JSON.stringify(rest)).seed!;
    expect(read.model).toBe("");
    expect(profileOf(read.model)).toBeNull();
  });
});
