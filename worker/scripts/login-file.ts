// The file with the Xiaomi login, .secrets/xiaomi-session.json: who writes it and who reads it.
//
// scripts/xiaomi-login.ts makes it, scripts/connection.ts changes the part `home`, local/server.ts reads it.
// On Cloudflare the same data, without `home`, is the secret XIAOMI_SESSION.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { accessProblem, type RobotAccess } from "../local/robot.ts";
import type { HomeRobot, Way } from "../src/session.ts";
import type { Session } from "../src/xiaomi.ts";
import { writePrivate } from "./private-files.ts";

/** How the program at home reaches the robot, and what the direct way needs. */
export type Home = {
  way: Way;
  ip: string;
  token: string;
  /** The cloud only because the robot did not answer at the first login: the next login tries the direct way again. */
  fallback?: boolean;
  /** Only in tests. */
  port?: number;
};
/** Without `session` nothing goes through the cloud (way "direct_only"). A file without `home` means the cloud. */
export type LoginFile = { version: 1; issuedAt: number; vaultKey: string; did: string; model: string; session?: Session; home?: Home };

/** Set in the container; there everything is in the folder /data. */
const container = process.env.ROBOVACUUM_DATA;
export const secretsDir = container ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".secrets");
export const loginFile = (dir: string) => path.join(dir, "xiaomi-session.json");

/**
 * The options of the command. Anything else ends the program: a mistyped --direct-only must not become an
 * ordinary login.
 */
export function readOptions<const T extends NonNullable<ParseArgsConfig["options"]>>(options: T) {
  const refuse = (why: string): never => {
    const names = Object.entries(options).map(([name, o]) => `--${name}${o.type === "string" ? " <value>" : ""}`);
    console.error(`${why}\nOptions: ${names.join(", ")}`);
    process.exit(2);
  };
  // `npm run login --upload`, without the two dashes in between: npm keeps the option for itself.
  const kept = Object.keys(options).find((name) => process.env[`npm_config_${name.replaceAll("-", "_")}`] !== undefined);
  if (kept) refuse(`Write -- before the options: npm run ${process.env.npm_lifecycle_event ?? "login"} -- --${kept}`);
  try {
    return parseArgs({ options, strict: true, allowPositionals: false }).values;
  } catch (e) {
    return refuse(`${(e as Error).message.split(/\.?(\s|$)(?=To specify|Did you|This command|$)/)[0]!}.`);
  }
}

/** The command as a person has to type it here. On Windows `npm` alone may be refused by PowerShell. */
export function commandText(script: string, args: string[] = []): string {
  const npm = container ? "docker exec -it robovacuum-assistant npm" : process.platform === "win32" ? "npm.cmd" : "npm";
  return [npm, "run", script, ...(args.length ? ["--", ...args] : [])].join(" ");
}

export function readLogin(dir: string): LoginFile | null {
  if (!existsSync(loginFile(dir))) return null;
  try {
    const j = JSON.parse(readFileSync(loginFile(dir), "utf8")) as LoginFile | null;
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
}

export const writeLogin = (dir: string, login: LoginFile) => writePrivate(loginFile(dir), JSON.stringify(login));

export const robotOf = (login: LoginFile): RobotAccess => ({ did: login.did, ip: login.home?.ip ?? "", token: login.home?.token ?? "", ...(login.home?.port ? { port: login.home.port } : {}) });

export type ForServer = {
  /** For the Worker, which must not get the robot's key. */
  vars: { XIAOMI_SESSION: string; HOME_ROBOT?: string };
  /** Null: everything goes through Xiaomi's cloud. */
  robot: RobotAccess | null;
  /** Why nothing works until the next login. */
  problem?: string;
};

/** Splits the text of the file. */
export function forServer(text: string): ForServer {
  if (!text.trim()) return { vars: { XIAOMI_SESSION: "" }, robot: null }; // none yet
  // The text itself does not go on: the robot's key may be in it. Nor is the cloud used instead of the direct way.
  const damaged = (why: string): ForServer => ({ vars: { XIAOMI_SESSION: "damaged" }, robot: null, problem: `The saved login is damaged: ${why}. Run: ${commandText("login")}` });
  let login: LoginFile | null = null;
  try {
    login = JSON.parse(text) as LoginFile | null;
  } catch {}
  if (!login || typeof login !== "object") return damaged("the file is cut off or was changed");
  const { home, ...seed } = login;
  if (!home || home.way === "cloud") return { vars: { XIAOMI_SESSION: JSON.stringify(seed) }, robot: null };
  const robot = robotOf(login);
  const problem = accessProblem(robot);
  if (problem) return damaged(problem);
  const about: HomeRobot = { did: login.did, model: login.model, issuedAt: login.issuedAt };
  return { vars: { XIAOMI_SESSION: home.way === "direct" && seed.session ? JSON.stringify(seed) : "", HOME_ROBOT: JSON.stringify(about) }, robot };
}
