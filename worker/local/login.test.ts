// The Xiaomi login script as a person sees it, with a stand-in for Xiaomi (fake-xiaomi.ts). Run: npm run test:local
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TOKEN, UdpRobot } from "./udp-robot.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const home = mkdtempSync(path.join(tmpdir(), "robovacuum-assistant-login-"));
const secrets = path.join(home, ".secrets");
const sessionFile = path.join(secrets, "xiaomi-session.json");
const oldDeviceFile = path.join(secrets, "xiaomi-device.json");
const NPM = process.platform === "win32" ? "npm.cmd" : "npm";

/** A copy of the script, so that it can never write into the real .secrets. */
function command(script: string, args: string[], scenario: string, env: Record<string, string>) {
  const { ROBOVACUUM_DATA: _, ...clean } = process.env;
  return {
    args: ["--import", pathToFileURL(path.join(here, "fake-xiaomi.ts")).href, path.join(home, "worker", "scripts", script), ...args],
    options: { cwd: path.join(home, "worker"), env: { ...clean, SCENARIO: scenario, ...env }, timeout: 60_000 },
  };
}
function result(code: number | null, text: string) {
  assert.doesNotMatch(text, /SECRET/);
  assert.ok(!text.includes(TOKEN), "the robot's key is not printed");
  assert.doesNotMatch(text, /ExperimentalWarning/);
  assert.doesNotMatch(text, /\p{Script=Cyrillic}/u, "everything is in English");
  return { code, text: text.replaceAll("\r", "") };
}

function login(scenario: string, args: string[] = [], env: Record<string, string> = {}) {
  const c = command("xiaomi-login.ts", args, scenario, env);
  const r = spawnSync(process.execPath, c.args, { ...c.options, encoding: "utf8" });
  return result(r.status, r.stdout + r.stderr);
}

/** The same without holding up this process, in which the pretend robot answers. */
function withRobot(script: "xiaomi-login.ts" | "connection.ts", args: string[] = [], scenario = "ok", env: Record<string, string> = {}) {
  const c = command(script, args, scenario, { ROBOT_KEY: TOKEN, ...env });
  return new Promise<ReturnType<typeof result>>((resolve, reject) => {
    const child = spawn(process.execPath, c.args, c.options);
    let text = "";
    for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", (d) => (text += d));
    child.on("error", reject).on("close", (code) => {
      try {
        resolve(result(code, text));
      } catch (e) {
        reject(e);
      }
    });
  });
}
const saved = () => JSON.parse(readFileSync(sessionFile, "utf8"));

before(() => {
  for (const dir of ["scripts", "src"]) cpSync(path.join(here, "..", dir), path.join(home, "worker", dir), { recursive: true });
  cpSync(path.join(here, "robot.ts"), path.join(home, "worker", "local", "robot.ts"));
});
beforeEach(() => {
  rmSync(secrets, { recursive: true, force: true });
});
after(() => {
  rmSync(home, { recursive: true, force: true });
});

test("leads through the login in English, keeps only the login, and ends with a command for this system", () => {
  const r = login("ok");
  assert.equal(r.code, 0, r.text);
  for (const line of [
    /\nScan it with Mi Home: .* Then confirm the sign-in on the phone\.\n/,
    // No command interpreter in between: the path goes as it is to the program that opens the picture.
    process.platform === "win32" ? /\[started as written: explorer\.exe "xiaomi-login-qr\.png"\]\n/ : /\[started: (open|xdg-open) xiaomi-login-qr\.png\]\n/,
    /\nWaiting for the scan done\.\n/,
    /\nRobot "Upstairs": state 9, battery 100%, server de\.\n/,
    /\nSaved: /,
  ]) assert.match(r.text.replaceAll("\r", ""), line);
  assert.ok(r.text.trimEnd().endsWith(`\n  ${NPM} run login -- --upload`), r.text);
  assert.doesNotMatch(r.text, /Get-Content|Warning/);
  assert.equal(saved().did, "111");
  // Xiaomi told no usable key of the robot here: said, and the cloud is the way.
  assert.match(r.text, /It does not work now\. It cannot be tried: the robot's key is missing\.\nThe program at home will talk through Xiaomi's cloud\.\nXiaomi gave no key of this robot, so only the cloud is possible\.\n/);
  assert.equal(saved().home.way, "cloud");
  assert.equal(existsSync(oldDeviceFile), false);
});

test("a file with the robot's key from an older version stays, and the script says that it can go", () => {
  mkdirSync(secrets);
  writeFileSync(oldDeviceFile, "old");
  const r = login("ok");
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /does not use that file, you can delete it\.\r?\n/);
  assert.equal(readFileSync(oldDeviceFile, "utf8"), "old");
});

test("--upload gives the login to wrangler, and says so when that did not work", () => {
  const ok = login("ok", ["--upload"]);
  assert.equal(ok.code, 0, ok.text);
  assert.match(ok.text, /\[started: npx(\.cmd)? wrangler secret put XIAOMI_SESSION\]\n\[given: did 111, with version issuedAt vaultKey did model session\]/);
  assert.doesNotMatch(ok.text, /run login|directly/);
  assert.equal(saved().home, undefined, "nothing about the home network, and not the robot's key");

  const failed = login("upload-fails", ["--upload"]);
  assert.equal(failed.code, 1);
  assert.match(failed.text, /wrangler stopped with the code 1, .* then run again:\r?\n/);
  assert.ok(failed.text.trimEnd().endsWith(`\n  ${NPM} run login -- --upload`), failed.text);
});

test("in the container it prints the link instead of a file, opens nothing, and names the docker command", () => {
  const env = { ROBOVACUUM_DATA: secrets };
  const ok = login("ok", [], env);
  assert.equal(ok.code, 0, ok.text);
  assert.match(ok.text, /open in a browser: https:\/\/qr\.test\/x\.png/);
  assert.match(ok.text, /takes this login over by itself in a few seconds\./);
  assert.doesNotMatch(ok.text, /\[started|--upload|run login/);

  assert.match(login("two", [], env).text, /\n {4}docker exec -it robovacuum-assistant npm run login -- --did 222\r?\n/);
});

test("several robots, or a server that does not answer: the exact command that chooses the robot", () => {
  const two = login("two", ["--upload"]);
  assert.equal(two.code, 1);
  assert.match(two.text, /has several supported robots\. .* scan a new code:\r?\n/);
  for (const did of ["111", "222"]) assert.ok(two.text.includes(`    ${NPM} run login -- --upload --did ${did}`), two.text);
  assert.equal(existsSync(sessionFile), false);
  assert.ok(login("two", ["--direct-only"]).text.includes(`    ${NPM} run login -- --direct-only --did 222`), "with the way that was asked for");
  assert.equal(login("two", ["--did", "222"]).code, 0);
  assert.equal(JSON.parse(readFileSync(sessionFile, "utf8")).did, "222");

  const silent = login("region");
  assert.equal(silent.code, 1);
  assert.match(silent.text, /These servers did not answer: sg\. .* choose it and scan a new code:\r?\n/);
  assert.ok(silent.text.includes(`  ${NPM} run login -- --did 111`), silent.text);
  assert.match(login("region-none").text, /The robot is not on the others, so it may be there\./);
});

test("refusals and failures say what happened, and save nothing", () => {
  const cases: [string, string[], RegExp][] = [
    ["offline", [], /Xiaomi gave no QR code\..*\r?\n\(fetch failed, ENOTFOUND\)/],
    ["expired", [], /All 4 QR codes have expired\. Run the script again\./],
    ["sts", [], /Xiaomi did not finish the sign-in\..*\r?\n\(.*HTTP 502\)/],
    ["unsupported", [], /The model roborock\.vacuum\.a15 is not supported: .*Nothing was sent to the robot\./],
    ["none", [], /There is no Xiaomi robot vacuum on this account\. Is the robot in Mi Home/],
    ["ok", ["--did", "999"], /There is no device with the did 999 on this account\./],
    ["unread", [], /its state could not be read\. Nothing was saved\. .*\r?\n\(.*HTTP 500.*\)/],
  ];
  for (const [scenario, args, text] of cases) {
    const r = login(scenario, args);
    assert.equal(r.code, 1, `${scenario}: ${r.text}`);
    assert.match(r.text, /\nError:\r?\n/, scenario);
    assert.match(r.text, text, scenario);
    assert.equal(existsSync(sessionFile), false, scenario);
  }
});

test("options that it does not know, or that make no sense, start nothing", () => {
  const cases: [string[], RegExp][] = [
    [["--did"], /^Option '--did <value>' argument missing\.\nOptions: --upload, .*--direct-only, .*\n$/],
    [["--region", "xx"], /^Unknown region: "xx"\. Known: de, .*\n$/],
    [["--directonly"], /^Unknown option '--directonly'\.\nOptions: /],
    [["direct"], /^Unexpected argument 'direct'\.\nOptions: /],
    [["--cloud", "--direct-only"], /^Choose one: --direct-only or --cloud\.\n$/],
    [["--ip", "here"], /^--ip needs the address of the robot/],
    [["--upload", "--direct"], /^--upload is for the program on Cloudflare, which reaches the robot only through Xiaomi's cloud\.\n$/],
  ];
  for (const [args, text] of cases) {
    const r = login("ok", args);
    assert.equal(r.code, 2, r.text);
    assert.match(r.text, text);
  }
  // npm keeps an option that comes without the two dashes in between, and tells the script only this way.
  assert.match(login("ok", [], { npm_config_direct_only: "true", npm_lifecycle_event: "login" }).text, /^Write -- before the options: npm run login -- --direct-only\n/);
  assert.equal(existsSync(sessionFile), false);
});

test("warns about a model nobody has tried", () => {
  const r = login("untested");
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /Warning: Nobody has tried the model .*c107.* with this program on a real robot yet: /);
});

// ---- the direct way to the robot; here it is at 127.0.0.1, on the port that a real robot has ----

const pretend = async (did = "111") => {
  const fake = new UdpRobot();
  fake.robot.did = did;
  return fake.open(54321);
};
/** A saved login as it would be after `npm run login`. */
const FILE = { version: 1, issuedAt: 1, vaultKey: "old", did: "111", model: "xiaomi.vacuum.d109gl", session: { passToken: "p" }, home: { way: "direct", ip: "127.0.0.1", token: TOKEN } };
const write = (over: object = {}, dir = secrets) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "xiaomi-session.json"), JSON.stringify({ ...FILE, ...over }));
};
const COMMAND = (script: string, ...args: string[]) => `${NPM} run ${script} -- ${args.join(" ")}`;

test("the login chooses the direct way when the robot answers, and the choice can be changed without a new code", { timeout: 60_000 }, async () => {
  const fake = await pretend();
  try {
    const r = await withRobot("xiaomi-login.ts");
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /Trying to reach the robot directly in the home network, 127\.0\.0\.1 \.\.\.\nIt answers: charged, on the dock, battery 100%, rooms: 3\.\nThe program at home will talk directly to the robot/);
    assert.ok(r.text.includes(`\nTo change that: ${COMMAND("connection", "--cloud")}\n`), r.text);
    assert.deepEqual(saved().home, { ip: "127.0.0.1", token: TOKEN, way: "direct" });
    assert.ok(saved().session.passToken);
    assert.deepEqual(fake.robot.log, [], "it only reads");

    const look = await withRobot("connection.ts");
    assert.equal(look.code, 0, look.text);
    assert.match(look.text, /^Robot: .*X20 Max.*\nThe program at home talks directly.*\n\nTrying the direct way, 127\.0\.0\.1 \.\.\.\nIt works: charged, on the dock, battery 100%, rooms: 3\.\nNothing was changed\.\n$/);

    const cloud = await withRobot("connection.ts", ["--cloud"]);
    assert.match(cloud.text, /Saved: the program at home now talks through Xiaomi's cloud\./);
    assert.equal(saved().home.way, "cloud");
    // A new login keeps what was chosen.
    assert.match((await withRobot("xiaomi-login.ts")).text, /will still talk through Xiaomi's cloud\.\nTo change that: .* --direct\n/);
    assert.equal(saved().home.way, "cloud");

    const { session, vaultKey } = saved();
    assert.match((await withRobot("connection.ts", ["--direct"])).text, /Saved: the program at home now talks directly to the robot in the home network; only the map/);
    assert.deepEqual([saved().home.way, saved().session, saved().vaultKey], ["direct", session, vaultKey], "the login for the map stays");

    const alone = await withRobot("connection.ts", ["--direct-only"]);
    assert.match(alone.text, /Saved: the program at home now talks directly to the robot in the home network, without Xiaomi's cloud and without a map\./);
    assert.equal(saved().home.way, "direct_only");
    assert.equal(saved().session, undefined, "the Xiaomi login is gone from the file");
    assert.notEqual(saved().vaultKey, vaultKey, "and so is the key that opens its copies in the database");
    for (const flag of ["--cloud", "--direct"]) {
      const no = await withRobot("connection.ts", [flag]);
      assert.equal(no.code, 1);
      assert.ok(no.text.trimEnd().endsWith(`new QR code:\n  ${COMMAND("login", flag)}`), no.text);
    }
    assert.equal((await withRobot("xiaomi-login.ts")).code, 0);
    assert.equal(saved().session, undefined, "also after a new login");
  } finally {
    await fake.close();
  }
});

test("a model nobody has tried goes through the cloud until its owner asks for more", async () => {
  const fake = await pretend("333");
  try {
    const other = await withRobot("xiaomi-login.ts", [], "untested");
    assert.match(other.text, /will talk through Xiaomi's cloud\.\nThe direct way, in the home network, was tried only on the X20 Max\. To see whether this robot answers it \(changes nothing\): .* connection\nTo use it from then on: .* connection -- --direct\n/);
    assert.equal(saved().home.way, "cloud");
    // A list of rooms that this program does not understand is no reason against the direct way: the cloud has no other.
    fake.robot.roomsRaw = '{"r":[1,2]}';
    const r = await withRobot("xiaomi-login.ts", ["--direct"], "untested");
    assert.match(r.text, /It answers: charged, on the dock, battery 100%, but it cannot clean by rooms: /);
    assert.equal(saved().home.way, "direct");
    // The command for Cloudflare does not carry the way, which would be refused there.
    assert.ok(r.text.trimEnd().endsWith(`\n  ${NPM} run login -- --upload`), r.text);
  } finally {
    await fake.close();
  }
});

test("a login for Cloudflare does not change the way of the program at home", () => {
  for (const [home, changed] of [
    [{ ...FILE.home, way: "direct" }, true],
    [{ ...FILE.home, way: "direct_only" }, false],
  ] as const) {
    write({ home });
    const r = login("ok", ["--upload"]);
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /\[given: did 111, with version issuedAt vaultKey did model session\]/, "without the robot's key");
    assert.match(r.text, changed ? /A program at home takes this login over too, and still talks directly/ : /stays as it is, because it works without Xiaomi's cloud\./);
    assert.deepEqual(saved().home, home);
    assert.equal(saved().issuedAt !== 1, changed);
  }
  // The robot has a new key, and Xiaomi has just told it.
  write();
  const fresh = "e".repeat(32);
  assert.equal(login("ok", ["--upload"], { ROBOT_KEY: fresh, ROBOT_IP: "192.0.2.9" }).code, 0);
  assert.deepEqual(saved().home, { ...FILE.home, token: fresh });
  write({ did: "999" });
  assert.match(login("ok", ["--upload"]).text, /stays as it is, because it is for another robot\./);
  assert.deepEqual(saved(), { ...FILE, did: "999" });
});

test("the robot has another address than Xiaomi or the file says", { timeout: 60_000 }, async () => {
  const fake = await pretend();
  const AWAY = { home: { ...FILE.home, ip: "127.0.0.9" } };
  const [found, given, none] = ["found", "given", "none"].map((d) => path.join(home, d)) as [string, string, string];
  const at = (dir: string) => JSON.parse(readFileSync(path.join(dir, "xiaomi-session.json"), "utf8")).home;
  try {
    // Found by the search, in the same small network. Only looked at, it is not saved.
    write(AWAY, found);
    write({ home: { ...FILE.home, way: "direct_only", ip: "127.0.9.9" } }, given);
    write({ home: { ...FILE.home } }, none);
    const [look, ip, login] = await Promise.all([
      withRobot("connection.ts", [], "ok", { ROBOVACUUM_DATA: found }),
      // The way stays when only the address is given.
      withRobot("connection.ts", ["--ip", "127.0.0.1"], "ok", { ROBOVACUUM_DATA: given }),
      // Xiaomi knows no address: the one that worked last does.
      withRobot("xiaomi-login.ts", [], "ok", { ROBOVACUUM_DATA: none, ROBOT_IP: "" }),
    ]);
    assert.match(look.text, /The robot's address is 127\.0\.0\.1 now\. To save it:\n {2}docker exec .* connection -- --ip 127\.0\.0\.1\n$/);
    assert.equal(at(found).ip, "127.0.0.9");
    assert.match(ip.text, /Saved: the program at home still talks directly to the robot in the home network, without Xiaomi's cloud/);
    assert.deepEqual(at(given), { way: "direct_only", ip: "127.0.0.1", token: TOKEN });
    assert.match(login.text, /The program at home will still talk directly/);
    assert.equal(at(none).ip, "127.0.0.1");

    assert.equal((await withRobot("connection.ts", ["--direct"], "ok", { ROBOVACUUM_DATA: found })).code, 0);
    assert.equal(at(found).ip, "127.0.0.1");
    // A mistyped address does not take the place of one that works.
    const typo = await withRobot("xiaomi-login.ts", ["--ip", "127.0.7.7"], "ok", { ROBOVACUUM_DATA: found, ROBOT_IP: "" });
    assert.match(typo.text, /, 127\.0\.7\.7 \.\.\.\n[\s\S]*, 127\.0\.0\.1 \.\.\.\nIt answers/);
    assert.equal(at(found).ip, "127.0.0.1");
    // Given at the login, when nothing is saved yet.
    assert.equal((await withRobot("xiaomi-login.ts", ["--direct-only", "--ip", "127.0.0.1"], "ok", { ROBOT_IP: "" })).code, 0);
    assert.deepEqual(saved().home, { ip: "127.0.0.1", token: TOKEN, way: "direct_only" });
  } finally {
    await fake.close();
  }
});

test("a robot that does not answer directly: what to look at, and nothing is lost", { timeout: 120_000 }, async () => {
  const none = await withRobot("connection.ts");
  assert.match(none.text, /There is no saved Xiaomi login yet\. Run first:\n/);

  // Each looks for the robot for some seconds, so they run at the same time, each with its own folder.
  const folder = (d: string) => ({ ROBOVACUUM_DATA: path.join(home, d) });
  const at = (d: string) => JSON.parse(readFileSync(path.join(home, d, "xiaomi-session.json"), "utf8"));
  write({}, path.join(home, "chosen"));
  write({ home: { ...FILE.home, way: "cloud" } }, path.join(home, "other"));
  write({ session: undefined, home: { ...FILE.home, way: "direct_only" } }, path.join(home, "map"));
  write({ did: "999", session: undefined, home: { ...FILE.home, way: "direct_only" } }, path.join(home, "second"));
  const [first, chosen, again, alone, map, second, asked] = await Promise.all([
    withRobot("xiaomi-login.ts"),
    withRobot("xiaomi-login.ts", [], "ok", folder("chosen")),
    withRobot("connection.ts", ["--direct"], "ok", folder("other")),
    withRobot("xiaomi-login.ts", ["--direct-only"], "ok", folder("empty")),
    withRobot("xiaomi-login.ts", ["--direct", "--ip", "127.0.7.7"], "ok", folder("map")),
    withRobot("xiaomi-login.ts", [], "ok", folder("second")),
    withRobot("xiaomi-login.ts", ["--direct"], "untested", folder("asked")),
  ]);

  assert.equal(first.code, 0, first.text);
  assert.match(first.text, /It does not work now\. Nobody answers at 127\.0\.0\.1, .*\n {2}- Is this computer in the same home network as the robot/);
  assert.match(first.text, /will talk through Xiaomi's cloud\.\nTo try the direct way again, without a new QR code: .* connection -- --direct\n/);
  assert.deepEqual(saved().home, { ip: "127.0.0.1", token: TOKEN, way: "cloud", fallback: true });

  // The owner has chosen this way: a robot that is off for a while does not change it.
  assert.equal(chosen.code, 0, chosen.text);
  assert.match(chosen.text, /The program at home will still talk directly/);
  assert.ok(chosen.text.includes("connection -- --ip 192.168.1.50"), chosen.text);
  assert.equal(at("chosen").home.way, "direct");
  assert.notEqual(at("chosen").issuedAt, 1);

  assert.equal(again.code, 1);
  assert.match(again.text, /The direct way does not work now\. Nobody answers[\s\S]*Nothing was changed\.\n$/);
  assert.ok(again.text.includes("connection -- --direct --ip 192.168.1.50"), again.text);
  assert.deepEqual(at("other"), { ...FILE, home: { ...FILE.home, way: "cloud" } });

  assert.equal(alone.code, 1);
  assert.ok(alone.text.includes("run login -- --direct-only --ip 192.168.1.50"), alone.text);
  assert.match(alone.text, /you asked for a program without Xiaomi's cloud\. Nothing was saved\.\n$/);
  assert.equal(existsSync(path.join(home, "empty", "xiaomi-session.json")), false);

  // Without the cloud before, now with the map: that is no reason to go through the cloud.
  assert.equal(map.code, 0, map.text);
  assert.match(map.text, /The address 127\.0\.7\.7 was not saved\.\nThe program at home will talk directly to the robot in the home network; only the map/);
  assert.deepEqual(at("map").home, { ...FILE.home, way: "direct" });
  assert.ok(at("map").session.passToken);

  // Another robot, but "without the cloud" was chosen: no Xiaomi login gets into the file.
  assert.equal(second.code, 1);
  assert.match(second.text, /Nothing was saved\.\n$/);
  assert.equal(at("second").did, "999");

  // The cloud was no choice of the owner: the next login tries the direct way again, also with an untested model.
  assert.equal(asked.code, 0, asked.text);
  assert.deepEqual(at("asked").home, { ip: "127.0.0.1", token: TOKEN, way: "cloud", fallback: true });
  const fake = await pretend();
  try {
    assert.equal((await withRobot("xiaomi-login.ts")).code, 0);
    assert.deepEqual(saved().home, { ip: "127.0.0.1", token: TOKEN, way: "direct" });
    assert.equal((await withRobot("xiaomi-login.ts", [], "ok", folder("second"))).code, 0);
    assert.deepEqual([at("second").did, at("second").home.way, at("second").session], ["111", "direct_only", undefined]);
    fake.robot.did = "333";
    assert.equal((await withRobot("xiaomi-login.ts", [], "untested", folder("asked"))).code, 0);
    assert.equal(at("asked").home.way, "direct");
  } finally {
    await fake.close();
  }
});

test("without the robot's key there is no direct way, and no circle of commands", async () => {
  write({ home: undefined });
  const old = await withRobot("connection.ts", ["--direct"]);
  assert.equal(old.code, 1);
  assert.match(old.text, /The robot's key is not saved here: this login is older than the direct way, .*:\n.* login -- --direct\n$/);
  write({ home: { ...FILE.home, way: "cloud", token: "" } });
  assert.match((await withRobot("connection.ts", ["--direct"])).text, /The robot's key is not saved here: .* or Xiaomi gave no key\./);
  assert.equal(saved().home.way, "cloud");

  // An address does not help without the key.
  const none = login("ok", ["--direct-only"], { ROBOT_IP: "" });
  assert.match(none.text, /It cannot be tried: the robot's key is missing\.\n\nError:\nWithout the robot's key there is no direct way, .* Nothing was saved\.\n$/);

  // The key came just now: a robot that stays silent is not a reason for another login.
  const fake = await pretend();
  fake.token = "f".repeat(32);
  try {
    const r = await withRobot("xiaomi-login.ts", ["--direct"]);
    assert.match(r.text, /It does not work now\. The robot is in the home network, but it did not answer\. Try again in a few minutes\.\n/);
    assert.doesNotMatch(r.text, /run the Xiaomi login again/);
  } finally {
    await fake.close();
  }
});
