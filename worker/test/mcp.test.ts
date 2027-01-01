import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { isAllowedProps } from "../src/auth.ts";
import { AUTH_DAILY_CAP } from "../src/limits.ts";
import { handleMcp, mcpApiHandler } from "../src/mcp.ts";
import { APP_ID, APP_VERSION } from "../src/name.ts";
import { getConfig } from "../src/schedule.ts";
import { addEvent, getSetting, putSetting } from "../src/store.ts";
import { runTick } from "../src/watchdog.ts";
import { BASE, callTool, Clock, FakeRobot, mcpDeps, resetDb, tickDeps } from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 12, 14, 0);

describe("MCP tools", () => {
  let robot: FakeRobot;
  let clock: Clock;

  beforeEach(async () => {
    await resetDb();
    robot = new FakeRobot();
    clock = new Clock(NOW);
  });

  it("vacuum_status describes the robot, the automation and the login", async () => {
    robot.faults = [210030];
    const { data } = await callTool("vacuum_status", {}, mcpDeps(robot, clock));
    expect(data.robot.status).toBe("charged, on the dock");
    expect(data.robot.faults[0]).toContain("210030");
    expect(data.robot.mode).toBe("vacuum and mop");
    expect(data.automation.note).toContain("The time of the scheduled wet clean");
    expect(data.login.logged_in).toBe(false);
  });

  it("tests never get a Xiaomi session from worker/.dev.vars or .env", () => {
    // The test plugin loads those files like `wrangler dev`; vitest.config.ts pins the secret empty.
    expect(env.XIAOMI_SESSION).toBe("");
  });

  it("vacuum_status without a Xiaomi login explains what to do", async () => {
    const { data } = await callTool("vacuum_status", {}, mcpDeps(null, clock));
    expect(data.robot.error).toContain("xiaomi-login");
  });

  it("start_cleaning dry for the whole home switches the mode, starts and confirms", async () => {
    const { data } = await callTool("start_cleaning", { mode: "dry" }, mcpDeps(robot, clock));
    expect(data.result).toBe("started");
    expect(data.mode_will_be_restored).toBe("vacuum and mop");
    expect(robot.log).toEqual(["set 2.4=1", "action 2.1 []"]);
    expect(await getSetting(env.DB, "pending_restore")).toMatchObject({ mode: 3 });
  });

  it("start_cleaning in named rooms resolves the names and sends one comma-separated string", async () => {
    // Ukrainian on purpose: names in another script, with other upper and lower case.
    await callTool("name_room", { room_id: 5, name: "Коридор" }, mcpDeps(robot, clock));
    await callTool("name_room", { room_id: 7, name: "Кухня" }, mcpDeps(robot, clock));
    const { data } = await callTool("start_cleaning", { mode: "dry", rooms: ["коридор", "кухня"] }, mcpDeps(robot, clock));
    expect(data.result).toBe("started");
    expect(data.what).toContain("Коридор, Кухня");
    expect(robot.log).toContain('action 2.16 ["5,7"]');
  });

  it("retries a room clean with piid-tagged ids when the plain form is ignored", async () => {
    robot.roomsNeedTagged = true;
    await callTool("name_room", { room_id: 3, name: "bedroom" }, mcpDeps(robot, clock));
    const { data } = await callTool("start_cleaning", { mode: "wet", rooms: ["bedroom"] }, mcpDeps(robot, clock));
    expect(data.result).toBe("started");
    expect(robot.log).toContain('action 2.16 [{"piid":15,"value":"3"}]');
  });

  it("does not count an old room list in 2.40 as a start while the robot stays on the dock", async () => {
    await callTool("name_room", { room_id: 5, name: "Hallway" }, mcpDeps(robot, clock));
    robot.cleaningConfig = '{"rooms":[5],"clean_mode":1}'; // left from the last room clean
    robot.ignoreStarts = 2;
    const { data } = await callTool("start_cleaning", { mode: "dry", rooms: ["hallway"] }, mcpDeps(robot, clock));
    expect(data.result).toBe("accepted");
    expect(robot.log).toContain('action 2.16 [{"piid":15,"value":"5"}]');
    expect(await getSetting(env.DB, "pending_start")).not.toBeNull();
  });

  it("does not count 2.40 as a start while the status has not changed", async () => {
    await callTool("name_room", { room_id: 5, name: "Hallway" }, mcpDeps(robot, clock));
    robot.startSteps = [{ status: 9 }]; // the cloud fills 2.40 on accept, the robot does not move
    const { data } = await callTool("start_cleaning", { mode: "dry", rooms: ["hallway"] }, mcpDeps(robot, clock));
    expect(data.result).toBe("accepted");
  });

  it("warns when a dry room clean runs with the room's own wet settings", async () => {
    await callTool("name_room", { room_id: 5, name: "Hallway" }, mcpDeps(robot, clock));
    robot.startSteps = [{ status: 7, cleanMode: 3 }]; // pre-wash: the room is set to vacuum and mop in Mi Home
    const { data } = await callTool("start_cleaning", { mode: "dry", rooms: ["hallway"] }, mcpDeps(robot, clock));
    expect(data.detail).toContain('"vacuum and mop", not "dry (vacuum only)"');
    expect(data.detail).toContain("Mi Home");
  });

  describe("the mode in the first seconds after a start", () => {
    const fresh = () => (robot = new FakeRobot());
    const start = async (steps: typeof robot.startSteps, mode = "dry") => {
      await callTool("name_room", { room_id: 5, name: "Hallway" }, mcpDeps(robot, clock));
      robot.startSteps = steps;
      const from = clock.now();
      const { data } = await callTool("start_cleaning", { mode, rooms: ["hallway"] }, mcpDeps(robot, clock));
      expect(data.result).toBe("started");
      expect(robot.log.filter((l) => l.startsWith("action 2.16"))).toHaveLength(1);
      return { detail: data.detail as string, ms: clock.now() - from };
    };

    it("is no wrong mode when only 2.40 still shows the mode from before the start", async () => {
      expect(await start([{ status: 4, cleanMode: 3 }])).toEqual({ detail: "The robot started: vacuuming.", ms: 10_000 });
      fresh();
      expect(await start([{ status: 4, cleanMode: 3 }, { status: 4, cleanMode: 1 }])).toEqual({ detail: "The robot started: vacuuming.", ms: 10_000 });
      fresh();
      expect(await start([{ status: 4, cleanMode: 1 }])).toEqual({ detail: "The robot started: vacuuming.", ms: 5000 });
    });

    it("is no wrong mode when the robot changes to the requested one", async () => {
      expect((await start([{ status: 16, cleanMode: 3 }, { status: 16, cleanMode: 3 }, { status: 4, cleanMode: 3 }])).detail).toBe("The robot started: vacuuming.");
      fresh();
      expect((await start([{ status: 20, cleanMode: 1 }, { status: 20, cleanMode: 3 }], "wet")).detail).toBe("The robot started: going to wash the mop in the middle of a clean.");
    });

    it("is a wrong mode when it stays", async () => {
      const got = await start([{ status: 16, cleanMode: 3 }]);
      expect(got.detail).toBe('The robot started, but the mode is "vacuuming and mopping", not "dry (vacuum only)". Maybe the rooms have their own settings saved in Mi Home.');
      expect(got.ms).toBe(20_000);
      fresh();
      // The first look at the floor alone would be wrong here.
      expect((await start([{ status: 4, cleanMode: 3 }, { status: 16, cleanMode: 3 }])).detail).toContain('the mode is "vacuuming and mopping"');
      fresh();
      // Vacuuming fits "vacuum first, then mop", so only 2.40 tells.
      expect((await start([{ status: 4, cleanMode: 1 }], "dry_then_wet")).detail).toContain('the mode is "dry (vacuum only)", not "vacuum first, then mop"');
    });

    it("does not make the answer later than the limit when the robot sets off late", async () => {
      robot.wakeAfterPolls = 3; // seen on the floor after 15 s
      const got = await start([{ status: 16, cleanMode: 3 }]);
      expect(got).toMatchObject({ detail: expect.stringContaining('the mode is "vacuuming and mopping"'), ms: 25_000 });
    });

    it("warns about a room whose own mode is vacuum first, then mop, although it begins like a dry clean", async () => {
      expect((await start([{ status: 4, cleanMode: 4 }])).detail).toContain('the mode is "vacuum first, then mop", not "dry (vacuum only)"');
      fresh();
      expect((await start([{ status: 4, cleanMode: 4 }, { status: 4, cleanMode: 1 }])).detail).toBe("The robot started: vacuuming.");
      // A look in which only 2.40 does not read tells nothing new.
      fresh();
      const at = clock.now() + 14_000;
      const read = robot.getProps.bind(robot);
      robot.getProps = async (props) => (await read(props)).map((r) => (clock.now() >= at && r.siid === 2 && r.piid === 40 ? { siid: 2, piid: 40, code: -704042011 } : r));
      expect((await start([{ status: 4, cleanMode: 4 }])).detail).toContain('the mode is "vacuum first, then mop"');
    });

    it("warns on a model that shows the same status for every mode", async () => {
      robot.model = "xiaomi.vacuum.qv12cn";
      expect((await start([{ status: 4, cleanMode: 3 }])).detail).toContain('the mode is "vacuum and mop", not "dry (vacuum only)"');
    });

    it("takes vacuuming for the beginning of vacuum first, then mop, when 2.40 shows a mode with mopping from before the start", async () => {
      for (const cleanMode of [3, 2]) {
        fresh();
        expect(await start([{ status: 4, cleanMode }], "dry_then_wet"), `${cleanMode}`).toEqual({ detail: "The robot started: vacuuming.", ms: 10_000 });
      }
    });

    it("believes 2.40 also when it is corrected to just what it was before the start", async () => {
      robot.cleaningConfig = '{"rooms":[5],"clean_mode":1}'; // the same room was cleaned dry before
      expect((await start([{ status: 4, cleanMode: 4 }, { status: 4, cleanMode: 1 }])).detail).toBe("The robot started: vacuuming.");
      fresh();
      // Left as it was all the time: tells nothing about this clean, so what was seen on the floor counts.
      const read = robot.getProps.bind(robot);
      robot.getProps = async (props) => (await read(props)).map((r) => (r.siid === 2 && r.piid === 40 ? { ...r, value: '{"rooms":[5],"clean_mode":1}' } : r));
      expect((await start([{ status: 16 }, { status: 20 }])).detail).toContain('the mode is "vacuuming and mopping"');
    });

    it("needs two looks in a row at the right floor", async () => {
      const [wet, dry] = [{ status: 16, cleanMode: 3 }, { status: 4, cleanMode: 3 }];
      expect((await start([wet, dry, wet])).detail).toContain('the mode is "vacuuming and mopping"');
      fresh();
      expect((await start([dry, wet, dry, wet])).detail).toContain('the mode is "vacuuming and mopping"');
      fresh();
      expect((await start([wet, wet, wet, dry])).detail).toBe("The robot started: vacuuming."); // no time for another look: the last one counts
      fresh();
      expect((await start([wet, wet, dry, { status: 7 }])).detail).toBe("The robot started, but it is no longer cleaning the floor (now: washing the mop on the dock).");
      fresh();
      // The first look fitted the floor, the next one says nothing about the mode: seen against it only once.
      expect((await start([dry, wet, { status: 1 }])).detail).toBe("The robot started, but it is no longer cleaning the floor (now: idle).");
    });

    it("the last look counts also when the dock worked until the end", async () => {
      const dock = { status: 7, cleanMode: 3 };
      expect((await start([dock, dock, dock, dock, { status: 4, cleanMode: 1 }])).detail).toBe("The robot started: vacuuming.");
    });

    it("names a fault from before the start only when the robot stands still with it", async () => {
      for (const [status, says] of [[6, "(now: going to the dock)"], [15, "(now: error, little or no water in the clean water tank (210030))"]] as const) {
        fresh();
        robot.faults = [210030];
        expect((await start([{ status: 16, cleanMode: 1 }, { status }], "wet")).detail, `${status}`).toContain(says);
      }
    });

    it("when the robot leaves the floor meanwhile, the answer says what it does now, and names a mode seen twice", async () => {
      const wet = { status: 16, cleanMode: 3 };
      const gone = "The robot started, but it is no longer cleaning the floor";
      expect((await start([wet, { status: 1 }])).detail).toBe(`${gone} (now: idle).`);
      fresh();
      expect((await start([wet, wet, { status: 7 }])).detail).toBe(`${gone} (now: washing the mop on the dock). Before that the mode was "vacuuming and mopping", not "dry (vacuum only)". Maybe the rooms have their own settings saved in Mi Home.`);
      for (const [status, now] of [[15, "error"], [6, "going to the dock"], [5, "paused"]] as const) {
        fresh();
        expect((await start([{ status: 16, cleanMode: 1 }, { status, faults: [210030] }], "wet")).detail).toBe(`${gone} (now: ${now}, little or no water in the clean water tank (210030)).`);
      }
      fresh();
      const dry = { status: 4, cleanMode: 1 };
      expect((await start([dry, dry, { status: 15, faults: [210026] }], "wet")).detail).toBe(`${gone} (now: error, the mop holder is missing (210026)). Before that the mode was "vacuuming", not "vacuum and mop". Maybe the mop is not attached, or this is only the beginning of the clean.`);
    });

    it("stays a wrong mode when the robot does not answer, or shows an unknown status, at the end", async () => {
      const whole = 'The robot started, but the mode is "vacuuming and mopping", not "dry (vacuum only)". Maybe the rooms have their own settings saved in Mi Home.';
      for (const how of ["offline", "throws", "unknown"]) {
        fresh();
        const from = clock.now() + 12_000;
        const read = robot.getProps.bind(robot);
        robot.getProps = async (props) => {
          if (clock.now() < from) return read(props);
          if (how === "throws") throw new Error("no answer");
          return (await read(props)).map((r) => (how === "offline" ? { siid: r.siid, piid: r.piid, code: -704042011 } : r.siid === 2 && r.piid === 2 ? { ...r, value: 99 } : r));
        };
        expect((await start([{ status: 16, cleanMode: 3 }])).detail, how).toBe(whole);
      }
    });

    it("does not say that the robot is cleaning when a stop came meanwhile", async () => {
      for (const [command, room] of [["stop"], ["dock"], ["pause"], ["stop", "hallway"], ["dock", "hallway"], ["pause", "hallway"]]) {
        fresh();
        await callTool("name_room", { room_id: 5, name: "Hallway" }, mcpDeps(robot, clock));
        robot.startSteps = [{ status: 16, cleanMode: 3 }];
        const at = clock.now() + 7000;
        let sent = false;
        const sleep = async (ms: number) => {
          await clock.sleep(ms);
          if (sent || clock.now() < at) return;
          sent = true;
          await callTool("vacuum_command", { command }, mcpDeps(robot, clock));
        };
        const { data } = await callTool("start_cleaning", { mode: "dry", ...(room ? { rooms: [room] } : {}) }, mcpDeps(robot, clock, { sleep }));
        expect(data, `${command} ${room}`).toMatchObject({ result: "cancelled" });
        expect(data.detail, `${command} ${room}`).not.toContain("Careful");
        expect(await getSetting(env.DB, "pending_start")).toBeNull();
      }
    });

    it("looks no more once a stop came: that is for the one who sent the stop", async () => {
      robot.startSteps = [{ status: 16 }];
      const at = clock.now() + 7000;
      let asked = 0;
      const getProps = robot.getProps.bind(robot);
      const sleep = async (ms: number) => {
        await clock.sleep(ms);
        if (asked || clock.now() < at) return;
        await callTool("vacuum_command", { command: "stop" }, mcpDeps(robot, clock));
        robot.getProps = async (props) => (asked++, getProps(props));
        asked = 1;
      };
      const { data } = await callTool("start_cleaning", { mode: "dry" }, mcpDeps(robot, clock, { sleep }));
      expect(data).toMatchObject({ result: "cancelled", detail: expect.stringContaining("If the robot sets off all the same") });
      expect(asked).toBe(1); // none after the stop
    });
  });

  it("reports a wet start as failed when the station tried a pre-wash and the robot reports no water", async () => {
    robot.startSteps = [{ status: 12 }, { status: 9, faults: [210030] }];
    const { data } = await callTool("start_cleaning", { mode: "wet" }, mcpDeps(robot, clock));
    expect(data.result).toBe("failed");
    expect(data.detail).toContain("210030");
    expect(robot.log.filter((l) => l.startsWith("action"))).toEqual(["action 2.1 []"]);
    expect(await getSetting(env.DB, "pending_start")).toBeNull();
  });

  it("does not take a fault from before the command for a refusal while the station prepares the mop", async () => {
    robot.status = 15; // the scheduled wet clean was refused; the tank has been refilled since
    robot.faults = [210030]; // the robot has not checked the water again yet
    robot.startSteps = [{ status: 7 }, { status: 16, faults: [] }];
    const { data } = await callTool("start_cleaning", { mode: "wet" }, mcpDeps(robot, clock));
    expect(data.result).toBe("started");
    expect(robot.log.filter((l) => l.startsWith("action"))).toEqual(["action 2.1 []"]);
    expect(await getSetting(env.DB, "pending_start")).toBeNull();
  });

  it("reports a wet start as accepted while a fault from before the command is still listed during the pre-wash", async () => {
    robot.status = 15;
    robot.faults = [210030];
    robot.startSteps = [{ status: 7 }];
    const { data } = await callTool("start_cleaning", { mode: "wet" }, mcpDeps(robot, clock));
    expect(data.result).toBe("accepted");
    expect(await getSetting(env.DB, "pending_start")).not.toBeNull();
  });

  it("reports a wet start as failed when the robot goes back into the no-water error it had before", async () => {
    robot.status = 15;
    robot.faults = [210030]; // still no water
    robot.startSteps = [{ status: 12 }, { status: 15 }];
    const { data } = await callTool("start_cleaning", { mode: "wet" }, mcpDeps(robot, clock));
    expect(data.result).toBe("failed");
    expect(data.detail).toContain("Refill the water tank");
    expect(robot.log.filter((l) => l.startsWith("action"))).toEqual(["action 2.1 []"]);
  });

  it("reports a wet start as failed when the pre-wash ends back on the dock with the no-water fault it had before", async () => {
    robot.status = 9; // how the refused start above leaves the robot: idle on the dock, still out of water
    robot.faults = [210030];
    robot.startSteps = [{ status: 12 }, { status: 9, faults: [210030] }];
    const { data } = await callTool("start_cleaning", { mode: "wet" }, mcpDeps(robot, clock));
    expect(data.result).toBe("failed");
    expect(data.detail).toContain("210030");
    expect(data.detail).toContain("Refill the water tank");
    expect(robot.log.filter((l) => l.startsWith("action"))).toEqual(["action 2.1 []"]);
    expect(await getSetting(env.DB, "pending_start")).toBeNull();
  });

  it("reports a wet start as accepted, not started, while the station is still preparing the mop", async () => {
    robot.startSteps = [{ status: 7 }];
    const { data } = await callTool("start_cleaning", { mode: "wet" }, mcpDeps(robot, clock));
    expect(data.result).toBe("accepted");
    expect(data.detail).toContain("washing the mop on the dock");
    expect(robot.log.filter((l) => l.startsWith("action"))).toEqual(["action 2.1 []"]); // not sent again while the station works
    expect(await getSetting(env.DB, "pending_start")).not.toBeNull();
  });

  it("reports a wet start as started once the robot leaves the station for the floor", async () => {
    robot.startSteps = [{ status: 7 }, { status: 16 }];
    const { data } = await callTool("start_cleaning", { mode: "wet" }, mcpDeps(robot, clock));
    expect(data.result).toBe("started");
    expect(data.detail).toContain("vacuuming and mopping");
  });

  it("counts any floor status as a start, warns about the mode, and does not send the start again", async () => {
    for (const mode of ["wet", "mop_only"]) {
      robot = new FakeRobot();
      robot.startSteps = [{ status: 4 }];
      const { data } = await callTool("start_cleaning", { mode }, mcpDeps(robot, clock));
      expect(data.result).toBe("started");
      expect(data.detail).toContain('"vacuuming", not');
      expect(robot.log.filter((l) => l.startsWith("action"))).toEqual(["action 2.1 []"]);
      expect(await getSetting(env.DB, "pending_start")).toBeNull();
    }
  });

  it("refuses unknown rooms without starting anything", async () => {
    const res = await callTool("start_cleaning", { mode: "dry", rooms: ["garage"] }, mcpDeps(robot, clock));
    expect(res.isError).toBe(true);
    expect(res.text).toContain("garage");
    expect(robot.log.filter((l) => l.startsWith("action"))).toEqual([]);
  });

  it("does not take a bare number for a robot room id, and says not to guess ids", async () => {
    const res = await callTool("start_cleaning", { mode: "dry", rooms: ["3"] }, mcpDeps(robot, clock));
    expect(res.isError).toBe(true);
    expect(res.text).toContain("the numbers in Mi Home's default room names");
    expect(robot.log.filter((l) => l.startsWith("action"))).toEqual([]);
    const { data } = await callTool("start_cleaning", { mode: "dry", rooms: ["id 3"] }, mcpDeps(robot, clock));
    expect(data.result).toBe("started");
    expect(robot.log).toContain('action 2.16 ["3"]');
  });

  it("does not start when the robot is already cleaning or washing its mop mid-job", async () => {
    for (const status of [4, 7, 12, 11]) {
      robot.status = status;
      const { data } = await callTool("start_cleaning", { mode: "dry" }, mcpDeps(robot, clock));
      expect(data.result).toBe("busy");
    }
    expect(robot.log).toEqual([]);
  });

  it("asks instead of guessing when a name fits several rooms", async () => {
    await callTool("name_room", { room_id: 3, name: "Bedroom upstairs" }, mcpDeps(robot, clock));
    await callTool("name_room", { room_id: 5, name: "Bedroom downstairs" }, mcpDeps(robot, clock));
    const res = await callTool("start_cleaning", { mode: "dry", rooms: ["bedroom"] }, mcpDeps(robot, clock));
    expect(res.isError).toBe(true);
    expect(res.text).toContain("fits several rooms");
    expect(res.text).toContain("Bedroom upstairs (id 3)");
    expect(robot.log.filter((l) => l.startsWith("action"))).toEqual([]);
  });

  it("start_cleaning with a stronger suction restores it later", async () => {
    await callTool("start_cleaning", { mode: "dry", suction: "max" }, mcpDeps(robot, clock));
    expect(await getSetting(env.DB, "pending_restore")).toMatchObject({ mode: 3, setMode: 1, suction: 2, setSuction: 4 });
  });

  it("reports 'accepted' when the robot has not moved yet, and the cron follows up", async () => {
    robot.wakeAfterPolls = 100;
    const { data } = await callTool("start_cleaning", { mode: "dry" }, mcpDeps(robot, clock));
    expect(data.result).toBe("accepted");
    expect(await getSetting(env.DB, "pending_start")).not.toBeNull();
  });

  it("vacuum_command stop cancels a start the Worker would re-send", async () => {
    robot.wakeAfterPolls = 100;
    await callTool("start_cleaning", { mode: "dry" }, mcpDeps(robot, clock));
    const { data } = await callTool("vacuum_command", { command: "stop" }, mcpDeps(robot, clock));
    expect(data.ok).toBe(true);
    expect(robot.log).toContain("action 2.2 []");
    expect(await getSetting(env.DB, "pending_start")).toBeNull();
  });

  const emptyDust = () => callTool("vacuum_command", { command: "empty_dust" }, mcpDeps(robot, clock));
  const sentActions = () => robot.log.filter((l) => l.startsWith("action"));
  /** A cron tick now: keeps an observation of the robot. */
  const tick = () => runTick(env.DB, tickDeps(robot, clock));

  it("vacuum_command empty_dust has the dock take the dust while the robot is on it", async () => {
    for (const status of [1, 2, 9, 14]) {
      robot.log = [];
      robot.status = status;
      const { data } = await emptyDust();
      expect(data.ok, `status ${status}`).toBe(true);
      expect(sentActions()).toEqual(["action 2.18 []"]);
    }
  });

  it("vacuum_command empty_dust sends nothing while the robot is off the dock or the station is busy", async () => {
    for (const status of [4, 5, 6, 7, 12, 13, 16, 17]) {
      robot.log = [];
      robot.status = status;
      const { data } = await emptyDust();
      expect(data.ok, `status ${status}`).toBe(false);
      expect(data.detail).toContain("The command was not sent");
      expect(sentActions()).toEqual([]);
    }
  });

  it("vacuum_command empty_dust works in the no-water error, but not in another error that may be on the floor", async () => {
    await tick(); // the kept history shows the robot on the dock
    clock.advance(5 * 60_000);
    robot.status = 15;
    robot.faults = [210030];
    expect((await emptyDust()).data.ok).toBe(true);
    expect(sentActions()).toEqual(["action 2.18 []"]);
    robot.log = [];
    robot.faults = [210030, 320003];
    const { data } = await emptyDust();
    expect(data.ok).toBe(false);
    expect(data.detail).toContain("320003");
    expect(sentActions()).toEqual([]);
    robot.failProps.add("2.66");
    robot.faults = [210030];
    expect((await emptyDust()).data.ok).toBe(false);
    expect(sentActions()).toEqual([]);
  });

  it("vacuum_command empty_dust sends nothing in the no-water error when the robot may have left the dock before it", async () => {
    await tick(); // on the dock
    robot.status = 16;
    clock.advance(5 * 60_000);
    await tick(); // then cleaning on the floor
    robot.status = 15;
    robot.faults = [210024]; // ran out of water mid-floor
    clock.advance(5 * 60_000);
    const { data } = await emptyDust();
    expect(data.ok).toBe(false);
    expect(data.detail).toContain("it is not clear whether it is on the dock");
    expect(sentActions()).toEqual([]);
    // On the dock at the last tick, but the job mark read now is new: a job left the dock since.
    await resetDb();
    robot = new FakeRobot();
    await tick();
    robot.status = 15;
    robot.faults = [210030];
    robot.area = 900;
    robot.cleanS = 180;
    clock.advance(2 * 60_000);
    expect((await emptyDust()).data.ok).toBe(false);
    expect(sentActions()).toEqual([]);
  });

  it("vacuum_command empty_dust sends nothing in the no-water error when no kept status shows where the robot is", async () => {
    robot.status = 15;
    robot.faults = [210030];
    const { data } = await emptyDust();
    expect(data.ok).toBe(false);
    expect(data.detail).toContain("it is not clear whether it is on the dock");
    expect(sentActions()).toEqual([]);
  });

  it("vacuum_command empty_dust sends nothing when the status does not read, and reports a refusal", async () => {
    robot.failProps.add("2.2");
    expect((await emptyDust()).data.ok).toBe(false);
    expect(sentActions()).toEqual([]);
    robot.failProps.clear();
    robot.refuseActions.add("2.18");
    const { data } = await emptyDust();
    expect(data.ok).toBe(false);
    expect(data.detail).toContain("did not go through");
  });

  const request = (method: string, params: Record<string, unknown>) =>
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const toolCall = (name: string, args: Record<string, unknown>) => request("tools/call", { name, arguments: args });

  it("tells an app that connects its name and its version", async () => {
    const hello = request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    const answer = await (await handleMcp(hello, env, mcpDeps(robot, clock))).text();
    expect(JSON.parse(/"serverInfo":(\{[^}]*\})/.exec(answer)![1]!)).toEqual({ name: APP_ID, version: APP_VERSION });
  });

  it("start_cleaning is finished for an app that disconnected: its work is handed over to be kept", async () => {
    robot.wakeAfterPolls = 100;
    const kept: Promise<unknown>[] = [];
    const res = await handleMcp(toolCall("start_cleaning", { mode: "wet" }), env, mcpDeps(robot, clock), (work) => kept.push(work));
    await res.body!.cancel();
    expect(kept).toHaveLength(1);
    await kept[0];
    expect(await getSetting(env.DB, "pending_start")).toMatchObject({ req: { mode: 3 } });
  });

  it("the Worker keeps that work alive with waitUntil, also when a tool fails", async () => {
    const kept: Promise<unknown>[] = [];
    const ctx = { props: { githubId: 1234567 }, waitUntil: (work: Promise<unknown>) => void kept.push(work), passThroughOnException() {} } as unknown as ExecutionContext;
    for (const name of ["vacuum_history", "list_rooms"]) await (await mcpApiHandler.fetch(toolCall(name, {}), env, ctx)).text(); // no login: list_rooms fails
    expect(kept).toHaveLength(2);
    expect((await Promise.all(kept)).map((r) => (r as { isError?: boolean }).isError ?? false)).toEqual([false, true]);
  });

  it("start_cleaning and vacuum_command have no fields that are for the panel only", async () => {
    const { data } = await callTool("start_cleaning", { mode: "dry" }, mcpDeps(robot, clock));
    for (const key of ["wrongMode", "stoppedByHand", "gone"]) expect(data).not.toHaveProperty(key);
    await putSetting(env.DB, "pending_start", { label: "x" }, 1);
    robot.ignoreHalts = 9;
    const stop = (await callTool("vacuum_command", { command: "stop" }, mcpDeps(robot, clock))).data;
    expect(Object.keys(stop)).toEqual(["ok", "obeyed", "detail"]);
  });

  it("vacuum_command empty_dust leaves a start the Worker would re-send alone", async () => {
    robot.wakeAfterPolls = 100;
    await callTool("start_cleaning", { mode: "dry" }, mcpDeps(robot, clock));
    robot.status = 9;
    await emptyDust();
    expect(await getSetting(env.DB, "pending_start")).not.toBeNull();
  });

  it("list_rooms shows ids and given names", async () => {
    await callTool("name_room", { room_id: 5, name: "Hallway" }, mcpDeps(robot, clock));
    const { data } = await callTool("list_rooms", {}, mcpDeps(robot, clock));
    expect(data.rooms).toEqual([
      { id: 3, name: null, name_in_mi_home: null },
      { id: 5, name: "Hallway", name_in_mi_home: null },
      { id: 7, name: null, name_in_mi_home: null },
    ]);
    expect(data.note).toContain("without a name");
  });

  it("a room name that was given before the map was rebuilt does not lead to a room of the new map", async () => {
    await callTool("name_room", { room_id: 5, name: "Hallway" }, mcpDeps(robot, clock));
    robot.mapUid = 78;
    clock.advance(25 * 60 * 60_000); // the saved list of rooms is read anew
    const { text } = await callTool("list_rooms", {}, mcpDeps(robot, clock));
    expect(text).not.toContain("Hallway");
    expect(text).toContain("The map was rebuilt");
    expect((await callTool("start_cleaning", { mode: "dry", rooms: ["Hallway"] }, mcpDeps(robot, clock))).isError).toBe(true);
    expect(robot.log.filter((l) => l.startsWith("action "))).toEqual([]);
  });

  it("start_cleaning does not download the map while a cut-off read blocks it", async () => {
    await putSetting(env.DB, "rooms_map_attempt", { atMs: NOW - 5 * 60_000, mapUid: "77" }, NOW);
    const res = await callTool("start_cleaning", { rooms: ["kitchen"] }, mcpDeps(robot, clock));
    expect(res.isError).toBe(true);
    expect(robot.log.some((l) => l.includes("get_interim_file_url"))).toBe(false);
  });

  it("start_cleaning reads a broken map at most once, and not again within the retry time", async () => {
    const maps = () => robot.log.filter((l) => l.includes("get_interim_file_url")).length;
    expect((await callTool("start_cleaning", { rooms: ["kitchen"] }, mcpDeps(robot, clock))).isError).toBe(true);
    expect(maps()).toBe(1);
    clock.advance(5 * 60_000);
    expect((await callTool("start_cleaning", { rooms: ["kitchen"] }, mcpDeps(robot, clock))).isError).toBe(true);
    expect(maps()).toBe(1);
  });

  it("start_cleaning leaves suction alone when the current suction cannot be read", async () => {
    robot.failProps.add("2.9");
    const { data } = await callTool("start_cleaning", { mode: "dry", suction: "max" }, mcpDeps(robot, clock));
    expect(robot.log.some((l) => l.startsWith("set 2.9"))).toBe(false);
    expect(data.steps.join(" ")).toContain("suction was not changed: the current value could not be read");
    expect(data.result).toBe("started");
  });

  it("start_cleaning does not claim a suction change the robot refused", async () => {
    robot.refuseSet.add("2.9");
    const { data } = await callTool("start_cleaning", { mode: "mop_only", suction: "max" }, mcpDeps(robot, clock));
    expect(data.result).toBe("started");
    expect(data.steps[0]).toContain("mode: mop only");
    expect(data.steps[0]).toContain("suction was not changed: code -4001");
    expect(data.steps.join(" ")).not.toContain("max");
  });

  it("name_room rejects an id the robot does not have", async () => {
    const res = await callTool("name_room", { room_id: 42, name: "x" }, mcpDeps(robot, clock));
    expect(res.isError).toBe(true);
  });

  it("set_auto_dry saves times, days and trigger and shows the next check", async () => {
    const { data } = await callTool("set_auto_dry", { times: ["9:30"], days: ["weekdays"], trigger: "water" }, mcpDeps(robot, clock));
    expect(data.wet_schedule_times).toEqual(["09:30"]);
    expect(data.days).toBe("Mon, Tue, Wed, Thu, Fri");
    expect(data.next_check).toBe("Mon 2026-12-14 09:40");
    const cfg = await getConfig(env.DB);
    expect(cfg.trigger).toBe("water");
    expect(Object.keys(cfg.addedMs).sort()).toEqual(["1@09:30", "2@09:30", "3@09:30", "4@09:30", "5@09:30"]);
    expect(Object.values(cfg.addedMs)).toEqual(Array(5).fill(NOW));
    const bad = await callTool("set_auto_dry", { times: ["25:00"] }, mcpDeps(robot, clock));
    expect(bad.isError).toBe(true);
  });

  it("set_auto_dry says when new times or days replaced the saved ones instead of adding to them", async () => {
    await callTool("set_auto_dry", { times: ["18:00"] }, mcpDeps(robot, clock));
    const { data } = await callTool("set_auto_dry", { times: ["10:00"], days: ["sat"] }, mcpDeps(robot, clock));
    expect(data.wet_schedule_times).toEqual(["10:00"]);
    expect(data.replaced).toContain("18:00");
    expect(data.replaced).toContain("Sat");
    const added = await callTool("set_auto_dry", { times: ["10:00", "18:00"], days: ["daily"] }, mcpDeps(robot, clock));
    expect(added.data.replaced).toBeUndefined();
  });

  it("vacuum_status warns when the robot's own schedule changed after the automation was set", async () => {
    await callTool("set_auto_dry", { times: ["10:00"] }, mcpDeps(robot, clock));
    await putSetting(env.DB, "robot_schedule_changed_ms", NOW + 60_000, NOW + 60_000);
    clock.advance(120_000);
    const { data } = await callTool("vacuum_status", {}, mcpDeps(robot, clock));
    expect(data.automation.warning).toContain("The schedule in the robot itself changed");
  });

  for (const [tz, words] of [["", "is not set"], ["Kyiv", '"Kyiv" is not the name of a time zone']] as const) {
    it(`with TIMEZONE "${tz}" the tools answer, and say what is wrong and where to set it`, async () => {
      const deps = mcpDeps(robot, clock, { tz });
      const saved = await callTool("set_auto_dry", { times: ["10:00"] }, deps);
      expect(saved.data).toMatchObject({ wet_schedule_times: ["10:00"], next_check: null });
      expect((await getConfig(env.DB)).times).toEqual(["10:00"]);
      const status = (await callTool("vacuum_status", {}, deps)).data;
      expect(status).toMatchObject({ now: "Sat 2026-12-12 14:00", time_zone: "UTC", robot: { battery_percent: 100 }, automation: { next_check: null } });
      const history = (await callTool("vacuum_history", {}, deps)).data;
      for (const text of [saved.data.warning, status.automation.warning, history.note]) {
        expect(text).toContain("TIMEZONE");
        expect(text).toContain(words);
        expect(text).toContain('"Europe/Berlin"');
        expect(text).toContain("worker/wrangler.jsonc");
      }
    });
  }

  it("vacuum_status names the time zone of the times", async () => {
    const { data } = await callTool("vacuum_status", {}, mcpDeps(robot, clock));
    expect(data).toMatchObject({ now: "Sat 2026-12-12 16:00", time_zone: "Europe/Kyiv" });
    expect(data.automation.warning).toBeUndefined();
  });

  it("start_cleaning takes no empty list of rooms for the whole home", async () => {
    const res = await callTool("start_cleaning", { mode: "dry", rooms: [] }, mcpDeps(robot, clock)).catch(() => ({ isError: true }));
    expect(res.isError).toBe(true);
    expect(robot.log).toEqual([]);
  });

  it("vacuum_history lists what happened", async () => {
    await addEvent(env.DB, NOW - 60_000, "auto_dry", "A dry clean of the whole home was started.");
    await env.DB.prepare("INSERT INTO slots (key, at_ms, outcome, detail, decided_ms) VALUES ('2026-12-12T10:00', ?, 'dry_started', 'ok', ?)")
      .bind(NOW - 4 * 3_600_000, NOW)
      .run();
    const { data } = await callTool("vacuum_history", {}, mcpDeps(robot, clock));
    expect(data.events[0].what).toBe("A dry clean of the whole home was started.");
    expect(data.scheduled_cleans).toEqual([{ scheduled: "Sat 2026-12-12 12:00", outcome: "dry_started", detail: "ok" }]);
  });
});

describe("access", () => {
  const ALLOWED_ID = 1234567;

  beforeEach(async () => {
    await resetDb();
  });

  it("/mcp without a token is refused", async () => {
    const res = await SELF.fetch(`${BASE}/mcp`, { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
  });

  it("only the allowed GitHub account (by numeric id) reaches the tools", async () => {
    const req = () =>
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
    const ctx = (props: unknown) => ({ props, waitUntil() {}, passThroughOnException() {} }) as unknown as ExecutionContext;
    expect((await mcpApiHandler.fetch(req(), env, ctx({ githubId: 1, login: "octo-owner" }))).status).toBe(401);
    expect((await mcpApiHandler.fetch(req(), env, ctx({ login: "octo-owner" }))).status).toBe(401);
    const ok = await mcpApiHandler.fetch(req(), env, ctx({ githubId: ALLOWED_ID, login: "renamed" }));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("start_cleaning");
  });

  it("checks GitHub and Google identities on every request, old GitHub grants included", async () => {
    const google = { provider: "google", sub: "109876543210987654321", email: "friend@example.com", name: null };
    // vitest.config.ts: ALLOWED_GOOGLE_EMAILS = " Friend@Example.com , ,second@example.org"
    const allowed = [
      { githubId: ALLOWED_ID, login: "octo-owner", name: "Owner" }, // a grant written before Google sign-in existed
      { provider: "github", githubId: ALLOWED_ID, login: "octo-owner", name: null },
      google,
      { ...google, email: " FRIEND@example.COM " },
      { ...google, sub: "1", email: "second@example.org" },
    ];
    const refused = [
      undefined,
      null,
      "x",
      {},
      { githubId: String(ALLOWED_ID), login: "octo-owner" },
      { provider: "google", githubId: ALLOWED_ID, login: "octo-owner" }, // a Google grant never passes as GitHub
      { provider: "other", githubId: ALLOWED_ID },
      { ...google, email: "stranger@example.com" },
      { ...google, email: "friend@example.com.evil.example" },
      { ...google, email: "" },
      { ...google, email: undefined },
      { ...google, sub: "" },
      { ...google, sub: undefined },
    ];
    for (const props of allowed) expect(isAllowedProps(props, env), JSON.stringify(props)).toBe(true);
    for (const props of refused) expect(isAllowedProps(props, env), JSON.stringify(props)).toBe(false);

    // Google turned off (any of its three secrets empty): no Google identity passes, GitHub still does.
    for (const off of [{ GOOGLE_CLIENT_ID: " " }, { GOOGLE_CLIENT_SECRET: "" }, { ALLOWED_GOOGLE_EMAILS: " , " }, { ALLOWED_GOOGLE_EMAILS: undefined }]) {
      const e = { ...env, ...off };
      expect(isAllowedProps(google, e), JSON.stringify(off)).toBe(false);
      expect(isAllowedProps(allowed[0], e), JSON.stringify(off)).toBe(true);
    }
    // The address removed from the list: refused at once.
    expect(isAllowedProps(google, { ...env, ALLOWED_GOOGLE_EMAILS: "second@example.org" })).toBe(false);

    // And at /mcp itself.
    const req = () =>
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
    const ctx = (props: unknown) => ({ props, waitUntil() {}, passThroughOnException() {} }) as unknown as ExecutionContext;
    expect((await mcpApiHandler.fetch(req(), env, ctx(google))).status).toBe(200);
    expect((await mcpApiHandler.fetch(req(), { ...env, ALLOWED_GOOGLE_EMAILS: "second@example.org" }, ctx(google))).status).toBe(401);
    expect((await mcpApiHandler.fetch(req(), env, ctx({ ...google, email: "stranger@example.com" }))).status).toBe(401);
  });

  it("client registration accepts only Claude's and ChatGPT's redirect addresses", async () => {
    const register = (uris: string[]) =>
      SELF.fetch(`${BASE}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: uris, client_name: "x", token_endpoint_auth_method: "none" }),
      });
    expect((await register(["https://evil.example/cb"])).status).toBe(400);
    expect((await register([])).status).toBe(400);
    expect((await register(["https://claude.ai/api/mcp/auth_callback"])).status).toBe(201);
    expect((await register(["https://chatgpt.com/connector_platform_oauth_redirect"])).status).toBe(201);
    expect((await register(["https://chatgpt.com/somewhere/else"])).status).toBe(400);
  });

  it("limits sign-in and registration requests per address", async () => {
    // Miniflare counts in wall-clock minutes, so the count can start again in the middle of the loop.
    // That can only delay the first refusal; 21 requests always put 11 into one of the two minutes.
    const minute = () => Math.floor(Date.now() / 60_000);
    const firstMinute = minute();
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++) {
      const res = await SELF.fetch(`${BASE}/authorize?client_id=nobody`, { headers: { "CF-Connecting-IP": "203.0.113.9" } });
      statuses.push(res.status);
      await res.body?.cancel();
    }
    expect(statuses.slice(0, 10)).not.toContain(429);
    expect(statuses).toContain(429);
    if (minute() === firstMinute) expect(statuses.indexOf(429)).toBe(10);
  });

  it("caps sign-in requests per day for everyone together", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const get = (ip: string) => SELF.fetch(`${BASE}/authorize?client_id=nobody`, { headers: { "CF-Connecting-IP": ip } });
    const first = await get("198.51.100.1");
    await first.body?.cancel();
    expect(first.status).not.toBe(429);
    expect((await env.DB.prepare("SELECT n FROM auth_budget WHERE day = ?").bind(day).first<{ n: number }>())!.n).toBe(1);
    await env.DB.prepare("UPDATE auth_budget SET n = ? WHERE day = ?").bind(AUTH_DAILY_CAP, day).run();
    const refused = await get("198.51.100.2");
    expect(refused.status).toBe(429);
    expect(await refused.text()).toContain("00:00 UTC");
    // Until 00:00 UTC, but never under a minute (exactly 60 in the last minute of the day).
    expect(Number(refused.headers.get("Retry-After"))).toBeGreaterThanOrEqual(60);
    expect((await env.DB.prepare("SELECT n FROM auth_budget WHERE day = ?").bind(day).first<{ n: number }>())!.n).toBe(AUTH_DAILY_CAP);
    // A connector that is already signed in is not affected: /mcp and /token are not counted.
    const mcp = await SELF.fetch(`${BASE}/mcp`, { method: "POST", body: "{}" });
    expect(mcp.status).toBe(401);
  });
});
