// Messages to the owner's phone. No test sends one: `post` stands for the server behind ALERT_URL.
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand, startCleaning } from "../src/actions.ts";
import { alertAddress, sendAlerts } from "../src/alerts.ts";
import { DEFAULT_CONFIG, getConfig } from "../src/schedule.ts";
import { CloudClient, type Seed } from "../src/session.ts";
import { addEvent, type Alert, deleteSetting, getSetting, putSetting } from "../src/store.ts";
import { runTick, type TickDeps, type TickReport } from "../src/watchdog.ts";
import { b64, utf8 } from "../src/xiaomi.ts";
import { Clock, dbWith, failingDb, FakeRobot, mcpDeps, resetDb, saveConfig, tickDeps } from "./helpers.ts";

const ADDRESS = "https://ntfy.example/secret-topic";
const AT_10 = Date.UTC(2026, 11, 12, 8, 0); // the scheduled clean: 10:00 in Kyiv
const MIN = 60_000;
const HOUR = 60 * MIN;
const ON = "Alerts are on. A message comes only when something needs you.";
const LOGIN = "The Xiaomi login has expired. Sign in again on your computer with a new QR code.";
const DRY = "A scheduled clean did not start, and the dry clean instead of it came to nothing. The history in the panel says why.";
const CHECK = "The automatic check does not work: the same error came twice in a row. The history in the panel names it.";
const AWAY = "The robot has not been reached for an hour. Until it is, no dry clean starts by itself. The panel says more.";
const BACK = "The robot can be reached again.";
const SCHEDULE = "The schedule in the robot has changed. Check the times in the panel and press Save: until then no dry clean starts by itself.";
const NOT_REACHED = "the server could not be reached (a wrong name, a certificate that is not accepted, or no answer within 10 seconds)";
const FINE: TickReport = { ok: true, status: 9, acted: false };

/** The messages that got through. */
let sent: string[];
let asked: { url: string; init: RequestInit }[];
/** What the server answers; an error: nothing. */
let answer: () => Promise<Response>;
const post = async (url: unknown, init?: RequestInit) => {
  asked.push({ url: String(url), init: init! });
  const res = await answer();
  if (res.ok) sent.push(init!.body as string);
  return res;
};
const alerts = (now: number, report = FINE, { url = ADDRESS, language, db = env.DB }: { url?: string; language?: string; db?: D1Database } = {}) => sendAlerts(db, url, language, report, now, post);
const line = (at: number, alert?: Alert) => addEvent(env.DB, at, "x", "In the end the robot did not start (dry clean: Kitchen).", { alert });
const login = (at: number) => line(at, "login");

beforeEach(async () => {
  await resetDb();
  [sent, asked] = [[], []];
  answer = async () => new Response("ok");
});

describe("where messages may go", () => {
  const taken = (url: string, atHome: boolean) => "url" in alertAddress(url, atHome);

  it("to https; at home also to http in the same network, and nowhere else", () => {
    for (const url of [ADDRESS, "https://ntfy.example/t?auth=QmVhcmVy", " https://192.168.1.5/t\n"]) expect([url, taken(url, false), taken(url, true)]).toEqual([url, true, true]);
    for (const url of ["http://ntfy/t", "http://localhost:8090/t", "http://127.0.0.1/t", "http://192.168.1.5/t", "http://10.0.0.2/t", "http://172.16.0.1/t", "http://172.31.0.1/t", "http://server.local/t", "http://nas.home.arpa/t"]) {
      expect([url, taken(url, false), taken(url, true)]).toEqual([url, false, true]);
    }
    for (const url of ["http://ntfy.example/t", "http://10.example.com/t", "http://192.168.1.5.example.com/t", "http://192.169.1.5/t", "http://172.32.0.1/t", "http://8.8.8.8/t", "ntfy.example/t", "secret-topic", "ftp://ntfy/t", "https://me:secret@ntfy.example/t"]) {
      expect([url, taken(url, false), taken(url, true)]).toEqual([url, false, false]);
    }
  });

  it("what is wrong with an address is said without it", () => {
    for (const home of [true, false]) expect(JSON.stringify(alertAddress("http://me:secret@ntfy.example/secret-topic", home))).not.toMatch(/secret|example/);
  });
});

describe("sending", () => {
  it("says first that alerts are on, and nothing about what happened before", async () => {
    await login(1);
    await alerts(10);
    await alerts(20);
    expect(sent).toEqual([ON]);
  });

  it("is one short request in plain text that follows no redirect and has an end", async () => {
    const limit = vi.spyOn(AbortSignal, "timeout");
    await alerts(1);
    await login(2);
    await line(2, "dry");
    await alerts(3);
    expect(asked).toHaveLength(2);
    expect(limit.mock.calls).toEqual([[10_000], [10_000]]);
    limit.mockRestore();
    expect(asked[1]).toEqual({ url: ADDRESS, init: { method: "POST", body: `${LOGIN}\n${DRY}`, headers: { Title: "RoboVacuum Assistant" }, redirect: "manual", signal: expect.any(AbortSignal) } });
  });

  it("says the same thing once a day at most, and nothing about a line without a mark", async () => {
    await alerts(0);
    for (const h of [0, 1, 7, 19]) {
      await line(h * HOUR, "dry");
      await line(h * HOUR);
      await alerts(h * HOUR + 1);
    }
    await alerts(24 * HOUR - 2 * MIN); // the day is over, but what happened in it is old
    expect(sent).toEqual([ON, DRY]);
    // The clean of the next day, and the check came a little earlier in it.
    await line(24 * HOUR - MIN, "dry");
    await alerts(24 * HOUR - MIN);
    expect(sent).toEqual([ON, DRY, DRY]);
  });

  it("a login that expires once more is news on the same day too: it had worked in between", async () => {
    await alerts(0);
    for (const h of [1, 2]) {
      await login(h * HOUR);
      await alerts(h * HOUR);
    }
    expect(sent).toEqual([ON, LOGIN, LOGIN]);
  });

  for (const [name, fails, why] of [
    ["refuses for now", async () => new Response("slow down", { status: 429 }), "the server answered HTTP 429"],
    ["is broken", async () => new Response("x", { status: 503 }), "the server answered HTTP 503"],
    ["sends it elsewhere", async () => new Response(null, { status: 301, headers: { Location: "https://elsewhere.example" } }), "the server answered HTTP 301"],
    ["does not answer", async () => Promise.reject(new Error(`no answer from ${ADDRESS}`)), NOT_REACHED],
  ] as const) {
    it(`a server that ${name}: the next check tries again, and nothing is lost`, async () => {
      const works = answer;
      answer = fails;
      expect(await alerts(0)).toBe(`${why}. The next check tries again`);
      await login(1);
      await login(2); // and a second time before the first is told: one sentence says both
      expect(await alerts(5 * MIN)).toBe(`${why}. The next check tries again`);
      answer = works;
      expect(await alerts(10 * MIN)).toBeNull();
      await alerts(15 * MIN);
      expect(sent).toEqual([`${ON}\n${LOGIN}`]);
      expect(asked).toHaveLength(3);
    });
  }

  it("two checks at the same moment send a message once", async () => {
    await alerts(0);
    await login(1);
    // The second one comes after the first has read what there is to tell, then while the server has not answered yet.
    await alerts(2, FINE, { db: dbWith("UPDATE settings SET value", () => alerts(2)) });
    expect(sent).toEqual([ON, LOGIN]);
    await line(3, "dry");
    answer = async () => {
      answer = async () => new Response("ok");
      await alerts(4 + 10_000); // so long the first one may wait for the server
      return new Response("ok");
    };
    await alerts(4);
    expect(sent).toEqual([ON, LOGIN, DRY]);
  });

  it("another address gets the first message too, and no old news", async () => {
    await alerts(0);
    await login(1);
    await alerts(2, FINE, { url: "https://ntfy.example/another-topic" });
    await alerts(3, FINE, { url: "https://ntfy.example/another-topic" });
    expect(sent).toEqual([ON, ON]);
  });

  it("speaks Ukrainian when asked, and English for anything else", async () => {
    for (const language of ["uk", " UK\n", "en", "de", ""]) {
      await resetDb();
      await alerts(0, FINE, { language });
    }
    expect(sent).toEqual([...Array<string>(2).fill("Сповіщення ввімкнено. Повідомлення приходить, лише коли потрібні ви."), ON, ON, ON]);
  });

  it("has every sentence in Ukrainian too", async () => {
    const uk = { language: "uk" };
    const failed = (error: string, broken?: true): TickReport => ({ ok: false, status: null, acted: false, error, broken });
    await alerts(0, FINE, uk);
    await putSetting(env.DB, "robot_schedule_changed_ms", 1, 1);
    for (const alert of ["login", "dry", "moving", "schedule"] as const) await line(1, alert);
    await alerts(1, failed("a", true), uk);
    await alerts(2, failed("a", true), uk);
    await putSetting(env.DB, "cloud_error", { message: "x", sinceMs: 3, lastEventMs: 3 }, 3);
    await alerts(HOUR, failed("no answer"), uk);
    await alerts(HOUR + 3, failed("no answer"), uk);
    await deleteSetting(env.DB, "cloud_error");
    await alerts(HOUR + 4, FINE, uk);
    expect(sent.join("\n").split("\n")).toEqual([
      "Сповіщення ввімкнено. Повідомлення приходить, лише коли потрібні ви.",
      "Вхід у Xiaomi закінчився. Увійдіть на комп'ютері ще раз за новим QR-кодом.",
      "Прибирання за розкладом не почалося, а із сухим замість нього нічого не вийшло. Причина є в історії в панелі.",
      "Автоматичне прибирання зупинили саме тоді, коли воно починалося, тож робот ще може поїхати. Якщо він прибирає, натисніть «Стоп» ще раз.",
      "Розклад у самому роботі змінився. Перевірте час у панелі й натисніть «Зберегти»: доти сухе прибирання саме не запуститься.",
      "Автоматична перевірка не працює: та сама помилка двічі поспіль. Вона є в історії в панелі.",
      "З роботом немає зв'язку вже годину. Доки його немає, сухе прибирання саме не запуститься. Докладніше в панелі.",
      "Зв'язок із роботом знову є.",
    ]);
  });

  it("the address is not in the database", async () => {
    await alerts(0);
    await login(1);
    answer = async () => Promise.reject(new Error(ADDRESS));
    await alerts(2);
    const { results } = await env.DB.prepare("SELECT value AS text FROM settings UNION ALL SELECT message || data FROM events").all();
    expect(results).toHaveLength(2);
    expect(JSON.stringify(results)).not.toMatch(/ntfy|secret|topic/);
    expect((await getSetting(env.DB, "alerts"))!.address).toMatch(/^.{6}==$/);
  });
});

describe("what needs the owner", () => {
  let robot: FakeRobot;
  let clock: Clock;
  beforeEach(async () => {
    robot = new FakeRobot();
    clock = new Clock(AT_10 - 30 * MIN);
    await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"] }, 0);
  });
  /** One check and the message after it, as the timer does it. Returns what was sent for it. */
  async function check(over: Partial<TickDeps> = {}, db = env.DB): Promise<string[]> {
    const before = sent.length;
    const report = await runTick(db, tickDeps(robot, clock, over));
    expect(await alerts(clock.t, report)).toBeNull();
    clock.t += 5 * MIN;
    return sent.slice(before);
  }
  /** All checks up to `until`. */
  async function checks(until: number, db = env.DB): Promise<string[]> {
    const before = sent.length;
    while (clock.t <= until) await check({}, db);
    return sent.slice(before);
  }
  const noAnswer = () => {
    robot.getProps = async () => Promise.reject(new Error("no answer"));
  };

  it("nothing, when a missed clean is replaced by a dry one, or a start of the owner comes to nothing", async () => {
    expect(await checks(AT_10 + 30 * MIN)).toEqual([ON]);
    expect(robot.status).toBe(4);
    robot.finish();
    robot.ignoreStarts = 99;
    await startCleaning(env.DB, mcpDeps(robot, clock), { mode: "dry", rooms: ["id 5"] });
    expect(await checks(clock.t + HOUR)).toEqual([]);
    expect(await env.DB.prepare("SELECT 1 AS hit FROM events WHERE kind = 'start_failed'").first()).toEqual({ hit: 1 });
  });

  it("login: Xiaomi does not accept it any more, and the hour without the robot adds nothing", async () => {
    await check();
    const seed: Seed = {
      version: 1, issuedAt: 1000, vaultKey: "k", did: "123456789", model: robot.model,
      session: { userId: "1", passToken: "p", deviceId: "d", userAgent: "ua", ssecurity: b64(utf8("0123456789abcdef")), serviceToken: "st", region: "de" },
    };
    const refuses = async (url: unknown) => (String(url).includes("serviceLogin") ? new Response('&&&START&&&{"code":70016,"_sign":"abc=","captchaUrl":null}') : new Response("no", { status: 401 }));
    const client = () => new CloudClient(env.DB, seed, { fetch: refuses, now: clock.now });
    expect(await check({ client: client() })).toEqual([LOGIN]);
    for (let i = 0; i < 15; i++) expect(await check({ client: client() })).toEqual([]);
    // Nor do the later tries to renew it, which are refused as well: also not on the next day.
    for (let i = 0; i < 25; i++) {
      clock.t += 55 * MIN;
      expect(await check({ client: client() })).toEqual([]);
    }
  });

  it("dry: every try of the dry clean failed", async () => {
    for (const a of ["2.1", "2.4"]) robot.refuseActions.add(a);
    expect(await checks(AT_10 + 15 * MIN)).toEqual([ON]); // two tries, and a third one is promised
    // The database fails for a moment when the line about the last one is written.
    expect(await checks(AT_10 + 3 * HOUR, failingDb("INSERT INTO events"))).toEqual([DRY]);
  });

  it("dry: the robot took the start and then reported a fault", async () => {
    robot.startSteps = [{ status: 1005 }, { status: 15, faults: [210009] }];
    expect(await checks(AT_10 + 10 * MIN)).toEqual([ON, DRY]);
  });

  it("dry: the start was accepted, and the robot never moved", async () => {
    await checks(AT_10);
    robot.ignoreStarts = 99;
    expect(await checks(AT_10 + 15 * MIN)).toEqual([]);
    expect(await checks(AT_10 + 3 * HOUR)).toEqual([DRY]);
  });

  it("dry: the same, and the database fails just when that is written down: the next check writes it", async () => {
    await checks(AT_10);
    robot.ignoreStarts = 99;
    await checks(AT_10 + 10 * MIN);
    expect(await checks(AT_10 + 3 * HOUR, failingDb("INSERT INTO events", { times: 2 }))).toEqual([DRY]);
    expect((await env.DB.prepare("SELECT kind FROM events WHERE kind IN ('tick_error', 'start_failed') ORDER BY id").all()).results.map((e) => e.kind)).toEqual(["tick_error", "start_failed"]);
  });

  it("dry: the repeated start was refused", async () => {
    await checks(AT_10);
    robot.ignoreStarts = 2;
    await checks(AT_10 + 10 * MIN);
    for (const a of ["2.1", "2.4"]) robot.refuseActions.add(a);
    expect(await check()).toEqual([DRY]);
  });

  it("dry: the robot fell asleep instead of starting; but not when it may have cleaned", async () => {
    for (const [status, told] of [[22, [DRY]], [77, []]] as const) /* for this model: asleep, and a state that the program does not know */ {
      await resetDb();
      await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"] }, 0);
      [robot, clock] = [new FakeRobot(), new Clock(AT_10 - 30 * MIN)];
      robot.model = "xiaomi.vacuum.qv32gl";
      await checks(AT_10);
      robot.ignoreStarts = 99;
      await checks(AT_10 + 10 * MIN);
      robot.status = status;
      expect(await checks(AT_10 + HOUR), String(status)).toEqual(told);
      expect(await env.DB.prepare("SELECT 1 AS hit FROM events WHERE kind = 'start_unclear'").first()).toEqual({ hit: 1 });
    }
  });

  it("dry: the tries were cut off", async () => {
    await checks(AT_10);
    await env.DB.prepare("INSERT INTO slots (key, at_ms, outcome, tries, decided_ms) VALUES ('2026-12-12T10:00', ?, 'starting', 2, ?)").bind(AT_10, AT_10).run();
    expect(await checks(AT_10 + 10 * MIN)).toEqual([DRY]);
  });

  for (const [why, change] of [["quiet hours began", () => (robot.dnd = true)], ["it is not on the dock", () => (robot.status = 11)], ["its state is unknown to the program", () => (robot.status = 99)]] as const) {
    it(`dry: one try failed, and the next one cannot be made because ${why}`, async () => {
      await checks(AT_10 + 5 * MIN);
      for (const a of ["2.1", "2.4"]) robot.refuseActions.add(a);
      expect(await check()).toEqual([]);
      change();
      expect(await checks(AT_10 + 4 * HOUR)).toEqual([DRY]);
      expect(await env.DB.prepare("SELECT 1 AS hit FROM events WHERE kind = 'auto_dry_skipped'").first()).toEqual({ hit: 1 });
    });
  }

  it("dry: one try failed, and then the program did not run until it was too late to tell what the robot did", async () => {
    await checks(AT_10 + 5 * MIN);
    for (const a of ["2.1", "2.4"]) robot.refuseActions.add(a);
    expect(await check()).toEqual([]);
    clock.t = AT_10 + 2.5 * HOUR;
    expect(await checks(AT_10 + 4 * HOUR)).toEqual([DRY]);
    expect(await env.DB.prepare("SELECT outcome, detail FROM slots").first()).toEqual({ outcome: "skipped", detail: "no data" });
  });

  it("dry: the only try is made at the last check and fails: no other one is promised", async () => {
    robot.battery = 10;
    await checks(AT_10 + 170 * MIN);
    for (const a of ["2.1", "2.4"]) robot.refuseActions.add(a);
    clock.t = AT_10 + 176 * MIN;
    expect(await check()).toEqual([DRY]);
    expect(await env.DB.prepare("SELECT outcome FROM slots").first()).toEqual({ outcome: "dry_error" });
    expect((await env.DB.prepare("SELECT message FROM events ORDER BY id DESC").first<{ message: string }>())!.message).not.toContain("will try again");
  });

  it("dry: not when the program decided without any try that the robot cannot go", async () => {
    await checks(AT_10 - 10 * MIN);
    robot.status = 5; // paused on the floor since before the scheduled time
    expect(await checks(AT_10 + 4 * HOUR)).toEqual([]);
    expect(await env.DB.prepare("SELECT outcome FROM slots").first()).toEqual({ outcome: "skipped" });
  });

  it("dry: not when the owner turned the automation off between two tries", async () => {
    await checks(AT_10 + 5 * MIN);
    const setProps = robot.setProps.bind(robot);
    robot.setProps = async () => {
      robot.setProps = setProps;
      await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"], enabled: false }, clock.t);
      await env.DB.prepare("UPDATE slots SET outcome = 'dry_cancelled'").run(); // as saveAutoDry does it (cancelSlotRetry)
      throw new Error("no answer");
    };
    expect(await checks(AT_10 + 3 * HOUR)).toEqual([]);
  });

  for (const [when, before] of [["first", AT_10 + 5 * MIN], ["repeated", AT_10 + 10 * MIN]] as const) {
    it(`moving: the owner stopped the robot while the ${when} start of the automation was on its way`, async () => {
      await checks(AT_10 + 5 * MIN);
      if (when === "repeated") robot.ignoreStarts = 2;
      await checks(before);
      robot.wakeAfterPolls = 99;
      let stopped = false;
      const sleep = async (ms: number) => {
        clock.t += ms;
        if (stopped) return;
        stopped = true;
        await runCommand(env.DB, mcpDeps(robot, clock), "stop");
      };
      expect(await check({ sleep })).toEqual(["An automatic clean was stopped just as it was starting, so the robot may still set off. If it cleans, press Stop again."]);
      expect(await checks(AT_10 + 3 * HOUR)).toEqual([]);
    });
  }

  for (const when of ["first", "repeated"] as const) {
    it(`moving: not when the ${when} start had not gone out yet, so the robot stays where it is`, async () => {
      await checks(AT_10 + 5 * MIN);
      if (when === "repeated") {
        robot.ignoreStarts = 2;
        await checks(AT_10 + 10 * MIN);
      }
      const { getProps, setProps } = robot;
      const stop = async () => {
        Object.assign(robot, { getProps, setProps });
        await runCommand(env.DB, mcpDeps(robot, clock), "stop");
      };
      if (when === "first") robot.setProps = async (props) => stop().then(() => robot.setProps(props));
      let looks = 0; // the first one is that of the check itself
      if (when === "repeated") robot.getProps = async (props) => (++looks === 2 ? stop().then(() => robot.getProps(props)) : getProps.call(robot, props));
      expect(await checks(AT_10 + 3 * HOUR)).toEqual([]);
      expect(await env.DB.prepare("SELECT 1 AS hit FROM events WHERE message LIKE '%The start was cancelled: a stop%'").first()).toEqual({ hit: 1 });
    });
  }

  it("schedule: the robot's own one changed, so the automation waits for the owner", async () => {
    await checks(AT_10 - 20 * MIN);
    robot.schedule = '{"changed":1}';
    expect(await check()).toEqual([SCHEDULE]);
    // Nothing waits when the automation is off, has no times, or when the new times were saved just before.
    for (const config of [() => ({ enabled: false }), () => ({ times: [] }), () => ({ timesConfirmedMs: clock.t })]) {
      clock.t += 26 * HOUR; // the same message could come again
      await check();
      await saveConfig(env.DB, { ...DEFAULT_CONFIG, times: ["10:00"], ...config() }, clock.t);
      robot.schedule += " ";
      expect(await check(), JSON.stringify(config())).toEqual([]);
    }
  });

  it("schedule: changed again on the same day, it is told again only if the owner had confirmed the first change", async () => {
    const change = () => void (robot.schedule += " ");
    const confirm = async () => saveConfig(env.DB, { ...(await getConfig(env.DB)), timesConfirmedMs: clock.t }, clock.t);
    await check();
    change();
    expect(await check()).toEqual([SCHEDULE]);
    change();
    expect(await check()).toEqual([]); // the first message still says what to do
    await confirm();
    await checks(clock.t + 20 * MIN);
    change();
    expect(await check()).toEqual([SCHEDULE]);
    // Confirmed before the message got through: nothing to say, and the next change is news.
    await confirm();
    await checks(clock.t + 20 * MIN);
    change();
    const works = answer;
    answer = async () => new Response("x", { status: 503 });
    await alerts(clock.t, await runTick(env.DB, tickDeps(robot, clock)));
    answer = works;
    clock.t += 5 * MIN;
    await confirm();
    expect(await checks(clock.t + 20 * MIN)).toEqual([]);
    change();
    expect(await check()).toEqual([SCHEDULE]);
  });

  it("check: the same error twice in a row, and not one that passes or changes", async () => {
    await check();
    const broken = (times: string[]) => putSetting(env.DB, "config", { ...DEFAULT_CONFIG, times }, 0);
    await broken(["10:xx"]);
    expect(await check()).toEqual([]);
    await broken([]);
    expect(await check()).toEqual([]);
    await broken(["10:xx"]);
    expect(await check()).toEqual([]);
    expect(await check()).toEqual([CHECK]);
    expect(await checks(clock.t + 2 * HOUR)).toEqual([]);
  });

  it("check: not when it is the robot that does not answer, nor for another error each time", async () => {
    await alerts(0);
    const failed = (error: string, broken?: true): TickReport => ({ ok: false, status: null, acted: false, error, broken });
    for (const [i, report] of [failed("a", true), failed("b", true), failed("no answer"), failed("no answer")].entries()) await alerts((i + 1) * 5 * MIN, report);
    expect(sent).toEqual([ON]);
  });

  it("the robot is away: no news for some minutes, a message after an hour, and one when it is back", async () => {
    await check();
    const { getProps } = robot;
    noAnswer();
    expect(await checks(clock.t + 50 * MIN)).toEqual([]);
    robot.getProps = getProps;
    expect(await checks(clock.t + 10 * MIN)).toEqual([]);
    noAnswer();
    expect(await checks(clock.t + 55 * MIN)).toEqual([]);
    expect(await checks(clock.t + 2 * HOUR)).toEqual([AWAY]);
    robot.getProps = getProps;
    expect(await checks(clock.t + HOUR)).toEqual([BACK]);
    // The same day again: nothing, so its return is no news either.
    noAnswer();
    expect(await checks(clock.t + 2 * HOUR)).toEqual([]);
    robot.getProps = getProps;
    expect(await checks(clock.t + HOUR)).toEqual([]);
  });

  it("the robot is away, and the message does not get through at first: then at the first check that it can", async () => {
    await alerts(0);
    await putSetting(env.DB, "cloud_error", { message: "x", sinceMs: 1, lastEventMs: 1 }, 1);
    const works = answer;
    for (let m = 55; m <= 75; m += 5) {
      answer = m < 75 ? async () => new Response("x", { status: 503 }) : works;
      await alerts(m * MIN, { ok: false, status: null, acted: false, error: "no answer" });
    }
    expect(sent).toEqual([ON, AWAY]);
  });

  it("the computer slept for a night after a failed check: the first one of the morning is no alarm yet", async () => {
    await check();
    noAnswer();
    await check();
    clock.t += 9 * HOUR;
    expect(await check()).toEqual([]);
    expect(await check()).toEqual([AWAY]);
  });
});
