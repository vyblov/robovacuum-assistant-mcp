// Runs RoboVacuum Assistant without Cloudflare: on your own computer or server, with or without Docker.
//
//   npm run local            builds the Worker and starts this server on http://localhost:8787
//
// The Worker is the same program as in the cloud. workerd, Cloudflare's open-source runtime, runs it here, started
// by Miniflare, which also gives it the database and the storage as files. This server adds what the cloud
// does around a Worker: the static page, the address of the visitor, the check every 5 minutes, the tables.
// It also has what the cloud does not: a direct way to the robot in the home network (robot.ts).
//
// Everything is kept in one folder: .secrets next to `worker`, or /data in the container (ROBOVACUUM_DATA; only for
// the container, because the program then names docker commands). Treat it like a password.
//   xiaomi-session.json   from scripts/xiaomi-login.ts: the Xiaomi login, the robot's own key and the way to the robot
//   owner-password.txt    made at the first start; a new one: npm run local:password
//   timezone.txt          the last TIMEZONE given
//   storage/              the database and the connections of Claude and ChatGPT
//
// Other settings (environment variables):
//   TIMEZONE     of the home, such as Europe/Berlin; without it, the last one given, then the time zone of this computer
//   PORT, HOST   8787 and 127.0.0.1 (only this computer)
//   PUBLIC_URL   https://... if something with a certificate (a tunnel, a reverse proxy) leads here
//   GITHUB_*, GOOGLE_*, ALLOWED_*   the optional ways to sign in, as in docs/sign-in.md
//   ALERT_URL, ALERT_LANGUAGE       messages to your phone, as in docs/alerts.md
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, unwatchFile, watchFile } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare, type MiniflareOptions, Response } from "miniflare";
import { WAY_TEXT } from "../scripts/connection.ts";
import { commandText, type ForServer, forServer, loginFile } from "../scripts/login-file.ts";
import { makePassword } from "../scripts/make-password.ts";
import { privateDir, writePrivate } from "../scripts/private-files.ts";
import { alertAddress } from "../src/alerts.ts";
import { type RobotCall, wayOf } from "../src/session.ts";
import { answerCall, Robot, type Times } from "./robot.ts";

const workerDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHECK_EVERY_MS = 5 * 60_000;

export type Settings = {
  dataDir: string;
  timezone: string;
  /** Where it comes from: the variable, the file of an earlier start, or this computer. */
  timezoneFrom: "given" | "saved" | "computer";
  host: string;
  /** 0 = any free one (tests). */
  port: number;
  publicUrl: URL | null;
  /** Passed to the Worker as they are. */
  vars: Record<string, string>;
};

/** Environment variables. */
type Env = Record<string, string | undefined>;
export const dataDirFrom = (env: Env) => env.ROBOVACUUM_DATA || path.resolve(workerDir, "..", ".secrets");

const PASSED_ON = ["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET", "ALLOWED_GITHUB_ID", "ALLOWED_GITHUB_LOGIN", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "ALLOWED_GOOGLE_EMAILS", "ALERT_URL", "ALERT_LANGUAGE"];

export function settingsFrom(env: Env): Settings {
  if (env.TIMEZONE === "") throw new Error("Set TIMEZONE to the time zone of your home, for example: -e TIMEZONE=Europe/Berlin");
  // A variable is often set for one window only. Without it the clean of 10:00 must not move to 10:00 of another zone.
  const saved = readIfThere(timezoneFile(dataDirFrom(env)));
  const timezone = env.TIMEZONE || saved || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const timezoneFrom = env.TIMEZONE ? "given" : saved ? "saved" : "computer";
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    const where = timezoneFrom === "saved" ? timezoneFile(dataDirFrom(env)) : "TIMEZONE";
    throw new Error(`${where} is not a time zone: "${timezone}". ${timezoneFrom === "saved" ? "Set TIMEZONE. " : ""}Examples: Europe/Kyiv, Europe/Berlin.`);
  }
  const port = Number(env.PORT || 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT is not a port number: "${env.PORT}".`);
  let publicUrl: URL | null = null;
  if (env.PUBLIC_URL) {
    publicUrl = URL.canParse(env.PUBLIC_URL) ? new URL(env.PUBLIC_URL) : null;
    if (publicUrl?.protocol !== "https:" || publicUrl.pathname !== "/") throw new Error(`PUBLIC_URL must look like https://vacuum.example.com, not "${env.PUBLIC_URL}".`);
  }
  if (env.ALERT_URL) {
    const to = alertAddress(env.ALERT_URL, true);
    if ("problem" in to) throw new Error(`${to.problem}.`); // without the address: it is a secret, and this may stand in a log
  }
  const vars: Record<string, string> = { ALLOWED_GITHUB_ID: "0", ALLOWED_GITHUB_LOGIN: "" };
  for (const k of PASSED_ON) if (env[k]) vars[k] = env[k];
  return { dataDir: dataDirFrom(env), timezone, timezoneFrom, host: env.HOST || "127.0.0.1", port, publicUrl, vars };
}

export const passwordFile = (dataDir: string) => path.join(dataDir, "owner-password.txt");
const timezoneFile = (dataDir: string) => path.join(dataDir, "timezone.txt");
const readIfThere = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim() : "");

/** Makes a new owner's password; a running server takes it within a few seconds. */
export function newPassword(dataDir: string): string {
  privateDir(dataDir);
  const password = makePassword();
  writePrivate(passwordFile(dataDir), `${password}\n`);
  return password;
}

/**
 * The runtime opens a port of its own on this computer, and every program here can reach it. This word, new at each
 * start, shows that a request comes from this server, which has checked the address and named the visitor.
 */
const FROM_SERVER = randomBytes(32).toString("hex");

const NO_ANSWER = "The program did not answer. Try again in a moment.";

/**
 * What the runtime starts: the Worker, which here gets each request only after it has been read to its end. The Worker
 * refuses many requests without reading them. With a long one the runtime then closes the connection before it has
 * taken the rest, and now and then the system throws the answer away together with the connection ("ECONNRESET").
 * A request is held in memory once more for that, at most MAX_BODY_BYTES.
 *
 * It also keeps the words of an error from the visitor: the runtime is made for developers and would answer with them,
 * and with the folders of this computer. They go to the log.
 */
const ENTRY = `
import worker from "./index.js";
export default {
  ...worker,
  async fetch(request, env, ctx) {
    if (request.headers.get("X-From-Server") !== "${FROM_SERVER}") return new Response("Forbidden\\n", { status: 403 });
    try {
      return await worker.fetch(request.body ? new Request(request, { body: await request.arrayBuffer() }) : request, env, ctx);
    } catch (e) {
      console.error("A request failed: " + String(e).replace(/\\p{Cc}+/gu, " ").slice(0, 300));
      return new Response("${NO_ANSWER}\\n", { status: 500 });
    }
  },
};
`;

/** `robot`: asked by the Worker through its binding ROBOT; null when everything goes through Xiaomi's cloud. */
function runtimeOptions(s: Settings, login: ForServer, robot: Robot | null): MiniflareOptions {
  // One place for the date and the limits: the file the cloud deployment uses.
  const config = readFileSync(path.join(workerDir, "wrangler.jsonc"), "utf8");
  const compatibilityDate = /"compatibility_date":\s*"([\d-]+)"/.exec(config)![1]!;
  const script = path.join(workerDir, "dist", "index.js");
  if (!existsSync(script)) throw new Error("dist/index.js is missing: run `npm run build` first.");
  return convertV4MiniflareOptions({
    name: "robovacuum-assistant",
    modules: [
      { type: "ESModule", path: "entry.js", contents: ENTRY }, // the first one is the one that is started
      { type: "ESModule", path: "index.js", contents: readFileSync(script, "utf8") },
    ],
    compatibilityDate,
    compatibilityFlags: ["nodejs_compat"],
    bindings: {
      ...s.vars,
      TIMEZONE: s.timezone,
      RUNS_AT: "home",
      OWNER_PASSWORD: readIfThere(passwordFile(s.dataDir)),
      ...login.vars,
    },
    // The robot's key stays here: the Worker only says what to ask, and gets the answer.
    ...(robot ? { serviceBindings: { ROBOT: async (request) => Response.json(await answerCall(robot, (await request.json()) as RobotCall)) } } : {}),
    d1Databases: { DB: "robovacuum-assistant" },
    kvNamespaces: { OAUTH_KV: "robovacuum-assistant-oauth" },
    ratelimits: { AUTH_LIMITER: { namespace_id: "1001", simple: { limit: 10, period: 60 } } },
    resourcePersistencePath: path.join(s.dataDir, "storage"),
    // Nothing goes out except the Worker's own requests.
    cf: false,
    telemetry: { enabled: false },
    log: new Log(LogLevel.WARN),
  });
}

/** The statements of a migration file. Enough for the files there are; local/migrations.test.ts compares it with Cloudflare's own way. */
export const statementsOf = (sql: string) => sql.replace(/--.*$/gm, "").split(";").map((x) => x.trim()).filter(Boolean);

/** Creates the tables: every file in migrations/ once, in order. */
async function migrate(mf: Miniflare): Promise<void> {
  const db = await mf.getD1Database("DB");
  await db.prepare("CREATE TABLE IF NOT EXISTS local_migrations (name TEXT PRIMARY KEY)").run();
  const done = new Set((await db.prepare("SELECT name FROM local_migrations").all<{ name: string }>()).results.map((r) => r.name));
  const dir = path.join(workerDir, "migrations");
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(name)) continue;
    const statements = statementsOf(readFileSync(path.join(dir, name), "utf8"));
    // One transaction: a file is applied whole or not at all.
    await db.batch([...statements.map((x) => db.prepare(x)), db.prepare("INSERT INTO local_migrations (name) VALUES (?)").bind(name)]);
  }
}

// ---- the page ----

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

/** The files of public/ by address, with the headers of public/_headers, which has one block for every path. */
function staticFiles(): Map<string, { body: Buffer; headers: Record<string, string> }> {
  const dir = path.join(workerDir, "public");
  const common = Object.fromEntries(
    readFileSync(path.join(dir, "_headers"), "utf8")
      .split("\n")
      .filter((l) => /^\s+\S/.test(l))
      .map((l) => [l.slice(0, l.indexOf(":")).trim(), l.slice(l.indexOf(":") + 1).trim()]),
  );
  const files = new Map<string, { body: Buffer; headers: Record<string, string> }>();
  for (const name of readdirSync(dir)) {
    const type = TYPES[path.extname(name)];
    if (type) files.set(name === "index.html" ? "/" : `/${name}`, { body: readFileSync(path.join(dir, name)), headers: { ...common, "Content-Type": type, "Cache-Control": "no-cache" } });
  }
  return files;
}

// ---- requests ----

/**
 * The address the visitor used, or null for one that is not ours: a name that someone else points at this
 * computer must not open the panel. Over plain http only this computer itself is served.
 */
export function originFor(host: string | undefined, publicUrl: URL | null): string | null {
  if (!host || !/^[\w.:[\]-]+$/.test(host) || !URL.canParse(`http://${host}`)) return null;
  const url = new URL(`http://${host}`);
  if (publicUrl && host.toLowerCase() === publicUrl.host) return publicUrl.origin;
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ? url.origin : null;
}

/** Headers of one connection, and those the runtime itself would believe. */
const NOT_PASSED = /^(host|connection|keep-alive|transfer-encoding|upgrade|te|trailer|proxy-.*|expect|accept-encoding|content-length|cf-.*|mf-.*|x-forwarded-.*)$/;

function headersFor(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]!.toLowerCase();
    if (!NOT_PASSED.test(name) && !name.startsWith(":")) headers.append(name, req.rawHeaders[i + 1]!);
  }
  // The key of the sign-in limit. Every address 127.x.y.z is this computer, so they all count as one visitor.
  const from = req.socket.remoteAddress ?? "unknown";
  headers.set("CF-Connecting-IP", /^(::ffff:)?127\.|^::1$/.test(from) ? "127.0.0.1" : from);
  headers.set("X-From-Server", FROM_SERVER);
  return headers;
}

/** The largest request that is passed on. Real ones have a few KB, and each is held in memory until it is whole. */
const MAX_BODY_BYTES = 128 * 1024;

/**
 * The whole body, or null when it is larger than MAX_BODY_BYTES: the rest is then read and dropped, so that the
 * visitor gets the answer. One buffer that grows, not a list of the pieces: a visitor may send one byte at a time,
 * and each piece kept takes hundreds of bytes. Not Readable.toWeb(req): when the Worker answers before it has read
 * everything, Node throws from an event of the stream, where nothing can catch it, and the program ends.
 */
function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    let body = Buffer.alloc(4096);
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      const at = size;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        body = Buffer.alloc(0);
        return resolve(null);
      }
      if (size > body.length) {
        const larger = Buffer.alloc(Math.min(MAX_BODY_BYTES, Math.max(size, body.length * 2)));
        body.copy(larger, 0, 0, at);
        body = larger;
      }
      chunk.copy(body, at);
    });
    req.on("end", () => resolve(body.subarray(0, size)));
    req.on("error", reject); // also a visitor who breaks off
  });
}

function plain(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).end(`${text}\n`);
}

export type Running = {
  url: string;
  /** One scheduled check, as the timer runs it. */
  check(): Promise<string>;
  stop(): Promise<void>;
};

/** `times`: shorter waits for the robot, only in tests. */
export async function start(s: Settings, log: (line: string) => void = console.log, times?: Partial<Times>): Promise<Running> {
  privateDir(s.dataDir);
  if (s.timezoneFrom === "given" && readIfThere(timezoneFile(s.dataDir)) !== s.timezone) writePrivate(timezoneFile(s.dataDir), `${s.timezone}\n`);
  if (!readIfThere(passwordFile(s.dataDir))) {
    log(`\nPassword: ${newPassword(s.dataDir)}\nIt is kept in: ${passwordFile(s.dataDir)}\n`);
  }
  /** The present login and the connection to its robot. */
  let login = forServer(readIfThere(loginFile(s.dataDir)));
  const connect = () => (login.robot ? new Robot(login.robot, { log, times }) : null);
  let robot = connect();
  const sayWay = () => {
    if (login.problem) log(login.problem);
    else if (login.vars.XIAOMI_SESSION || robot) log(`It talks ${WAY_TEXT[wayOf({ ...login.vars, ROBOT: robot ? { fetch } : undefined })]}.`);
  };
  const mf = new Miniflare(runtimeOptions(s, login, robot));
  try {
    await mf.ready;
    await migrate(mf);
  } catch (e) {
    // What is already open would keep the process alive.
    await mf.dispose().catch(() => {});
    await robot?.close();
    throw e;
  }
  const files = staticFiles();

  const server = createServer((req, res) => {
    handle(req, res).catch((e: Error) => {
      if (res.headersSent) res.destroy();
      else {
        log(`${req.method} ${req.url?.split("?")[0]?.slice(0, 200)}: ${e.message}`);
        plain(res, 502, NO_ANSWER);
      }
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = originFor(req.headers.host, s.publicUrl);
    if (!origin) return plain(res, 421, "Unknown address. Open http://localhost, or set PUBLIC_URL (see docs/home.md).");
    if (!req.url?.startsWith("/")) return plain(res, 400, "Bad request");
    const url = new URL(origin + req.url);
    const read = req.method === "GET" || req.method === "HEAD";
    const file = read ? files.get(url.pathname) : undefined;
    if (file) {
      res.writeHead(200, { ...file.headers, "Content-Length": file.body.length });
      res.end(req.method === "HEAD" ? undefined : file.body);
      return;
    }
    const body = read ? undefined : await readBody(req);
    if (body === null) return plain(res, 413, "The request is too large.");
    const answer = await mf.dispatchFetch(url.href, {
      method: req.method,
      headers: headersFor(req) as never,
      body: body as never,
      redirect: "manual",
    });
    const headers: Record<string, string | string[]> = {};
    answer.headers.forEach((value: string, name: string) => {
      if (!["set-cookie", "content-encoding", "content-length", "transfer-encoding", "connection"].includes(name)) headers[name] = value;
    });
    const cookies = answer.headers.getSetCookie();
    if (cookies.length) headers["set-cookie"] = cookies;
    res.writeHead(answer.status, headers);
    if (!answer.body) return void res.end();
    await pipeline(Readable.fromWeb(answer.body as never), res);
  }

  // ---- the check every 5 minutes, at :00, :05, :10 as in the cloud ----

  let running: Promise<string> | null = null;
  const check = (): Promise<string> =>
    (running ??= (async () => {
      const worker = await mf.getWorker();
      const { outcome } = await worker.scheduled({ cron: "*/5 * * * *", scheduledTime: new Date() });
      return outcome;
    })().finally(() => (running = null)));
  let timer: NodeJS.Timeout;
  const planNext = () => {
    timer = setTimeout(
      () => {
        planNext();
        check().then(
          (outcome) => outcome !== "ok" && log(`${new Date().toISOString()} check: ${outcome}`),
          (e: Error) => log(`${new Date().toISOString()} check: ${e.message}`),
        );
      },
      CHECK_EVERY_MS - (Date.now() % CHECK_EVERY_MS),
    );
  };

  // A new Xiaomi login or password: the program restarts inside with it.
  const watched = [loginFile(s.dataDir), passwordFile(s.dataDir)];
  let reload = Promise.resolve();
  for (const f of watched) {
    watchFile(f, { interval: 2000 }, (now, before) => {
      if (now.mtimeMs === before.mtimeMs) return;
      reload = reload
        .then(() => running?.catch(() => {}))
        .then(async () => {
          const old = robot;
          login = forServer(readIfThere(loginFile(s.dataDir)));
          robot = connect();
          await mf.setOptions(runtimeOptions(s, login, robot));
          await old?.close();
        })
        .then(
          () => {
            log(`${path.basename(f)} changed: taken over.`);
            if (f === loginFile(s.dataDir)) sayWay();
          },
          (e: Error) => log(`${path.basename(f)} changed, but: ${e.message}`),
        );
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(s.port, s.host, resolve);
  });
  planNext();
  sayWay();
  const { port } = server.address() as { port: number };
  return {
    url: `http://localhost:${port}`,
    check,
    async stop() {
      clearTimeout(timer);
      for (const f of watched) unwatchFile(f);
      server.close();
      server.closeAllConnections();
      await reload;
      await running?.catch(() => {});
      await mf.dispose();
      await robot?.close();
    },
  };
}

/** The line that a started program prints: its address, and the time zone with the reason for it. */
export function startLine(s: Settings, url: string): string {
  const why = { given: "from TIMEZONE", saved: "the last one given in TIMEZONE", computer: "that of this computer" }[s.timezoneFrom];
  return `RoboVacuum Assistant: ${s.publicUrl?.origin ?? url}   (time zone ${s.timezone}, ${why})`;
}

async function main(): Promise<void> {
  if (process.argv.includes("--new-password")) {
    const dir = dataDirFrom(process.env);
    console.log(`\nPassword: ${newPassword(dir)}\n\nThe old one no longer works.`);
    return;
  }
  const s = settingsFrom(process.env);
  const app = await start(s);
  console.log(startLine(s, app.url));
  console.log("Keep this program running: without it there is no panel and no automatic dry clean.");
  if (!existsSync(loginFile(s.dataDir))) {
    console.log(`\nNo Xiaomi login yet. Open a second terminal window in the same folder and run:\n  ${commandText("login")}`);
  }
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      void app.stop().finally(() => process.exit(0));
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
