// Xiaomi (Mi Home) cloud client: request signing, RC4 encryption, session renewal and QR login.
//
// Self-contained on purpose (no relative imports): the local login script runs this same file
// with Node.js, and the Worker bundles it.
//
// Protocol, as implemented by the maintained open-source clients (token extractor,
// hass-xiaomi-miot, XiaomiGateway3, ha-xiaomi-vacuum):
//   nonce        = base64(8 random bytes || uint32_be(floor(ms / 60000)))
//   signedNonce  = base64(SHA256(b64dec(ssecurity) || b64dec(nonce)))   -> its 32 bytes are the RC4 key
//   rc4_hash__   = base64(SHA1("POST&<path>&data=<json>&<signedNonce>"))
//   data, rc4_hash__ are each RC4-encrypted (fresh state, first 1024 keystream bytes dropped), base64
//   signature    = base64(SHA1("POST&<path>&data=<enc>&rc4_hash__=<enc>&<signedNonce>"))
//   response     = base64 RC4 ciphertext with the same key (plain JSON on some errors)
// <path> is the URL path without the leading "/app".

export type Region = "de" | "ru" | "sg" | "us" | "i2" | "cn" | "tw" | "in";
export const REGIONS: Region[] = ["de", "ru", "sg", "us", "i2", "cn", "tw", "in"];

/** Everything needed to call the cloud and to renew the call credentials. */
export type Session = {
  userId: string;
  cUserId?: string;
  /** Long-lived; trades for a new serviceToken + ssecurity without a QR scan. */
  passToken: string;
  /** Random id fixed at login and reused forever. */
  deviceId: string;
  /** User-Agent fixed at login. */
  userAgent: string;
  /** ssecurity and serviceToken are always replaced together. */
  ssecurity: string;
  serviceToken: string;
  region: Region;
};

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** The cloud rejected the call credentials (expired serviceToken and the like). */
export class AuthError extends Error {
  readonly status: number;
  // No TypeScript parameter properties in this file: Node's type stripping cannot run them.
  constructor(status: number, detail: string) {
    super(`Xiaomi cloud auth error (HTTP ${status}): ${detail.slice(0, 200)}`);
    this.name = "AuthError";
    this.status = status;
  }
}

/** The passToken no longer works: a new QR login is needed. */
export class ReloginRequired extends Error {
  constructor(detail: string) {
    super(`Xiaomi login expired, a new QR login is needed (${detail})`);
    this.name = "ReloginRequired";
  }
}

/** HTTP or protocol failure that is not about credentials. */
export class CloudError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CloudError";
  }
}

export const SDK_VERSION = "accountsdk-18.8.15";

/** Longest wait for one API call, answer body included. */
export const API_TIMEOUT_MS = 15_000;
/** Longest wait for serviceLogin, and separately for all STS redirects together. */
export const ACCOUNT_TIMEOUT_MS = 20_000;

/** A failed fetch (or body read) as a temporary CloudError; a timeout says so. */
export function fetchFailure(what: string, e: unknown, timeoutMs: number): CloudError {
  const name = (e as Error | undefined)?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    return new CloudError(`${what} did not answer in ${Math.round(timeoutMs / 1000)} s`);
  }
  return new CloudError(`${what} is unreachable: ${(e as Error | undefined)?.message ?? String(e)}`);
}

// ---- bytes ----

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function utf8(s: string): Uint8Array {
  return encoder.encode(s);
}

export function b64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function sha(alg: "SHA-1" | "SHA-256", data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest(alg, data));
}

/** RC4 with the first `drop` keystream bytes discarded (RC4-drop[1024] as used by Mi Home). */
export function rc4(key: Uint8Array, data: Uint8Array, drop = 1024): Uint8Array {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 255;
    const t = s[i]!;
    s[i] = s[j]!;
    s[j] = t;
  }
  const out = new Uint8Array(data.length);
  let i = 0;
  let j = 0;
  for (let n = 0; n < drop + data.length; n++) {
    i = (i + 1) & 255;
    j = (j + s[i]!) & 255;
    const t = s[i]!;
    s[i] = s[j]!;
    s[j] = t;
    if (n >= drop) out[n - drop] = data[n - drop]! ^ s[(s[i]! + s[j]!) & 255]!;
  }
  return out;
}

// ---- signing ----

/** 8 random bytes followed by the current minute, big-endian. */
export function makeNonce(nowMs: number, random8?: Uint8Array): string {
  const raw = new Uint8Array(12);
  raw.set(random8 ?? crypto.getRandomValues(new Uint8Array(8)), 0);
  new DataView(raw.buffer).setUint32(8, Math.floor(nowMs / 60_000), false);
  return b64(raw);
}

export async function signedNonce(ssecurity: string, nonce: string): Promise<string> {
  return b64(await sha("SHA-256", concat(unb64(ssecurity), unb64(nonce))));
}

export type SignedForm = {
  form: { data: string; rc4_hash__: string; signature: string; _nonce: string; ssecurity: string };
  /** RC4 key for the response. */
  key: Uint8Array;
};

/** Builds the encrypted, signed form for one API call. `path` excludes "/app". */
export async function signRequest(path: string, data: string, ssecurity: string, nonce: string): Promise<SignedForm> {
  const sn = await signedNonce(ssecurity, nonce);
  const key = unb64(sn);
  const rc4Hash = b64(await sha("SHA-1", utf8(`POST&${path}&data=${data}&${sn}`)));
  const dataEnc = b64(rc4(key, utf8(data)));
  const hashEnc = b64(rc4(key, utf8(rc4Hash)));
  const signature = b64(await sha("SHA-1", utf8(`POST&${path}&data=${dataEnc}&rc4_hash__=${hashEnc}&${sn}`)));
  return { form: { data: dataEnc, rc4_hash__: hashEnc, signature, _nonce: nonce, ssecurity }, key };
}

/** Decrypts a response body; error bodies may come back as plain JSON. */
export async function decodeResponse(text: string, key: Uint8Array): Promise<unknown> {
  const body = text.trim();
  try {
    let plain = rc4(key, unb64(body));
    if (plain[0] === 0x1f && plain[1] === 0x8b) {
      const stream = new Blob([plain]).stream().pipeThrough(new DecompressionStream("gzip"));
      plain = new Uint8Array(await new Response(stream).arrayBuffer());
    }
    return JSON.parse(decoder.decode(plain));
  } catch {
    try {
      return JSON.parse(stripStart(body));
    } catch {
      throw new CloudError(`Xiaomi cloud sent an unreadable answer: ${body.slice(0, 120)}`);
    }
  }
}

export function apiBase(region: Region): string {
  return `https://${region === "cn" ? "" : `${region}.`}api.io.mi.com/app`;
}

function apiCookie(s: Session): string {
  return [
    `userId=${s.userId}`,
    `yetAnotherServiceToken=${s.serviceToken}`,
    `serviceToken=${s.serviceToken}`,
    "locale=en_GB",
    "timezone=GMT+02:00",
    "is_daylight=0",
    "dst_offset=0",
    "channel=MI_APP_STORE",
  ].join("; ");
}

const AUTH_MESSAGE = /auth err|invalid signature|SERVICETOKEN_EXPIRED/i;

export type CallOptions = { fetch?: FetchFn; now?: () => number; random8?: () => Uint8Array; timeoutMs?: number };

/** What an answer of the cloud can have. What is in `result` depends on the call: whoever reads it says what it expects. */
export type CloudAnswer = { code?: number; message?: string; result?: unknown };

/** One signed API call. Throws AuthError when the credentials are rejected. */
export async function miotRequest(session: Session, path: string, body: unknown, opts: CallOptions = {}): Promise<CloudAnswer> {
  const doFetch = opts.fetch ?? fetch;
  const nonce = makeNonce((opts.now ?? Date.now)(), opts.random8?.());
  const { form, key } = await signRequest(path, JSON.stringify(body), session.ssecurity, nonce);
  const timeoutMs = opts.timeoutMs ?? API_TIMEOUT_MS;
  let res: Response;
  let text: string;
  try {
    res = await doFetch(apiBase(session.region) + path, {
      method: "POST",
      headers: {
        "User-Agent": session.userAgent,
        "Accept-Encoding": "identity",
        "Content-Type": "application/x-www-form-urlencoded",
        "x-xiaomi-protocal-flag-cli": "PROTOCAL-HTTP2",
        "MIOT-ENCRYPT-ALGORITHM": "ENCRYPT-RC4",
        Cookie: apiCookie(session),
      },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (e) {
    throw fetchFailure("Xiaomi cloud", e, timeoutMs);
  }
  if (res.status === 401 || res.status === 403 || res.status === 426) throw new AuthError(res.status, text);
  if (!res.ok) throw new CloudError(`Xiaomi cloud answered HTTP ${res.status}: ${text.slice(0, 120)}`);
  const json = (await decodeResponse(text, key)) as CloudAnswer;
  if (json.code === 2 || json.code === 3 || AUTH_MESSAGE.test(String(json.message ?? ""))) {
    throw new AuthError(res.status, JSON.stringify(json));
  }
  return json;
}

// ---- account (login and renewal) ----

export function stripStart(text: string): string {
  return text.replace(/^&&&START&&&/, "");
}

/** Value of cookie `name` from the response's Set-Cookie headers. */
export function cookieFrom(headers: Headers, name: string): string | null {
  const h = headers as Headers & { getAll?: (k: string) => string[] };
  const lines = typeof h.getSetCookie === "function" ? h.getSetCookie() : (h.getAll?.("Set-Cookie") ?? []);
  for (const line of lines) {
    const m = new RegExp(`(?:^|[;,]\\s*)${name}=([^;]*)`).exec(line);
    if (m && m[1] && m[1] !== "EXPIRED" && m[1] !== "deleted") return m[1];
  }
  return null;
}

/**
 * Follows the STS location (manual redirects, at most 5 hops) and returns the serviceToken cookie.
 * A missing cookie is treated as temporary (CloudError): the passToken was already accepted.
 */
export async function fetchServiceToken(
  location: string,
  userAgent: string,
  doFetch: FetchFn = fetch,
  timeoutMs = ACCOUNT_TIMEOUT_MS,
): Promise<string> {
  let url: string | null = location;
  let lastStatus = 0;
  const signal = AbortSignal.timeout(timeoutMs); // one deadline for all hops
  for (let hop = 0; hop < 5 && url; hop++) {
    let res: Response;
    try {
      res = await doFetch(url, { redirect: "manual", headers: { "User-Agent": userAgent }, signal });
    } catch (e) {
      throw fetchFailure("Xiaomi STS", e, timeoutMs);
    }
    lastStatus = res.status;
    const token = cookieFrom(res.headers, "serviceToken");
    if (token) return token;
    const next = res.headers.get("location");
    url = next ? new URL(next, url).toString() : null;
  }
  throw new CloudError(`no serviceToken from Xiaomi STS (HTTP ${lastStatus})`);
}

/** The passToken was accepted (and maybe rotated), but a later step failed: keep the new passToken. */
export class RenewIncomplete extends CloudError {
  readonly passToken: string;
  constructor(message: string, passToken: string) {
    super(message);
    this.name = "RenewIncomplete";
    this.passToken = passToken;
  }
}

/**
 * Trades the passToken for a new ssecurity + serviceToken (no password, no QR).
 * Throws ReloginRequired only when Xiaomi explicitly refuses the passToken; anything
 * temporary (5xx, rate limits, other codes, STS trouble) is a CloudError.
 */
export async function renewSession(session: Session, doFetch: FetchFn = fetch, timeoutMs = ACCOUNT_TIMEOUT_MS): Promise<Session> {
  let res: Response;
  let text: string;
  try {
    res = await doFetch("https://account.xiaomi.com/pass/serviceLogin?sid=xiaomiio&_json=true", {
      redirect: "manual",
      headers: {
        "User-Agent": session.userAgent,
        Cookie: `userId=${session.userId}; passToken=${session.passToken}; deviceId=${session.deviceId}; sdkVersion=${SDK_VERSION}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (e) {
    throw fetchFailure("Xiaomi account server", e, timeoutMs);
  }
  let j: Record<string, unknown> & { code?: number; ssecurity?: string; location?: string; passToken?: string; cUserId?: string };
  try {
    j = JSON.parse(stripStart(text)) as typeof j;
  } catch {
    throw new CloudError(`Xiaomi account server answered HTTP ${res.status}: ${text.slice(0, 120)}`);
  }
  const ok = j.code === 0 && typeof j.ssecurity === "string" && typeof j.location === "string" && j.location !== "";
  if (!ok) {
    // An explicit "log in again": code 70016, or a captcha/security-check link. The answers
    // usually carry "captchaUrl": null, so only a non-empty link counts; a 429 is a rate limit.
    const link = (v: unknown) => typeof v === "string" && v !== "";
    const refused =
      res.status < 500 && res.status !== 429 && (j.code === 70016 || link(j.captchaUrl) || link(j.notificationUrl));
    if (refused) throw new ReloginRequired(`serviceLogin code ${j.code}`);
    throw new CloudError(`Xiaomi account server answered HTTP ${res.status}, code ${j.code}`);
  }
  const passToken = j.passToken || cookieFrom(res.headers, "passToken") || session.passToken;
  let serviceToken: string;
  try {
    serviceToken = await fetchServiceToken(j.location!, session.userAgent, doFetch, timeoutMs);
  } catch (e) {
    throw new RenewIncomplete((e as Error).message, passToken);
  }
  return { ...session, ssecurity: j.ssecurity!, serviceToken, passToken, cUserId: j.cUserId ?? session.cUserId };
}

/** A Mi Home-like User-Agent: 18 random a-z, a dash, 13 random A-E. */
export function randomUserAgent(): string {
  const pick = (chars: string, n: number) =>
    Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => chars[b % chars.length]).join("");
  return `${pick("abcdefghijklmnopqrstuvwxyz", 18)}-${pick("ABCDE", 13)} APP/com.xiaomi.mihome APPV/10.5.201`;
}

export function randomDeviceId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => "abcdefghijklmnopqrstuvwxyz"[b % 26]).join("");
}

export type QrStart = { qr: string; loginUrl: string; lp: string; timeout: number };

/** Starts a QR login: the user scans `qr` in Mi Home, then waitQrLogin() returns the session. */
export async function startQrLogin(deviceId: string, userAgent: string, doFetch: FetchFn = fetch): Promise<QrStart> {
  const params = new URLSearchParams({
    _qrsize: "480",
    qs: "%3Fsid%3Dxiaomiio%26_json%3Dtrue",
    callback: "https://sts.api.io.mi.com/sts",
    _hasLogo: "false",
    sid: "xiaomiio",
    serviceParam: "",
    _locale: "en_GB",
    _dc: String(Date.now()),
  });
  const res = await doFetch(`https://account.xiaomi.com/longPolling/loginUrl?${params}`, {
    headers: { "User-Agent": userAgent, Cookie: `deviceId=${deviceId}; sdkVersion=${SDK_VERSION}` },
  });
  const text = await res.text();
  const j = JSON.parse(stripStart(text)) as Partial<QrStart>;
  if (!res.ok || !j.qr || !j.lp) throw new CloudError(`No QR code from Xiaomi (HTTP ${res.status}): ${text.slice(0, 200)}`);
  return { qr: j.qr, loginUrl: j.loginUrl ?? "", lp: j.lp, timeout: Number(j.timeout) || 300 };
}

export type QrResult = { userId: string; cUserId?: string; passToken: string; ssecurity: string; location: string };

/**
 * One long-poll that the server holds until the user scans and confirms. Xiaomi treats
 * reconnecting in a tight loop as abuse, so the caller waits between attempts.
 */
export async function waitQrLogin(lp: string, timeoutSec: number, userAgent: string, doFetch: FetchFn = fetch): Promise<QrResult | null> {
  const res = await doFetch(lp, {
    headers: { "User-Agent": userAgent },
    signal: AbortSignal.timeout(Math.max(timeoutSec + 15, 30) * 1000),
  });
  if (res.status !== 200) return null;
  const j = JSON.parse(stripStart(await res.text())) as Record<string, unknown>;
  if (typeof j.ssecurity !== "string" || typeof j.location !== "string" || !j.passToken) return null;
  return {
    userId: String(j.userId),
    cUserId: j.cUserId ? String(j.cUserId) : undefined,
    passToken: String(j.passToken),
    ssecurity: j.ssecurity,
    location: j.location,
  };
}
