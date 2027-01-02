// The direct connection to the robot, against a pretend robot on this computer. Run: npm run test:local
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { MIOT } from "../src/session.ts";
import { accessProblem, answerCall, groups, Robot, SilentError, type Times } from "./robot.ts";
import { TOKEN, UdpRobot } from "./udp-robot.ts";

/** Shorter than in the program, but long enough for an answer on a busy computer. A test in which no answer can come may wait less. */
const SHORT: Partial<Times> = { hello: 300, read: 400, readAll: 3000, set: 400, halt: 400, once: 750, grace: 75, searchStep: 0 };
const DID = "123456789";
let fake: UdpRobot;
let robot: Robot;
let lines: string[];
const connect = (over: Partial<{ ip: string; token: string; did: string; port: number }> = {}, times: Partial<Times> = {}) => {
  lines = [];
  return new Robot({ did: DID, ip: "127.0.0.1", token: TOKEN, port: fake.port, ...over }, { times: { ...SHORT, ...times }, log: (l) => lines.push(l) });
};
const p = (...ids: string[]) => ids.map((x) => ({ siid: Number(x.split(".")[0]), piid: Number(x.split(".")[1]) }));
const seen = (start: string) => fake.seen.filter((x) => x.startsWith(start));
const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
/** Until the robot has got this command so many times. A fixed wait is too short on a busy computer. */
const arrived = async (what: string, times = 1) => {
  for (const t = Date.now(); seen(what).length < times; await wait(1)) assert.ok(Date.now() - t < 10_000, `${what} did not come`);
};

beforeEach(async () => {
  fake = await new UdpRobot().open();
  robot = connect();
});
afterEach(async () => {
  await robot.close();
  await fake.close();
});

test("reads, writes and sends a command", async () => {
  assert.deepEqual(await robot.getProps(p("2.2", "3.1")), [
    { siid: 2, piid: 2, code: 0, value: 9 },
    { siid: 3, piid: 1, code: 0, value: 100 },
  ]);
  assert.deepEqual(await robot.setProps([{ siid: 2, piid: 4, value: 1 }]), [{ siid: 2, piid: 4, code: 0 }]);
  assert.deepEqual(await robot.action(2, 16, [{ piid: 15, value: "5" }]), { code: 0, out: undefined });
  assert.deepEqual(fake.robot.log, ["set 2.4=1", 'action 2.16 [{"piid":15,"value":"5"}]']);
});

test("long reads are split, the list of rooms goes alone, and every property has its answer", async () => {
  const all = p("2.2", "2.4", "2.9", "2.10", "3.1", "2.66", "2.3", "2.6", "2.7", "2.40", "11.3", "2.19", "2.16");
  const got = await robot.getProps(all);
  assert.deepEqual(got.map((x) => `${x.siid}.${x.piid}`).sort(), all.map((x) => `${x.siid}.${x.piid}`).sort());
  assert.ok(got.every((x) => x.code === 0));
  assert.deepEqual(seen("get").map((x) => x.split(" ").length - 1), [6, 6, 1]);
  assert.deepEqual(groups(p("2.16")), [p("2.16")]);
});

test("one request at a time, whoever asks", async () => {
  fake.delayMs = 10;
  await Promise.all([robot.getProps(p("2.2")), robot.getProps(p("3.1")), robot.setProps([{ siid: 2, piid: 9, value: 1 }]), robot.getProps(p("2.4"))]);
  assert.equal(fake.collisions, 0);
});

test("a lost read is repeated; a robot that stays silent is not called offline", async () => {
  fake.fate = (_, n) => (n < 3 ? "drop" : "answer");
  assert.equal((await robot.getProps(p("2.2")))[0]!.value, 9);
  fake.fate = () => "drop";
  await assert.rejects(robot.getProps(p("3.1")), (e: SilentError) => e instanceof SilentError && !e.key && /did not answer this time/.test(e.message));
  // Again and again: then it may be the key.
  await assert.rejects(robot.getProps(p("3.1")));
  await assert.rejects(robot.getProps(p("3.1")), (e: SilentError) => e.key);
  fake.fate = () => "answer";
  assert.equal((await robot.getProps(p("2.2")))[0]!.value, 9);
});

test("a wrong key says so at once", async () => {
  await robot.close();
  robot = connect({ token: "f".repeat(32) });
  await assert.rejects(robot.getProps(p("2.2")), (e: SilentError) => e.key && /does not answer with the saved key/.test(e.message));
  assert.deepEqual(fake.seen, []);
});

test("an answer with a wrong checksum does not pass for one of the robot", async () => {
  fake.signs = false;
  await assert.rejects(robot.getProps(p("2.2")), SilentError);
  assert.ok(seen("get 2.2").length > 0, "the question did not come");
  fake.signs = true;
  assert.equal((await robot.getProps(p("2.2")))[0]!.value, 9);
});

test("the robot is away: offline for a read, a setting and a command, and nothing is sent", async () => {
  fake.away = true;
  const t = Date.now();
  assert.deepEqual(await robot.getProps(p("2.2", "2.16")), p("2.2", "2.16").map((x) => ({ ...x, code: MIOT.offline })));
  assert.ok(Date.now() - t < 5000);
  assert.deepEqual(await robot.setProps([{ siid: 2, piid: 4, value: 1 }]), [{ siid: 2, piid: 4, code: MIOT.offline }]);
  assert.deepEqual(await robot.action(2, 1, []), { code: MIOT.offline });
  assert.deepEqual(await robot.action(2, 2, []), { code: MIOT.offline });
  fake.away = false;
  await wait(100);
  assert.deepEqual(fake.seen, []);
  assert.equal((await robot.getProps(p("2.2")))[0]!.value, 9);
});

test("a lost hello is repeated before its time is over", async () => {
  await robot.close();
  robot = connect({}, { hello: 1000 });
  fake.deaf = (n) => n === 1;
  const t = Date.now();
  assert.equal((await robot.getProps(p("2.2")))[0]!.value, 9);
  assert.ok(Date.now() - t < 900);
  assert.equal(fake.hellos, 2);
});

test("a robot that has just gone is offline too, not silent", async () => {
  await robot.getProps(p("2.2"));
  fake.away = true;
  assert.equal((await robot.getProps(p("2.2")))[0]!.code, MIOT.offline);
});

test("a hello from another robot is not enough", async () => {
  await robot.close();
  robot = connect({ did: "987654321" });
  assert.equal((await robot.getProps(p("2.2")))[0]!.code, MIOT.offline);
  assert.deepEqual(fake.seen, []);
});

test("a start is sent once, whatever becomes of the answer", async () => {
  await robot.close();
  robot = connect({}, { once: 100 }); // nothing confirms it, however long it waits
  for (const fate of ["drop", "mute", { error: -9999 }] as const) {
    fake.fate = () => fate;
    fake.seen = [];
    for (const a of [1, 4, 8, 16, 18, 19, 20]) assert.deepEqual(await robot.action(2, a, []), { code: MIOT.unconfirmed }, `2.${a}`);
    assert.deepEqual(await robot.action(14, 1, []), { code: MIOT.unconfirmed }); // the reset of a counter
    assert.equal(fake.seen.length, 8);
  }
});

test("stop and dock are repeated until the robot answers, pause is not", async () => {
  fake.fate = (_, n) => (n < 3 ? "mute" : "answer");
  assert.equal((await robot.action(2, 2, [])).code, 0);
  assert.equal((await robot.action(2, 3, [])).code, 0);
  assert.equal((await robot.action(2, 7, [])).code, MIOT.unconfirmed);
  assert.deepEqual([seen("action 2.2").length, seen("action 2.3").length, seen("action 2.7").length], [3, 3, 1]);
});

test("a stop goes in front of everything that waits, and cancels the starts among it", async () => {
  fake.delayMs = 40;
  const first = robot.getProps(p("2.2"));
  const second = robot.getProps(p("3.1"));
  const start = robot.action(2, 1, []);
  const sound = robot.action(6, 1, []);
  await wait(5);
  const stop = robot.action(2, 2, []);
  assert.deepEqual(await start, { code: MIOT.overtaken });
  assert.equal((await stop).code, 0);
  assert.equal((await first)[0]!.code, 0);
  assert.equal((await second)[0]!.code, 0);
  assert.equal((await sound).code, 0);
  assert.equal(seen("action 2.1").length, 0);
  assert.ok(fake.seen.indexOf("action 2.2") < fake.seen.indexOf("get 3.1"), fake.seen.join(", "));
});

test("a start that still waits for the robot's hello does not go out after a stop", async () => {
  fake.away = true;
  const start = robot.action(2, 1, []);
  await wait(20);
  const stop = robot.action(2, 2, []);
  fake.away = false;
  assert.deepEqual(await start, { code: MIOT.overtaken });
  assert.equal((await stop).code, 0);
  await wait(200);
  assert.deepEqual(fake.seen, ["action 2.2"]);
});

test("a stop does not wait for a start that the robot has got but not confirmed", async () => {
  fake.fate = (what) => (what === "action 2.1" ? "mute" : "answer");
  await robot.close();
  robot = connect({}, { once: 5000 });
  const start = robot.action(2, 1, []);
  await arrived("action 2.1");
  const t = Date.now();
  assert.equal((await robot.action(2, 2, [])).code, 0);
  assert.ok(Date.now() - t < 1000);
  assert.deepEqual(await start, { code: MIOT.unconfirmed });
  assert.deepEqual(fake.seen, ["action 2.1", "action 2.2"]);
});

test("a pause waits for a robot that is still busy with the start; a stop is repeated until the robot hears it", async () => {
  await robot.close();
  robot = connect({}, { grace: 15, hello: 60, halt: 2000, once: 4000 });
  fake.delayMs = 150;
  const start = robot.action(2, 1, []);
  await arrived("action 2.1");
  assert.equal((await robot.action(2, 7, [])).code, 0);
  assert.equal((await start).code, 0);
  assert.equal(fake.collisions, 0);
  fake.robot.log = [];
  const again = robot.action(2, 1, []);
  await arrived("action 2.1", 2);
  const t = Date.now();
  assert.equal((await robot.action(2, 2, [])).code, 0);
  assert.ok(Date.now() - t < 2000, "not only after the whole wait for the first one");
  assert.equal((await again).code, MIOT.unconfirmed);
  assert.deepEqual(fake.robot.log, ["action 2.1 []", "action 2.2 []"]);
});

test("a stop goes on trying as long as the robot may be busy with the start", async () => {
  await robot.close();
  robot = connect({}, { grace: 15, hello: 40, halt: 100, once: 2000 });
  fake.delayMs = 300; // longer than four short waits
  const start = robot.action(2, 1, []);
  await arrived("action 2.1");
  const stop = robot.action(2, 2, []);
  await wait(50);
  fake.delayMs = 0;
  assert.equal((await stop).code, 0);
  assert.ok(fake.collisions > 0);
  assert.equal(fake.robot.log.at(-1), "action 2.2 []");
  await start;
});

test("the newest stop does not wait for the repeats of an older one that is still in the queue", async () => {
  fake.fate = (what) => (what === "action 2.2" ? "answer" : "mute");
  const older = [robot.action(2, 7, []), robot.action(2, 3, [])];
  assert.equal((await robot.action(2, 2, [])).code, 0);
  assert.deepEqual((await Promise.all(older)).map((x) => x.code), [MIOT.unconfirmed, MIOT.unconfirmed]);
  assert.deepEqual(fake.seen, ["action 2.7", "action 2.3", "action 2.2"]);
});

test("a late \"not confirmed\" does not end the repeats of a stop", async () => {
  await robot.close();
  robot = connect({}, { hello: 200, halt: 60 });
  fake.fate = (_, n) => (n === 1 ? { error: -9999 } : "answer");
  fake.deaf = (n) => n === 2; // so the answer comes while the next hello is on its way
  fake.delayMs = 90;
  const stop = robot.action(2, 2, []);
  await wait(130);
  fake.delayMs = 0;
  assert.equal((await stop).code, 0);
  assert.ok(seen("action 2.2").length > 1);
});

test("a start that waited too long does not go out, for example after the computer was asleep", async () => {
  await robot.close();
  robot = connect({}, { hello: 2500, late: 900 }); // the second hello goes out after 1000 ms
  fake.deaf = (n) => n === 1;
  assert.deepEqual(await robot.action(2, 1, []), { code: MIOT.offline });
  assert.deepEqual(fake.seen, []);
  assert.equal((await robot.action(2, 1, [])).code, 0);
});

test("the last of several commands wins: an older stop is not repeated after a newer dock", async () => {
  fake.fate = (what) => (what === "action 2.2" ? "mute" : "answer");
  const stop = robot.action(2, 2, []);
  await wait(20);
  const dock = robot.action(2, 3, []);
  assert.equal((await stop).code, MIOT.unconfirmed);
  assert.equal((await dock).code, 0);
  await wait(200);
  assert.deepEqual(fake.seen, ["action 2.2", "action 2.3"]);
  // Given together, both go out in their order.
  fake.seen = [];
  fake.fate = () => "answer";
  await Promise.all([robot.action(2, 7, []), robot.action(2, 3, [])]);
  assert.deepEqual(fake.seen, ["action 2.7", "action 2.3"]);
});

test("a late answer to the first try counts", async () => {
  await robot.close();
  fake.delayMs = 100;
  robot = connect({}, { read: 70 });
  assert.equal((await robot.getProps(p("2.2")))[0]!.value, 9);
});

test("the robot's own error codes are said with those of the cloud", async () => {
  fake.robot.failProps.add("2.73");
  assert.deepEqual((await robot.getProps(p("2.73", "2.2"))).map((x) => x.code), [MIOT.noProperty, 0]);
  fake.fate = () => ({ error: -4003 });
  assert.equal((await robot.action(2, 99, [])).code, MIOT.noAction);
  assert.equal((await robot.getProps(p("2.2")))[0]!.code, MIOT.noProperty);
  fake.fate = () => ({ error: -4004 });
  await assert.rejects(robot.getProps(p("2.2")), /refused to answer \(code -4004\)/);
  assert.equal((await robot.setProps([{ siid: 2, piid: 4, value: 1 }]))[0]!.code, -4004);
});

test("an answer without some of the properties does not pass for a good one", async () => {
  const { getProps } = fake.robot;
  fake.robot.getProps = async function (props) {
    return (await getProps.call(this, props)).slice(1);
  };
  assert.deepEqual((await robot.getProps(p("2.2", "3.1"))).map((x) => x.code), [MIOT.unconfirmed, 0]);
});

const noOther = { skip: process.platform === "darwin" && "only 127.0.0.1 there" };

test("finds the robot at a new address of the same network, also when the first search came too early", noOther, async () => {
  const { port } = fake;
  await fake.close();
  await robot.close();
  robot = connect({}, { search: 150 });
  assert.equal((await robot.getProps(p("2.2")))[0]!.code, MIOT.offline);
  await robot.searched();
  assert.equal(robot.ip, "127.0.0.1");
  fake = await new UdpRobot().open(port, "127.0.0.77");
  await wait(150);
  assert.equal((await robot.getProps(p("2.2")))[0]!.code, MIOT.offline);
  await robot.searched();
  assert.equal(robot.ip, "127.0.0.77");
  assert.equal((await robot.getProps(p("2.2")))[0]!.value, 9);
  assert.match(lines.join("\n"), /new address in the home network: 127\.0\.0\.77\. Give it a fixed one/);
});

test("another device that answers with the robot's id does not take its place", noOther, async () => {
  const { port } = fake;
  await fake.close();
  await robot.close();
  robot = connect({}, { search: 50 });
  const stranger = new UdpRobot();
  stranger.token = "f".repeat(32);
  await stranger.open(port, "127.0.0.66");
  try {
    fake = await new UdpRobot().open(port, "127.0.0.77");
    await robot.getProps(p("2.2"));
    await robot.searched();
    assert.equal(robot.ip, "127.0.0.77");

    // Alone it is taken: it may be the robot with a new key, and the owner has to be told.
    await fake.close();
    await wait(50);
    await robot.getProps(p("2.2"));
    await robot.searched();
    assert.equal(robot.ip, "127.0.0.66");
    // But the robot with the key is found again, although the stranger goes on answering.
    fake = await new UdpRobot().open(port);
    await assert.rejects(robot.getProps(p("2.2")), (e: SilentError) => e.key);
    await robot.searched();
    assert.equal(robot.ip, "127.0.0.1");
    assert.equal((await robot.getProps(p("2.2")))[0]!.value, 9);

    // Back at its own address while the search is running, the robot is not left for it.
    await robot.close();
    await fake.close();
    robot = connect({}, { search: 50, searchStep: 3 });
    await robot.getProps(p("2.2"));
    fake = await new UdpRobot().open(port);
    assert.equal((await robot.getProps(p("2.2")))[0]!.value, 9);
    await robot.searched();
    assert.equal(robot.ip, "127.0.0.1");
  } finally {
    await stranger.close();
  }
});

test("closing ends what is on its way", async () => {
  fake.fate = () => "drop";
  const asked = [robot.getProps(p("2.2")), robot.getProps(p("3.1")), robot.action(2, 1, [])];
  await wait(20);
  await robot.close();
  assert.equal((await Promise.allSettled(asked)).length, 3);
  assert.deepEqual(await robot.action(2, 1, []), { code: MIOT.offline });
  assert.deepEqual(lines, []);
});

test("data that cannot be right are refused before anything is sent", async () => {
  assert.equal(accessProblem({ did: DID, ip: "192.168.1.5", token: TOKEN }), null);
  assert.match(accessProblem(null)!, /id is missing/);
  assert.match(accessProblem({ did: DID, ip: "", token: TOKEN })!, /address in the home network is missing/);
  assert.match(accessProblem({ did: DID, ip: "192.168.1.5", token: "short" })!, /key is missing/);
  assert.throws(() => connect({ token: "" }), /key is missing/);
});

test("the Worker gets errors as an answer, without paths of this computer", async () => {
  assert.deepEqual(await answerCall(robot, { do: "action", siid: 2, aiid: 2, input: [] }), { ok: true, value: { code: 0, out: undefined } });
  fake.fate = () => "drop";
  const r = await answerCall(robot, { do: "get", props: p("2.2") });
  assert.equal(r.ok, false);
  assert.doesNotMatch(JSON.stringify(r), /robot\.ts|node:/);
});
