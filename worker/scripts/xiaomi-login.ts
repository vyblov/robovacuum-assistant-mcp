// One-time Xiaomi login by QR code (no password, no 2FA), run on a computer in the home network.
//
//   npm run login                # login, find the vacuum, save: for the program at home
//   npm run login -- --upload    # ... for the program on Cloudflare: put it into the Worker secret
//   options: --region de   (skip probing the other server regions)
//            --did 123     (which robot, when the account has several supported ones)
//            --direct, --direct-only, --cloud   (at home: the way to the robot, see connection.ts)
//            --ip 192.168.1.50   (at home: the robot's address, when Xiaomi gives none or an old one)
//
// 1. Shows a QR code (a fresh one up to 4 times, ~5 min each); scan it with Mi Home ("+" -> Scan) or the
//    phone camera, and confirm.
// 2. Finds a supported Xiaomi vacuum on the account (src/models.ts) and reads its status as a check.
//    Any other model is refused: nothing is sent to it and nothing is saved.
// 3. For the program at home: tries to reach the robot directly in the home network, with the robot's own key that
//    Xiaomi keeps for the account. A model tried on a real robot is controlled that way when it answers.
// 4. Writes ../.secrets/xiaomi-session.json (git-ignored). With --upload `wrangler secret put XIAOMI_SESSION` gets
//    the login, without the robot's key; what a program at home has in the file about its way stays as it is.
//    .secrets is made private to the current user: mode 700 (files 600) on macOS/Linux; on Windows
//    `icacls` drops the inherited access (Users, Authenticated Users) and gives only this user full control.
//
// Talks only to Xiaomi (account.xiaomi.com, *.api.io.mi.com) and to the robot. Tokens are never printed.
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { modelLabel, profileOf, unsupportedText, untestedNote } from "../src/models.ts";
import {
  b64,
  fetchServiceToken,
  miotRequest,
  randomDeviceId,
  randomUserAgent,
  REGIONS,
  type Region,
  type Session,
  startQrLogin,
  waitQrLogin,
} from "../src/xiaomi.ts";
import type { Way } from "../src/session.ts";
import { accessProblem } from "../local/robot.ts";
import { tryDirect, WAY_FLAG, WAY_OPTIONS, WAY_TEXT, wayFrom } from "./connection.ts";
import { commandText, type Home, type LoginFile, loginFile, readLogin, readOptions, secretsDir, writeLogin } from "./login-file.ts";
import { privateDir } from "./private-files.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerDir = path.resolve(here, "..");
const local = process.env.ROBOVACUUM_DATA; // the data folder of the container, see local/server.ts
/** Written by an older version, which kept the robot's own key in a file of its own. */
const oldDeviceFile = path.join(secretsDir, "xiaomi-device.json");
const qrFile = path.join(secretsDir, "xiaomi-login-qr.png");

const options = readOptions({ upload: { type: "boolean" }, region: { type: "string" }, did: { type: "string" }, ...WAY_OPTIONS });
const { upload = false, did: didArg } = options;
const stop = (why: string): never => {
  console.error(why);
  process.exit(2);
};
const regionArg = options.region as Region | undefined;
if (regionArg !== undefined && !REGIONS.includes(regionArg)) stop(`Unknown region: "${regionArg}". Known: ${REGIONS.join(", ")}`);
if (didArg !== undefined && !/^[\w.-]+$/.test(didArg)) stop("--did needs the id of a device.");
const { way: wayArg, ip: ipArg } = ((): ReturnType<typeof wayFrom> => {
  try {
    return wayFrom(options);
  } catch (e) {
    return stop((e as Error).message);
  }
})();
if (upload && ((wayArg && wayArg !== "cloud") || ipArg)) stop("--upload is for the program on Cloudflare, which reaches the robot only through Xiaomi's cloud.");

/** The command that starts this script again the way it was started now. */
const commandWith = (...more: string[]) =>
  commandText("login", [
    ...(upload ? ["--upload"] : []),
    ...(wayArg ? [WAY_FLAG[wayArg]] : []),
    ...(ipArg ? ["--ip", ipArg] : []),
    ...(regionArg ? ["--region", regionArg] : []),
    ...more,
  ]);

type Device = { did: string; name: string; model: string; isOnline?: boolean; localip?: string; token?: string; region: Region };

/** Says what did not work; the reason itself comes from the network or from Xiaomi. */
async function step<T>(failed: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (e) {
    const { message, cause } = e as Error & { cause?: { code?: string } };
    throw new Error(`${failed}\n(${message}${cause?.code ? `, ${cause.code}` : ""})`, { cause: e });
  }
}

/**
 * Chooses how the program at home reaches the robot, and says it. A way chosen earlier for this robot stays, also
 * when the robot does not answer now; a new one is the direct way only after the robot has answered it. Throws when
 * only the direct way was wanted. `alone`: the program worked without the cloud, maybe with another robot.
 */
async function chooseHome(vacuum: Device, saved: Home | undefined, alone: boolean): Promise<Home> {
  const { verified } = profileOf(vacuum.model)!;
  const token = vacuum.token || saved?.token || "";
  // The given one may be mistyped, and Xiaomi may know none or an old one; the last try is the one that worked last.
  const ips = [...new Set([ipArg, vacuum.localip, saved?.ip].filter((ip) => !!ip))] as string[];
  // The marker is there only when the direct way was wanted.
  const chosen = wayArg ?? (saved?.fallback ? "direct" : saved?.way) ?? (alone ? "direct_only" : undefined);
  const want = chosen ?? (verified ? "direct" : "cloud");
  const other = (way: Way, ...more: string[]) => commandText("connection", [WAY_FLAG[way], ...more]);
  const say = (way: Way) => console.log(`The program at home will ${saved?.way === way ? "still " : ""}talk ${WAY_TEXT[way]}.`);
  if (want === "cloud") {
    say(want);
    console.log(
      chosen || verified
        ? `To change that: ${other("direct")}`
        : `The direct way, in the home network, was tried only on the X20 Max. To see whether this robot answers it (changes nothing): ${commandText("connection")}\nTo use it from then on: ${other("direct")}`,
    );
    return { ip: ips[0] ?? "", token, way: want };
  }

  const example = "192.168.1.50";
  const withAddress =
    saved?.way === want ? commandText("connection", ["--ip", example]) : want === "direct" ? other(want, "--ip", example) : commandText("login", [WAY_FLAG[want], "--ip", example]);
  let why = "";
  for (const ip of ips.length ? ips : [""]) {
    console.log(`\nTrying to reach the robot directly in the home network${ip ? `, ${ip}` : ""} ...`);
    const tried = await tryDirect({ did: vacuum.did, ip, token }, vacuum.model, { withAddress, newKey: true });
    if (tried.ok) {
      console.log(`It answers: ${tried.text}.`);
      say(want);
      if (want === "direct") console.log(`To change that: ${other("cloud")}\nWithout the cloud and without a map: ${other("direct_only")}`);
      return { ip: tried.ip, token, way: want };
    }
    why ||= tried.why;
  }
  console.log(`It does not work now. ${why}`);
  const ip = saved?.ip || ips[0] || "";
  if (ipArg && ip !== ipArg) console.log(`The address ${ipArg} was not saved.`);
  const usable = !accessProblem({ did: vacuum.did, ip: ip || "0.0.0.0", token });
  // From "without the cloud" to "with the map": the owner has the direct way already.
  if ((saved?.way === want || (want === "direct" && saved?.way === "direct_only")) && usable && ip) {
    say(want);
    if (want === "direct") console.log(`To change that: ${other("cloud")}`);
    return { ip, token, way: want };
  }
  if (want === "direct_only") {
    throw new Error(`${usable ? "The robot does not answer directly" : "Without the robot's key there is no direct way"}, and you asked for a program without Xiaomi's cloud. Nothing was saved.`);
  }
  say("cloud");
  console.log(
    usable
      ? `To try the direct way again, without a new QR code: ${other("direct", ...(ip ? [] : ["--ip", example]))}`
      : "Xiaomi gave no key of this robot, so only the cloud is possible.",
  );
  return { ip, token, way: "cloud", fallback: true };
}

function openFile(file: string) {
  if (local) return; // no screen in a container: the link to the picture is printed
  // On Windows Explorer opens it with the program for pictures. Not "cmd /c start": cmd takes an & in the name of a
  // folder for the end of the command and runs the rest. The quotes: without them Explorer stops at a comma.
  const child =
    process.platform === "win32"
      ? spawn(path.join(process.env.SystemRoot ?? "C:\\Windows", "explorer.exe"), [`"${file}"`], { detached: true, stdio: "ignore", windowsVerbatimArguments: true })
      : spawn(process.platform === "darwin" ? "open" : "xdg-open", [file], { detached: true, stdio: "ignore" });
  child.on("error", () => {}); // nothing to open it with: the path is printed
  child.unref();
}

async function listDevices(session: Session, region: Region): Promise<Device[]> {
  const s = { ...session, region };
  const json = await miotRequest(s, "/home/device_list", { getVirtualModel: true, getHuamiDevices: 1, get_split_device: false, support_smart_home: true });
  if (json.code !== 0) throw new Error(`Xiaomi: ${json.code} ${json.message ?? ""}`.trim());
  const list = ((json.result as { list?: unknown } | null | undefined)?.list ?? []) as Omit<Device, "region">[];
  return list.map((d) => ({ ...d, did: String(d.did), model: d.model ?? "", region }));
}

/** The robot to use: the one named by --did, or the only supported one. Throws with the reason otherwise. */
function pickVacuum(all: Device[]): Device {
  if (didArg) {
    const d = all.find((x) => x.did === didArg);
    if (!d) throw new Error(`There is no device with the did ${didArg} on this account.`);
    if (!profileOf(d.model)) throw new Error(unsupportedText(d.model));
    return d;
  }
  const supported = all.filter((d) => profileOf(d.model));
  if (supported.length > 1) {
    throw new Error(
      "The account has several supported robots. Run the script again for one of them and scan a new code:" +
        supported.map((d) => `\n  ${d.name} (${d.model}):\n    ${commandWith("--did", d.did)}`).join(""),
    );
  }
  if (supported[0]) return supported[0];
  const other = all.find((d) => d.model.includes(".vacuum."));
  throw new Error(
    other
      ? unsupportedText(other.model)
      : "There is no Xiaomi robot vacuum on this account. Is the robot in Mi Home, under the same account?",
  );
}

async function main() {
  privateDir(secretsDir);
  const before = readLogin(secretsDir);
  const deviceId = before?.session?.deviceId ?? randomDeviceId();
  const userAgent = before?.session?.userAgent ?? randomUserAgent();

  // A QR code lives about 5 minutes; show a fresh one a few times before giving up.
  const QR_ROUNDS = 4;
  let login = null;
  for (let round = 1; round <= QR_ROUNDS && !login; round++) {
    const qr = await step("Xiaomi gave no QR code. Check the internet connection and run the script again.", async () => {
      const q = await startQrLogin(deviceId, userAgent);
      writeFileSync(qrFile, Buffer.from(await (await fetch(q.qr)).arrayBuffer()));
      return q;
    });
    const minutes = Math.round(qr.timeout / 60);
    console.log(`\nQR code ${round} of ${QR_ROUNDS}, valid for ${minutes} min:\n  ${local ? `open in a browser: ${qr.qr}` : qrFile}`);
    console.log(
      'Scan it with Mi Home: tab "Xiaomi Home" -> "+" -> "Scan", or with the camera of the phone. Then confirm the sign-in on the phone.',
    );
    if (qr.loginUrl) console.log(`A link instead of the picture: ${qr.loginUrl}`);
    openFile(qrFile);

    process.stdout.write("Waiting for the scan");
    const deadline = Date.now() + qr.timeout * 1000;
    while (!login && Date.now() < deadline) {
      try {
        login = await waitQrLogin(qr.lp, Math.ceil((deadline - Date.now()) / 1000), userAgent);
      } catch (e) {
        const err = e as Error & { cause?: { code?: string } };
        // Xiaomi may drop the long-poll connection; keep waiting until the code expires.
        if (err.name !== "TimeoutError" && err.name !== "AbortError") process.stdout.write(`[${err.cause?.code ?? err.name}]`);
      }
      if (!login) {
        process.stdout.write(".");
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
    if (!login) console.log(" the code has expired.");
  }
  if (!login) throw new Error(`All ${QR_ROUNDS} QR codes have expired. Run the script again.`);
  console.log(" done.");

  const { location } = login;
  const serviceToken = await step("The code was scanned, but Xiaomi did not finish the sign-in. Run the script again.", () =>
    fetchServiceToken(location, userAgent),
  );
  const session: Session = {
    userId: login.userId,
    cUserId: login.cUserId,
    passToken: login.passToken,
    deviceId,
    userAgent,
    ssecurity: login.ssecurity,
    serviceToken,
    region: regionArg ?? "de",
  };

  let all: Device[] = [];
  const failed: Region[] = [];
  console.log("\nLooking for your devices on Xiaomi's servers:");
  for (const region of regionArg ? [regionArg] : REGIONS) {
    process.stdout.write(`  ${region}: `);
    try {
      const found = await listDevices(session, region);
      console.log(`${found.length}`);
      all = all.concat(found.filter((d) => !all.some((x) => x.did === d.did))); // two servers may list one device
      // Every server is asked, or a second robot would go unnoticed; --did names the one to stop at.
      if (didArg && found.some((d) => d.did === didArg)) break;
    } catch (e) {
      console.log(`error: ${(e as Error).message}`);
      failed.push(region);
    }
  }
  if (all.length) console.log("Devices (* = a robot this program supports):");
  for (const d of all) console.log(`  ${profileOf(d.model) ? "*" : " "} ${d.name} | ${d.model} | did ${d.did} | ${d.region}${d.isOnline === false ? " | offline" : ""}`);
  const silent = `These servers did not answer: ${failed.join(", ")}.`;
  if (failed.length && !all.some((d) => (didArg ? d.did === didArg : profileOf(d.model) !== null))) {
    throw new Error(`${silent} The robot is not on the others, so it may be there. Run the script again.`);
  }
  const vacuum = pickVacuum(all);
  if (failed.length && !didArg) {
    // Another supported robot may be there, so the choice would be a guess.
    throw new Error(
      `${silent} If you have a second robot, it may be there: run the script again. If "${vacuum.name}" is the right one, choose it and scan a new code:\n  ${commandWith("--did", vacuum.did)}`,
    );
  }
  const profile = profileOf(vacuum.model)!;
  console.log(`\nModel: ${modelLabel(profile)}`);
  if (!profile.verified) console.log(`Warning: ${untestedNote(profile)}`);
  session.region = vacuum.region;

  const params = [
    { did: vacuum.did, siid: 2, piid: 2 },
    { did: vacuum.did, siid: 3, piid: 1 },
  ];
  const check = await step("The robot was found, but its state could not be read. Nothing was saved. Run the script again.", () =>
    miotRequest(session, "/miotspec/prop/get", { params }),
  );
  const values = (check?.result ?? []) as { piid: number; siid: number; code: number; value?: unknown }[];
  const status = values.find((v) => v.siid === 2)?.value;
  const battery = values.find((v) => v.siid === 3)?.value;
  console.log(`Robot "${vacuum.name}": state ${String(status ?? "?")}, battery ${String(battery ?? "?")}%, server ${vacuum.region}.`);

  const same = before?.did === vacuum.did;
  const seed: LoginFile = { version: 1, issuedAt: Date.now(), vaultKey: b64(crypto.getRandomValues(new Uint8Array(32))), did: vacuum.did, model: vacuum.model, session };
  /** What the file gets; null: it stays as it is. */
  let file: LoginFile | null = seed;
  if (!upload) {
    const home = await chooseHome(vacuum, same ? before?.home : undefined, before?.home?.way === "direct_only");
    file = { ...seed, ...(home.way === "direct_only" ? { session: undefined } : {}), home };
  } else if (before?.home) {
    // This login is for Cloudflare. A program at home, which reads the same file, must not change its way because of it.
    const token = vacuum.token ?? "";
    const home = accessProblem({ did: vacuum.did, ip: "0.0.0.0", token }) ? before.home : { ...before.home, token }; // the robot may have a new key
    file = same && before.home.way !== "direct_only" ? { ...seed, home } : null;
    console.log(
      file
        ? `A program at home takes this login over too, and still talks ${WAY_TEXT[before.home.way]}.`
        : `The saved login of the program at home stays as it is, because it ${same ? "works without Xiaomi's cloud" : "is for another robot"}.`,
    );
  }
  if (file) {
    writeLogin(secretsDir, file);
    console.log(`\nSaved: ${loginFile(secretsDir)}`);
  }
  // Not deleted here: somebody may have found a use for it.
  if (existsSync(oldDeviceFile)) {
    console.log(`An older version of this script saved the robot's own key in ${oldDeviceFile}. This program does not use that file, you can delete it.`);
  }

  if (upload) {
    console.log("Sending the login to the Worker (secret XIAOMI_SESSION):");
    const child = spawn(process.platform === "win32" ? "npx.cmd" : "npx", ["wrangler", "secret", "put", "XIAOMI_SESSION"], {
      cwd: workerDir,
      stdio: ["pipe", "inherit", "inherit"],
      shell: process.platform === "win32",
    });
    child.stdin.end(JSON.stringify(seed));
    const code: number = await new Promise((r) => child.on("close", r));
    if (code !== 0) {
      throw new Error(`wrangler stopped with the code ${code}, so the Worker may not have the new login. Look at its message above, then run again:\n  ${commandWith(...(didArg ? ["--did", didArg] : []))}`);
    }
  } else if (local) {
    console.log("The program takes this login over by itself in a few seconds.");
  } else {
    console.log("The program on this computer (npm run local) takes this login over by itself.");
    console.log(
      `If your program runs on Cloudflare, it does not have this login yet. Run this in the same folder and scan a new code:\n  ${commandText("login", ["--upload", ...(regionArg ? ["--region", regionArg] : []), ...(didArg ? ["--did", didArg] : [])])}`,
    );
  }
}

main().catch((e) => {
  console.error(`\nError:\n${(e as Error).message}`);
  process.exit(1);
});
