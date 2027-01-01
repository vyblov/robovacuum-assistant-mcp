// Loaded before scripts/xiaomi-login.ts by login.test.ts: answers for Xiaomi and starts no other program,
// so nothing leaves this computer and no picture opens on the screen. SCENARIO chooses the answers.
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { b64, rc4, signedNonce, unb64, utf8 } from "../src/xiaomi.ts";

const scenario = process.env.SCENARIO;
/** ROBOT_KEY: a pretend robot answers on this computer (udp-robot.ts). Without it the key is no key, so nobody is asked. */
const key = process.env.ROBOT_KEY;
/** ROBOT_IP: another address than the one the robot has; empty when Xiaomi knows none. */
const ip = process.env.ROBOT_IP ?? (key ? "127.0.0.1" : "192.0.2.9");
const robot = (did: string, name: string, model = "xiaomi.vacuum.d109gl") => ({ did, name, model, localip: ip, token: key ?? "SECRET-robot-key", isOnline: true });
const devices: Record<string, object[]> = {
  two: [robot("111", "Upstairs"), robot("222", "Downstairs")],
  untested: [robot("333", "Other", "xiaomi.vacuum.c107")],
  unsupported: [robot("444", "Foreign", "roborock.vacuum.a15")],
  none: [{ did: "555", name: "A group without a model" }],
};
const json = (value: unknown, init?: ResponseInit) => new Response(`&&&START&&&${JSON.stringify(value)}`, init);

globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url.startsWith("https://account.xiaomi.com/longPolling/loginUrl")) {
    if (scenario === "offline") throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    return json({ qr: "https://qr.test/x.png", loginUrl: "https://account.xiaomi.com/l?ticket=T", lp: "https://poll.test/x", timeout: scenario === "expired" ? 0.01 : 300 });
  }
  if (url === "https://qr.test/x.png") return new Response("picture");
  if (url === "https://poll.test/x") {
    if (scenario === "expired") return json({ code: 70016 });
    return json({ code: 0, userId: 42, passToken: "SECRET-pass", ssecurity: b64(new Uint8Array(16).fill(5)), location: "https://sts.test/?SECRET-ticket=1" });
  }
  if (url.startsWith("https://sts.test/")) {
    return scenario === "sts" ? new Response("no", { status: 502 }) : new Response("ok", { headers: { "Set-Cookie": "serviceToken=SECRET-service; Path=/" } });
  }
  if (/^https:\/\/([a-z0-9]+\.)?api\.io\.mi\.com\//.test(url)) {
    const form = new URLSearchParams(init!.body as string);
    const key = unb64(await signedNonce(form.get("ssecurity")!, form.get("_nonce")!));
    const answer = (value: unknown) => new Response(b64(rc4(key, utf8(JSON.stringify(value)))));
    if (!url.endsWith("/home/device_list")) {
      if (scenario === "unread") return new Response("no", { status: 500 });
      return answer({ code: 0, result: [{ siid: 2, piid: 2, code: 0, value: 9 }, { siid: 3, piid: 1, code: 0, value: 100 }] });
    }
    if ((scenario === "region" || scenario === "region-none") && url.startsWith("https://sg.")) return new Response("no", { status: 500 });
    const there = url.startsWith("https://de.") && scenario !== "region-none";
    return answer({ code: 0, result: { list: there ? (devices[scenario!] ?? [robot("111", "Upstairs")]) : [] } });
  }
  throw new Error(`unexpected request in a test: ${url}`);
};

const wait = globalThis.setTimeout;
/** Only the wait between two looks whether the code was scanned. */
globalThis.setTimeout = ((f: () => void, ms: number) => wait(f, ms === 3000 ? 5 : ms)) as typeof setTimeout;

childProcess.spawn = ((command: string, args: string[], options?: { windowsVerbatimArguments?: boolean }) => {
  console.log(`[started${options?.windowsVerbatimArguments ? " as written" : ""}: ${path(command)} ${args.map(path).join(" ")}]`);
  const given = (text: string) => {
    const login = JSON.parse(text) as { did: string };
    console.log(`[given: did ${login.did}, with ${Object.keys(login).join(" ")}]`);
  };
  const child = Object.assign(new EventEmitter(), { unref() {}, stdin: { end: given } });
  setImmediate(() => child.emit("close", scenario === "upload-fails" ? 1 : 0));
  return child;
}) as unknown as typeof childProcess.spawn;
syncBuiltinESMExports();

/** Only the file's name: the folders differ. Quotes around a path stay. */
function path(s: string): string {
  return s.replace(/^("?)(?:[A-Za-z]:)?[\\/].*[\\/]/, "$1");
}
