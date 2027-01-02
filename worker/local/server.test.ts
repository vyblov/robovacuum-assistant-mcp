// Starts the real program (workerd, database, storage) in a temporary folder. Run: npm run test:local
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { forServer, loginFile } from "../scripts/login-file.ts";
import { privateDir, writePrivate } from "../scripts/private-files.ts";
import { newPassword, originFor, passwordFile, type Running, settingsFrom, start, startLine } from "./server.ts";
import { TOKEN, UdpRobot } from "./udp-robot.ts";

const dataDir = mkdtempSync(path.join(tmpdir(), "robovacuum-assistant-"));
const settings = { ...settingsFrom({ ROBOVACUUM_DATA: dataDir, TIMEZONE: "Europe/Kyiv", PUBLIC_URL: "https://vacuum.example" }), port: 0 };
const lines: string[] = [];
let app: Running;
const password = () => readFileSync(passwordFile(dataDir), "utf8").trim();

/** fetch() does not let a test choose the Host header. `from`: the address of this computer that the request comes from. */
function call(p: string, { host, from, method = "GET", headers = {}, body }: { host?: string; from?: string; method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }>((resolve, reject) => {
    const u = new URL(app.url);
    const req = request({ host: "127.0.0.1", localAddress: from, port: u.port, path: p, method, headers: { Host: host ?? u.host, ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on("error", reject).end(body);
  });
}

const login = (pw: string, origin = app.url, host?: string, extra: Record<string, string> = {}, from?: string) =>
  call("/login", { method: "POST", host, from, headers: { "Content-Type": "application/json", Origin: origin, ...extra }, body: JSON.stringify({ password: pw }) });
const cookieOf = (r: { headers: Record<string, unknown> }) => (r.headers["set-cookie"] as string[])[0]!.split(";")[0]!;

before(async () => {
  app = await start(settings, (l) => lines.push(l));
});
after(async () => {
  await app?.stop();
  rmSync(dataDir, { recursive: true, force: true });
});

test("serves the page with its security headers, which let no other site show it, and not the files behind it", async () => {
  const page = await call("/");
  assert.equal(page.status, 200);
  assert.match(page.text, /<title>RoboVacuum Assistant/);
  assert.match(String(page.headers["content-security-policy"]), /^default-src 'none'; script-src 'self';.* frame-ancestors 'none'$/);
  assert.equal(page.headers["x-content-type-options"], "nosniff");
  assert.equal((await call("/panel.js")).headers["content-type"], "text/javascript; charset=utf-8");
  for (const p of ["/_headers", "/../wrangler.jsonc", "/..%2f..%2f.secrets%2fowner-password.txt", "/owner-password.txt"]) assert.equal((await call(p)).status, 404, p);
});

test("makes a password at the first start, and the panel says where the program runs", async () => {
  assert.ok(lines.some((l) => l.includes(password())));
  assert.equal((await login("wrong-wrong-wrong-wrong")).status, 403);
  const ok = await login(password());
  assert.equal(ok.status, 200);
  const state = await call("/api/state", { headers: { Cookie: cookieOf(ok) } });
  const value = JSON.parse(state.text);
  assert.equal(value.place, "home");
  assert.equal(value.problem, "no_login");
  assert.equal(value.tz, "Europe/Kyiv");
});

test("answers only to its own names, and calls a visitor through the public address https", async () => {
  assert.equal((await call("/", { host: "evil.example" })).status, 421);
  assert.equal((await call("/", { host: "192.168.1.5:8787" })).status, 421);
  const ok = await login(password(), "https://vacuum.example", "vacuum.example");
  assert.equal(ok.status, 200);
  assert.match(String(ok.headers["set-cookie"]), /^__Host-vacuum_panel=.*; Secure/);
  assert.equal((await login(password(), "http://vacuum.example", "vacuum.example")).status, 403);
  const meta = JSON.parse((await call("/.well-known/oauth-protected-resource/mcp", { host: "vacuum.example" })).text);
  assert.equal(meta.resource, "https://vacuum.example/mcp");
  assert.equal(originFor("localhost.evil.example", null), null);
  assert.equal(originFor("LOCALHOST:8787", null), "http://localhost:8787");
  assert.equal(originFor("vacuum.example", null), null);
  assert.equal(originFor("a@localhost", null), null);
});

test("a visitor cannot send the headers by which the runtime is controlled", async () => {
  const meta = (headers = {}) => call("/.well-known/oauth-protected-resource/mcp", { headers });
  const { status, text } = await meta();
  assert.equal(status, 200);
  // Two of Miniflare's own. Others, such as MF-Original-URL, change nothing in the answer here.
  for (const name of ["MF-Proxy-Shared-Secret", "MF-Route-Override"]) {
    const r = await meta({ [name]: "x" });
    assert.deepEqual([r.status, r.text], [status, text], name);
  }
});

test("a large request gets an answer and does not end the program", async () => {
  const body = "a".repeat(2_000_000);
  for (let i = 0; i < 5; i++) {
    for (const p of ["/mcp", "/api/state", "/register", "/nope"]) assert.equal((await call(p, { method: "POST", body })).status, 413, p);
  }
  // Without Content-Length, sent in pieces.
  assert.equal((await call("/mcp", { method: "POST", headers: { "Transfer-Encoding": "chunked" }, body })).status, 413);
  assert.equal((await call("/mcp", { method: "POST", body: "a".repeat(10_000) })).status, 401);
  assert.equal((await call("/")).status, 200);
});

// The Worker refuses these without reading them. A runtime that then closes the connection loses an answer now and then
// (3 of 1000 on one computer, seen as 502), too seldom for a test. That it closes them shows at once: each request
// needs a new connection. The channel is that of undici, with which Miniflare talks to the runtime.
test("a long request that is refused does not cost the connection to the runtime, and so not the answer", async () => {
  const REQUESTS = 20;
  let connections = 0;
  const count = () => void connections++;
  subscribe("undici:client:connected", count);
  try {
    for (let i = 0; i < REQUESTS; i++) assert.equal((await call("/mcp", { method: "POST", body: "a".repeat(120_000) })).status, 401);
  } finally {
    unsubscribe("undici:client:connected", count);
  }
  // Not 1: one that was not used for a second is closed, which may happen on a busy computer.
  assert.ok(connections < REQUESTS / 2, `${connections} connections for ${REQUESTS} requests`);
});

const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const register = (address: string, host?: string) =>
  call("/register", { method: "POST", host, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [address], client_name: "Claude", token_endpoint_auth_method: "none" }) });

test("the runtime answers only this server, on the port of its own that it opens too", async () => {
  // Every other program on this computer can reach that port, and nothing there would check the address or the visitor.
  let port = 0;
  const note = (m: unknown) => void (port = Number((m as { connectParams: { port: string } }).connectParams.port));
  subscribe("undici:client:connected", note);
  for (let i = 0; i < 50 && !port; i++) {
    await call("/nope"); // the connection of an earlier test may still be open: it closes after a second without use
    if (!port) await new Promise((r) => setTimeout(r, 1500));
  }
  unsubscribe("undici:client:connected", note);
  const ask = (path: string, headers: Record<string, string> = {}) =>
    new Promise<number>((resolve, reject) => request({ host: "127.0.0.1", port, path, headers }, (res) => (res.resume(), resolve(res.statusCode!))).on("error", reject).end());
  for (const p of ["/", "/mcp", "/login", "/.well-known/oauth-protected-resource/mcp"]) assert.equal(await ask(p), 403, p);
  assert.equal(await ask("/", { "X-From-Server": "1", "MF-Original-URL": "http://localhost/" }), 403);
  // The same header from a visitor of the real port changes nothing.
  assert.equal((await call("/", { method: "POST", headers: { "X-From-Server": "1" } })).status, 200);
});

test("an error that the Worker does not catch is not shown to the visitor, and a long path does not fill the log", async () => {
  // The storage refuses a key that long, and the library of the sign-in does not expect that.
  const form = { grant_type: "authorization_code", client_id: "z".repeat(600), code: "a:b:c" };
  const r = await call("/token", { method: "POST", host: "vacuum.example", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
  assert.deepEqual([r.status, r.text], [500, "The program did not answer. Try again in a moment.\n"]);
  assert.equal((await call(`/${"a".repeat(5000)}`, { method: "TRACE" })).status, 502); // the runtime takes no TRACE
  assert.match(lines.at(-1)!, /^TRACE \/a+: /);
  assert.ok(lines.at(-1)!.length < 300, String(lines.at(-1)!.length));
});

test("Claude can register here too: the day's count finds the database", async () => {
  assert.equal((await register("https://claude.ai/some/other/page")).status, 400);
  const r = await register(CLAUDE);
  assert.equal(r.status, 201, r.text);
});

test("Claude can be connected through the public address, whichever address was opened first", async () => {
  for (const [host, origin] of [[undefined, app.url], ["vacuum.example", "https://vacuum.example"]] as const) {
    const client_id = JSON.parse((await register(CLAUDE, host)).text).client_id as string;
    const ask = { response_type: "code", client_id, redirect_uri: CLAUDE, state: "s", code_challenge: "c".repeat(43), code_challenge_method: "S256", resource: `${origin}/mcp` };
    const page = await call(`/authorize?${new URLSearchParams(ask)}`, { host });
    assert.equal(page.status, 200, `${origin}: ${page.text}`);
  }
});

test("a request that comes one byte at a time takes no more memory than its size", { timeout: 60_000 }, async () => {
  const BYTES = 120_000; // below the limit, so the program has to keep it
  const SENDERS = 5;
  const piece = Buffer.from("1\r\nx\r\n".repeat(1000));
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  /** Only what is really held: the rubbish is collected first. */
  const held = () => {
    collect();
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
  };
  const before = held();
  let most = 0;
  const watch = setInterval(() => (most = Math.max(most, held() - before)), 100);
  const answers = await Promise.all(
    Array.from({ length: SENDERS }, () => new Promise<string>((resolve, reject) => {
      const u = new URL(app.url);
      const socket = connect(Number(u.port), "127.0.0.1", async () => {
        socket.write(`POST /mcp HTTP/1.1\r\nHost: ${u.host}\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n`);
        for (let sent = 0; sent < BYTES; sent += 1000) await new Promise((next) => socket.write(piece, next));
        socket.write("0\r\n\r\n");
      });
      let text = "";
      socket.setEncoding("utf8").on("data", (d) => (text += String(d))).on("end", () => resolve(text)).on("error", reject);
    })),
  );
  clearInterval(watch);
  for (const a of answers) assert.match(a, /^HTTP\/1\.1 401 /);
  assert.ok(most < 40e6, `${Math.round(most / 1e6)} MB for ${SENDERS} requests of 0.1 MB`);
});

test("a visitor who breaks off in the middle does not end the program", async () => {
  for (const size of [100, 100_000, 1_000_000]) {
    await new Promise<void>((resolve) => {
      const u = new URL(app.url);
      const req = request({ host: "127.0.0.1", port: u.port, path: "/mcp", method: "POST", headers: { Host: u.host, "Content-Length": 2_000_000 } });
      req.on("error", () => {}).on("close", resolve);
      req.write("a".repeat(size), () => req.destroy());
    });
  }
  assert.equal((await call("/mcp", { method: "POST", body: "{}" })).status, 401);
});

test("runs the scheduled check", async () => {
  assert.equal(await app.check(), "ok");
});

test("keeps the settings after a restart, and a new password ends the old sessions", { timeout: 40_000 }, async () => {
  await app.stop();
  app = await start(settings, (l) => lines.push(l)); // also: the tables are not created twice
  const old = password();
  const cookie = cookieOf(await login(old));
  const auto = { enabled: true, times: ["09:30"], days: ["mon"], trigger: "missed", wait_minutes: 10 };
  const saved = await call("/api/auto", { method: "POST", headers: { "Content-Type": "application/json", Origin: app.url, Cookie: cookie }, body: JSON.stringify(auto) });
  assert.equal(JSON.parse(saved.text).ok, true, saved.text);
  await app.stop();
  app = await start(settings, (l) => lines.push(l));
  assert.deepEqual(JSON.parse((await call("/api/state", { headers: { Cookie: cookie } })).text).auto.times, ["09:30"]);

  newPassword(dataDir);
  for (let i = 0; i < 40 && !lines.some((l) => l.includes("owner-password.txt changed: taken over")); i++) await new Promise((r) => setTimeout(r, 500));
  assert.equal((await call("/api/state", { headers: { Cookie: cookie } })).status, 401);
  assert.equal((await login(old)).status, 403);
  assert.equal((await login(password())).status, 200);
});

test("without TIMEZONE the last one given is used, and the first line says where the zone comes from", async () => {
  const line = (s: ReturnType<typeof settingsFrom>) => startLine(s, "http://localhost:8787");
  assert.equal(line(settingsFrom({ TIMEZONE: "Europe/Berlin", ROBOVACUUM_DATA: dataDir })), "RoboVacuum Assistant: http://localhost:8787   (time zone Europe/Berlin, from TIMEZONE)");
  // The program in this folder was started with Europe/Kyiv; Berlin was only read above.
  assert.equal(line(settingsFrom({ ROBOVACUUM_DATA: dataDir })), "RoboVacuum Assistant: http://localhost:8787   (time zone Europe/Kyiv, the last one given in TIMEZONE)");
  const empty = mkdtempSync(path.join(tmpdir(), "robovacuum-assistant-"));
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  assert.equal(line(settingsFrom({ ROBOVACUUM_DATA: empty })), `RoboVacuum Assistant: http://localhost:8787   (time zone ${own}, that of this computer)`);
  // An empty one still stops the start (the container), and a file with a wrong name in it is named.
  assert.throws(() => settingsFrom({ TIMEZONE: "", ROBOVACUUM_DATA: dataDir }), /Set TIMEZONE/);
  writeFileSync(path.join(empty, "timezone.txt"), "Mars/Base\n");
  assert.throws(() => settingsFrom({ ROBOVACUUM_DATA: empty }), /timezone\.txt is not a time zone: "Mars\/Base"\. Set TIMEZONE\./);
  assert.equal(settingsFrom({ TIMEZONE: "Europe/Berlin", ROBOVACUUM_DATA: empty }).timezone, "Europe/Berlin");
  rmSync(empty, { recursive: true, force: true });

  // Given anew, it is the one that is kept.
  await app.stop();
  app = await start({ ...settings, ...settingsFrom({ TIMEZONE: "Europe/Berlin", ROBOVACUUM_DATA: dataDir }), port: 0 }, (l) => lines.push(l));
  assert.equal(settingsFrom({ ROBOVACUUM_DATA: dataDir }).timezone, "Europe/Berlin");
});

test("is open only to this computer, unless HOST says otherwise", async () => {
  const host = (env: object) => settingsFrom({ TIMEZONE: "Etc/UTC", ROBOVACUUM_DATA: dataDir, ...env }).host;
  assert.equal(host({}), "127.0.0.1");
  assert.equal(host({ HOST: "0.0.0.0" }), "0.0.0.0");
  const opens = (address: string) => new Promise<boolean>((resolve) => {
    const socket = connect({ port: Number(new URL(app.url).port), host: address, timeout: 5000 });
    const end = (is: boolean) => (socket.destroy(), resolve(is));
    socket.on("connect", () => end(true)).on("error", () => end(false)).on("timeout", () => end(false));
  });
  assert.equal(await opens("127.0.0.1"), true);
  // Also this computer, but it answers only if the program listens on every address. A Mac normally does not have it: there this proves nothing.
  assert.equal(await opens("127.0.0.2"), false);
});

test("no other user of the computer can read the files with secrets", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "robovacuum-assistant-"));
  const file = path.join(dir, "secret.txt");
  try {
    writeFileSync(file, "old");
    chmodSync(file, 0o644); // does nothing on Windows
    chmodSync(dir, 0o755);
    privateDir(dir);
    writePrivate(file, "new");
    assert.equal(readFileSync(file, "utf8"), "new");
    if (process.platform !== "win32") {
      assert.equal(statSync(dir).mode & 0o777, 0o700);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      return;
    }
    // icacls writes letters outside ASCII in the code page of the console, so only the others are compared.
    const ascii = (s: string) => s.toLowerCase().replace(/[^\x20-\x7e]/g, "");
    for (const p of [dir, file]) {
      const { stdout } = spawnSync("icacls", [p], { encoding: "utf8", windowsHide: true });
      // One line for each user or group that may use it.
      const who = stdout.split("\n").filter((l) => /:\(/.test(l));
      assert.equal(who.length, 1, stdout);
      assert.ok(ascii(who[0]!).includes(ascii(`${process.env.USERDOMAIN}\\${process.env.USERNAME}:`)), stdout);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refuses settings that make no sense", () => {
  for (const TIMEZONE of ["Mars/Base", ""]) assert.throws(() => settingsFrom({ TIMEZONE }), /TIMEZONE/);
  assert.throws(() => settingsFrom({ PORT: "abc" }), /PORT/);
  for (const u of ["http://vacuum.example", "vacuum.example", "https://vacuum.example/panel"]) assert.throws(() => settingsFrom({ PUBLIC_URL: u }), /PUBLIC_URL/, u);
  // The address of the messages to the phone is a secret: what is wrong with it is said without it.
  for (const u of ["http://ntfy.example/secret-topic", "secret-topic", "https://me:secret@ntfy.example/t"]) {
    assert.throws(() => settingsFrom({ ALERT_URL: u }), (e: Error) => /^ALERT_URL has to be/.test(e.message) && !/secret|ntfy/.test(e.message), u);
  }
});

const until = async (what: () => boolean) => {
  for (let i = 0; i < 100 && !what(); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(what(), lines.slice(-5).join("\n"));
};

test("takes over a login with the direct way while it runs, and controls the robot in the home network", { timeout: 60_000 }, async () => {
  const fake = await new UdpRobot().open();
  await app.stop();
  app = await start(settings, (l) => lines.push(l), { hello: 200, read: 300, readAll: 1500 });
  const cookie = cookieOf(await login(password()));
  const get = async (p: string) => JSON.parse((await call(p, { headers: { Cookie: cookie } })).text);
  const post = async (p: string, body: unknown) => JSON.parse((await call(p, { method: "POST", headers: { "Content-Type": "application/json", Origin: app.url, Cookie: cookie }, body: JSON.stringify(body) })).text);
  const file = (home: object, more: object = {}) =>
    writeFileSync(loginFile(dataDir), JSON.stringify({ version: 1, issuedAt: Date.now(), vaultKey: "k", did: fake.robot.did, model: fake.robot.model, home: { ip: "127.0.0.1", token: TOKEN, port: fake.port, ...home }, ...more }));
  try {
    file({ way: "direct_only" });
    await until(() => lines.some((l) => /^It talks directly to the robot in the home network, without Xiaomi's cloud/.test(l)));
    // As the page asks: several things at once, of a robot that takes one at a time.
    const [state, rooms, parts, map] = await Promise.all(["/api/state", "/api/rooms", "/api/parts", "/api/map"].map(get));
    assert.equal(state.robot.status, 9, JSON.stringify(state));
    assert.equal(state.way, "direct_only");
    assert.equal(rooms.rooms.length, 3);
    assert.equal(parts.parts.length, 5);
    assert.match(map.detail, /works without the Xiaomi cloud/);
    assert.equal(fake.collisions, 0);
    assert.equal(await app.check(), "ok");

    const clean = await post("/api/clean", { mode: "dry", rooms: [5], mapUid: rooms.mapUid });
    assert.equal(clean.code, "started", JSON.stringify(clean));
    assert.equal((await post("/api/command", { command: "stop" })).ok, true);
    assert.deepEqual(fake.robot.log, ["set 2.4=1", 'action 2.16 [{"piid":15,"value":"5"}]', "action 2.2 []"]);

    fake.away = true;
    assert.equal((await get("/api/state")).problem, "offline");
    fake.away = false;
    fake.token = "f".repeat(32); // connected to Wi-Fi anew
    for (let i = 0; i < 3; i++) await get("/api/state");
    assert.equal((await get("/api/state")).problem, "robot_key");
    fake.token = TOKEN;

    // Another login of the same way: the program changes over to its key and address.
    const moved = new UdpRobot();
    moved.token = "e".repeat(32);
    await moved.open();
    try {
      moved.robot.battery = 42;
      const before = lines.length;
      file({ way: "direct_only", token: moved.token, port: moved.port });
      await until(() => lines.slice(before).some((l) => l.startsWith("It talks directly")));
      assert.equal((await get("/api/state")).robot.battery, 42);
    } finally {
      await moved.close();
    }

    // Damaged data of the direct way do not lead to the cloud.
    file({ way: "direct", token: "" }, { session: {} });
    await until(() => lines.some((l) => /The saved login is damaged: the robot's key is missing/.test(l)));
    assert.equal((await get("/api/state")).problem, "no_login");
  } finally {
    rmSync(loginFile(dataDir));
    await fake.close();
  }
  assert.ok(!lines.join("\n").includes(TOKEN));
});

test("sends its messages to the phone to ALERT_URL, here also over http in the same network", async () => {
  const got: string[] = [];
  let status = 503;
  const phone = createServer((req, res) => {
    let text = "";
    req.setEncoding("utf8").on("data", (d) => (text += d)).on("end", () => (got.push(`${req.method} ${req.url} ${text}`), res.writeHead(status, { Location: "/elsewhere" }).end()));
  });
  await new Promise<void>((ok) => phone.listen(0, "127.0.0.1", ok));
  await app.stop();
  const ALERT_URL = `http://127.0.0.1:${(phone.address() as AddressInfo).port}/secret-topic`;
  app = await start({ ...settings, vars: settingsFrom({ TIMEZONE: "Europe/Kyiv", ROBOVACUUM_DATA: dataDir, ALERT_URL }).vars }, (l) => lines.push(l));
  try {
    for (status of [503, 302, 200]) {
      const before = got.length;
      await app.check();
      assert.ok(got.length > before, String(status));
    }
    const all = got.length;
    await app.check();
    assert.equal(got.length, all); // it got through, so it is not sent again
    assert.deepEqual([...new Set(got)], ["POST /secret-topic Alerts are on. A message comes only when something needs you."]);
    assert.ok(!lines.join("\n").includes("secret-topic"));
  } finally {
    phone.close();
    await app.stop();
    app = await start(settings, (l) => lines.push(l));
  }
});

test("a start that fails ends, and does not keep the process alive", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "robovacuum-assistant-"));
  const code = `
    const { settingsFrom, start } = await import(${JSON.stringify(new URL("./server.ts", import.meta.url).href)});
    await start({ ...settingsFrom({ ROBOVACUUM_DATA: ${JSON.stringify(dir)}, TIMEZONE: "Europe/Kyiv" }), port: 0 }).catch((e) => console.log("failed:", e.message));`;
  // Node.js itself in the place of workerd: it ends at once with an error, as workerd does on a computer without trusted certificates.
  // Not spawnSync: that stops this process too, for longer than its server keeps a connection open, and the next request would find it closed.
  const r = await new Promise<{ error: Error | null; stdout: string; stderr: string }>((done) =>
    execFile(process.execPath, ["--input-type=module", "--eval", code], { timeout: 30_000, env: { ...process.env, MINIFLARE_WORKERD_PATH: process.execPath } }, (error, stdout, stderr) => done({ error, stdout, stderr })),
  );
  rmSync(dir, { recursive: true, force: true });
  assert.match(r.stdout, /failed: /, r.stderr);
  assert.equal(r.error, null);
});

test("the Worker gets the login without the robot's key", () => {
  const session = { passToken: "p" };
  const text = (way: string, more: object = { session }) => JSON.stringify({ version: 1, issuedAt: 7, vaultKey: "k", did: "123456789", model: "m", home: { way, ip: "192.168.1.5", token: TOKEN }, ...more });
  const direct = forServer(text("direct"));
  assert.deepEqual(JSON.parse(direct.vars.XIAOMI_SESSION).session, session);
  assert.deepEqual(JSON.parse(direct.vars.HOME_ROBOT!), { did: "123456789", model: "m", issuedAt: 7 });
  assert.deepEqual(direct.robot, { did: "123456789", ip: "192.168.1.5", token: TOKEN });
  assert.equal(forServer(text("direct_only")).vars.XIAOMI_SESSION, "");
  const cloud = forServer(text("cloud"));
  assert.equal(cloud.robot, null);
  assert.equal(cloud.vars.HOME_ROBOT, undefined);
  for (const w of ["direct", "direct_only", "cloud"]) assert.ok(!JSON.stringify(forServer(text(w)).vars).includes(TOKEN), w);
  // A file of an older version, none, and one that is cut off: as before.
  assert.equal(forServer(text("cloud", { home: undefined, session })).robot, null);
  assert.deepEqual(forServer(""), { vars: { XIAOMI_SESSION: "" }, robot: null });
  for (const bad of [text("direct").slice(0, -1), "null", "{oops"]) {
    const { problem, ...rest } = forServer(bad);
    assert.deepEqual(rest, { vars: { XIAOMI_SESSION: "damaged" }, robot: null }, "nor the text itself: the key may be in it");
    assert.match(problem!, /^The saved login is damaged: the file is cut off or was changed\. Run: .*run login$/);
  }
});

// Last: it uses up the sign-in tries of this minute.
test("a visitor cannot choose the address that the sign-in limit counts, or the address of the request", async () => {
  const codes: number[] = [];
  /** Any address 127.x.y.z is this computer, so a program here could take another one for each try. A Mac has only the first. */
  const from = (i: number) => (process.platform === "darwin" ? undefined : `127.0.0.${i + 1}`);
  // The limit is 10 in each minute of the clock. 21 tries reach it also when a minute ends between them.
  for (let i = 0; i < 21 && !codes.includes(429); i++) codes.push((await login("wrong-wrong-wrong-wrong", app.url, undefined, { "CF-Connecting-IP": `192.0.2.${i}`, "MF-Original-URL": "https://vacuum.example/login" }, from(i))).status);
  assert.ok(codes.includes(429), codes.join());
});
