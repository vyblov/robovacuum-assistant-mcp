// How the program at home reaches the robot: straight, in the home network, or through Xiaomi's cloud.
// scripts/xiaomi-login.ts chooses at the login; this script shows the choice, tries the direct way and changes it
// without a new QR code. (On Cloudflare the program always uses the cloud.)
//
//   npm run connection                     # shows the way and tries the direct one; changes nothing
//   npm run connection -- --direct         # straight to the robot; only the map still comes through the cloud
//   npm run connection -- --direct-only    # the same, and forgets the Xiaomi login: no map
//   npm run connection -- --cloud          # everything through the cloud
//   npm run connection -- --ip 192.168.1.50   # the robot has a new address; the way stays
//
// Trying the direct way only reads: the robot does not move and makes no sound.
import { randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { accessProblem, Robot, type RobotAccess, SilentError } from "../local/robot.ts";
import { forModel, modelLabel, needProfile } from "../src/models.ts";
import type { Way } from "../src/session.ts";
import { OfflineError, readRooms, readState, statusText } from "../src/vacuum.ts";
import { commandText, type Home, type LoginFile, readLogin, readOptions, robotOf, secretsDir, writeLogin } from "./login-file.ts";

export const WAY_TEXT: Record<Way, string> = {
  direct: "directly to the robot in the home network; only the map comes through Xiaomi's cloud",
  direct_only: "directly to the robot in the home network, without Xiaomi's cloud and without a map",
  cloud: "through Xiaomi's cloud",
};
const FLAGS = { direct: "direct", "direct-only": "direct_only", cloud: "cloud" } as const satisfies Record<string, Way>;
export const WAY_FLAG: Record<Way, string> = { direct: "--direct", direct_only: "--direct-only", cloud: "--cloud" };

/** What both scripts understand: the way and the address of the robot. */
export const WAY_OPTIONS = { direct: { type: "boolean" }, "direct-only": { type: "boolean" }, cloud: { type: "boolean" }, ip: { type: "string" } } as const;

/** The way and the address named in the command, or null. Throws when they make no sense. */
export function wayFrom(values: { [K in keyof typeof FLAGS]?: boolean } & { ip?: string }): { way: Way | null; ip: string | null } {
  const given = (Object.keys(FLAGS) as (keyof typeof FLAGS)[]).filter((f) => values[f]);
  if (given.length > 1) throw new Error(`Choose one: ${given.map((f) => `--${f}`).join(" or ")}.`);
  if (values.ip !== undefined && !isIPv4(values.ip)) throw new Error("--ip needs the address of the robot, for example --ip 192.168.1.50");
  return { way: given[0] ? FLAGS[given[0]] : null, ip: values.ip ?? null };
}

export type Tried = { ok: true; ip: string; text: string } | { ok: false; why: string };

const whereAddress = (command: string) => `Mi Home shows it in the robot's settings, under the network information. Then run: ${command}`;
/** What to look at when nobody answers at the address. */
const hints = (command: string) =>
  [
    "Is this computer in the same home network as the robot: not in the guest Wi-Fi, and not only through a VPN?",
    `Does the robot have another address now? ${whereAddress(command)}`,
    "On a Mac, if this does not run in Apple's own Terminal: System Settings -> Privacy & Security -> Local Network has to allow the app it runs in.",
  ]
    .map((x) => `\n  - ${x}`)
    .join("");

/**
 * Reads directly from the robot what the program itself needs from it. Changes nothing on the robot.
 * `withAddress`: the command that tells a new address. `newKey`: the key came from Xiaomi just now.
 */
export async function tryDirect(access: RobotAccess, model: string, { withAddress, newKey = false }: { withAddress: string; newKey?: boolean }): Promise<Tried> {
  // Without the key an address does not help.
  const noKey = accessProblem({ ...access, ip: "0.0.0.0" });
  const problem = noKey ?? accessProblem(access);
  if (problem) return { ok: false, why: `It cannot be tried: ${problem}.${noKey ? "" : ` ${whereAddress(withAddress)}`}` };
  const robot = new Robot(access);
  const none = async () => Promise.reject(new Error("not in this test"));
  const client = forModel({ did: access.did, model, direct: true, getProps: (p) => robot.getProps(p), setProps: none, action: none, call: none, download: none });
  const silent = (e: Error) => (newKey && e instanceof SilentError ? "The robot is in the home network, but it did not answer. Try again in a few minutes." : e.message);
  try {
    for (let n = 1; ; n++) {
      try {
        const s = await readState(client);
        if (s.status === null || s.battery === null) return { ok: false, why: "The robot answered, but did not say what it is doing." };
        const rooms = await readRooms(client).then(
          (r) => `rooms: ${r.rooms.length}`,
          (e: Error) => {
            if (e instanceof OfflineError) throw e;
            if (e instanceof SilentError) throw new Error(`The robot answers, but its list of rooms did not come. ${silent(e)}`);
            // The cloud would not help here either.
            return `but it cannot clean by rooms: ${e.message.replace(/\.$/, "")}`;
          },
        );
        return { ok: true, ip: robot.ip, text: `${statusText(s.status)}, battery ${s.battery}%, ${rooms}` };
      } catch (e) {
        if (!(e instanceof OfflineError)) return { ok: false, why: silent(e as Error) };
        if (n === 2) return { ok: false, why: `Nobody answers at ${robot.ip}, and the robot was not found at another address of the same network.${hints(withAddress)}` };
        // The robot may have a new address: after a try without an answer it is being looked for.
        await robot.searched();
      }
    }
  } finally {
    await robot.close();
  }
}

async function main(): Promise<void> {
  const { way, ip } = wayFrom(readOptions(WAY_OPTIONS));
  const login = readLogin(secretsDir);
  if (!login) throw new Error(`There is no saved Xiaomi login yet. Run first:\n  ${commandText("login", way ? [WAY_FLAG[way]] : [])}`);
  const now: Way = login.home?.way ?? "cloud";
  console.log(`Robot: ${modelLabel(needProfile(login.model))}\nThe program at home talks ${WAY_TEXT[now]}.`);

  /** `home`: the address and the way to save. */
  const save = (home: Pick<Home, "ip" | "way">) => {
    const { session, ...rest } = login;
    const { fallback, ...before } = login.home ?? { ip: "", token: "" };
    const alone = home.way === "direct_only";
    writeLogin(secretsDir, {
      ...rest,
      // The database keeps the login encrypted with this key, and may hold old copies of it.
      ...(alone ? { vaultKey: randomBytes(32).toString("base64") } : { session }),
      home: { ...before, ...home, ...(fallback && !way ? { fallback } : {}) },
    } satisfies LoginFile);
    console.log(`\nSaved: the program at home ${home.way === now ? "still" : "now"} talks ${WAY_TEXT[home.way]}.\nIf it is running, it takes this over by itself in a few seconds.`);
  };
  if (way === "cloud") {
    if (!login.session) throw new Error(`The Xiaomi login is not saved here, so the cloud needs a new QR code:\n  ${commandText("login", ["--cloud"])}`);
    return save({ ip: ip ?? login.home?.ip ?? "", way });
  }
  const again = commandText("login", [WAY_FLAG[way ?? "direct"]]);
  if (!login.home?.token) {
    throw new Error(`The robot's key is not saved here: this login is older than the direct way, or was made only for Cloudflare, or Xiaomi gave no key. A new QR code may bring it:\n  ${again}`);
  }
  if (way === "direct" && !login.session) throw new Error(`The Xiaomi login is not saved here, so the map needs a new QR code:\n  ${again}`);

  const access = { ...robotOf(login), ...(ip ? { ip } : {}) };
  console.log(`\nTrying the direct way${access.ip ? `, ${access.ip}` : ""} ...`);
  const withAddress = (address: string) => commandText("connection", [...(way ? [WAY_FLAG[way]] : []), "--ip", address]);
  const tried = await tryDirect(access, login.model, { withAddress: withAddress("192.168.1.50") });
  if (!tried.ok) throw new Error(`The direct way does not work now. ${tried.why}\nNothing was changed.`);
  console.log(`It works: ${tried.text}.`);
  if (way || ip) return save({ ip: tried.ip, way: way ?? now });
  console.log(tried.ip === login.home.ip ? "Nothing was changed." : `The robot's address is ${tried.ip} now. To save it:\n  ${withAddress(tried.ip)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e: Error) => {
    console.error(`\nError:\n${e.message}`);
    process.exit(1);
  });
}
