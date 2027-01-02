// What the program keeps in the table settings when two requests change it at the same moment.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { type AutoDryArgs, saveAutoDry } from "../src/actions.ts";
import { getAliases, setAlias } from "../src/rooms.ts";
import { DEFAULT_CONFIG, getConfig, saveConfig } from "../src/schedule.ts";
import { forgetRobot } from "../src/store.ts";
import { callTool, Clock, FakeRobot, hookedDb, mcpDeps, resetDb } from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 12, 8, 0);
const MIN = 60_000;
let robot: FakeRobot;
let clock: Clock;
beforeEach(async () => {
  await resetDb();
  robot = new FakeRobot();
  clock = new Clock(NOW);
});

/** The database, and `other` right after the first question to it: another request saves something between the reading and the writing. */
function between(other: () => Promise<unknown>, times = 1): D1Database {
  return hookedDb(async (ask) => {
    const answer = await ask();
    if (times-- > 0) await other();
    return answer;
  });
}

describe("two changes of the automation at the same moment", () => {
  const save = (args: AutoDryArgs, db = env.DB) => saveAutoDry(db, mcpDeps(robot, clock), args);

  it("both stay, and the answer tells what is saved now", async () => {
    await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"] }, 0);
    const { before, config } = await save({ suction: "max" }, between(() => save({ times: ["11:00"], wait_minutes: 20 })));
    expect(config).toMatchObject({ times: ["11:00"], waitMinutes: 20, suction: 4, addedMs: { "6@11:00": NOW } });
    expect(await getConfig(env.DB)).toEqual(config);
    expect(before).toMatchObject({ times: ["11:00"], suction: null }); // else the answer would name 10:00 as removed by this request
  });

  it("turned off by one of them, it stays off", async () => {
    await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"] }, 0);
    await save({ trigger: "water" }, between(() => save({ enabled: false })));
    expect(await getConfig(env.DB)).toMatchObject({ enabled: false, trigger: "water" });
  });

  it("the first two ever both stay too", async () => {
    await save({ suction: "max" }, between(() => save({ times: ["10:00"] })));
    expect(await getConfig(env.DB)).toMatchObject({ times: ["10:00"], suction: 4 });
  });

  it("when others come all the time, it says that nothing was saved", async () => {
    let minutes = 5;
    await expect(save({ suction: "max" }, between(() => save({ wait_minutes: ++minutes }), Infinity))).rejects.toThrow("Nothing was saved");
    expect(await getConfig(env.DB)).toMatchObject({ waitMinutes: minutes, suction: null });
  });

  it("three that Claude asks for at once all stay", async () => {
    const ask = (args: AutoDryArgs) => callTool("set_auto_dry", args, mcpDeps(robot, clock));
    await Promise.all([ask({ times: ["10:00"] }), ask({ suction: "max" }), ask({ wait_minutes: 20 })]);
    expect(await getConfig(env.DB)).toMatchObject({ times: ["10:00"], suction: 4, waitMinutes: 20 });
  });
});

describe("two room names given at the same moment", () => {
  const name = (id: number, text: string | null, db = env.DB) => setAlias(db, "77", id, text, NOW);

  it("both stay", async () => {
    await name(3, "Kitchen", between(() => name(5, "Hall")));
    expect(await getAliases(env.DB)).toEqual({ mapUid: "77", names: { 3: "Kitchen", 5: "Hall" } });
    await name(3, null, between(() => name(7, "Office")));
    expect((await getAliases(env.DB)).names).toEqual({ 5: "Hall", 7: "Office" });
  });

  it("the names of a robot that is forgotten meanwhile do not come back", async () => {
    await name(3, "Kitchen");
    await name(5, "Hall", between(() => forgetRobot(env.DB, NOW + MIN)));
    expect((await getAliases(env.DB)).names).toEqual({ 5: "Hall" });
  });
});
