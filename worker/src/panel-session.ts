// Who is signed in to the panel: a signed cookie, nothing is stored on the server.
//
// A session is signed with the secret of the way it was made: the owner's password, or the client secret of the
// GitHub or Google sign-in together with the allowed account. So a new password, a turned-off sign-in or an
// address taken off ALLOWED_GOOGLE_EMAILS ends its sessions at once, and the cookie names nobody.
//
// GitHub and Google send the browser back to the same addresses as for Claude (/callback, /callback/google),
// so there is nothing more to register there. The panel's own sign-ins are told apart by their `state`.
import {
  allowedGoogleEmails,
  githubConfig,
  githubSignInUrl,
  githubUser,
  googleConfig,
  googleSignInUrl,
  googleUser,
  randomText,
} from "./auth.ts";
import { burstRefused } from "./limits.ts";
import { APP_ID } from "./name.ts";
import { ownerPassword, same, signText } from "./password.ts";

type Env = Cloudflare.Env;

export type Way = "password" | "github" | "google";
/** One account that may open the panel now. */
export type Signer = { way: Way; key: string; who: string };

/** Everyone who may open the panel. */
function signers(env: Env): Signer[] {
  const out: Signer[] = [];
  const password = ownerPassword(env);
  if (password) out.push({ way: "password", key: password, who: "" });
  const github = githubConfig(env);
  if (github) out.push({ way: "github", key: github.clientSecret, who: `:github:${String(env.ALLOWED_GITHUB_ID).trim()}` });
  const google = googleConfig(env);
  if (google) for (const email of allowedGoogleEmails(env)) out.push({ way: "google", key: google.clientSecret, who: `:google:${email}` });
  return out;
}

/** Which ways to sign in are on. */
export function waysOn(env: Env): Record<Way, boolean> {
  const on = signers(env).map((s) => s.way);
  return { password: on.includes("password"), github: on.includes("github"), google: on.includes("google") };
}

// ---- cookies ----

const SESSION = "vacuum_panel";
const SIGN_IN = "vacuum_signin";
const SESSION_MS = 30 * 24 * 3600_000;
/** A session in use is made new once it is this old, so only one unused for 30 days ends. */
const RENEW_AFTER_MS = 24 * 3600_000;
/** Time to sign in at GitHub or Google. */
const SIGN_IN_MS = 10 * 60_000;

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
/** A password or a cookie must not travel unencrypted; on this computer there is no network in between. */
export const isSafeAddress = (url: URL) => url.protocol === "https:" || LOCAL_HOSTS.includes(url.hostname);

const isHttps = (request: Request) => new URL(request.url).protocol === "https:";
/** Browsers accept the __Host- prefix only over https; plain http is there for a run on one's own computer. */
const nameFor = (request: Request, name: string) => (isHttps(request) ? `__Host-${name}` : name);

function setCookie(request: Request, name: string, value: string, maxAgeS: number, sameSite: "Strict" | "Lax"): string {
  return `${nameFor(request, name)}=${value}; Path=/; HttpOnly; SameSite=${sameSite}; Max-Age=${maxAgeS}${isHttps(request) ? "; Secure" : ""}`;
}

function readCookie(request: Request, name: string): string {
  const start = `${nameFor(request, name)}=`;
  const found = (request.headers.get("Cookie") ?? "").split(";").map((c) => c.trim());
  return found.find((c) => c.startsWith(start))?.slice(start.length) ?? "";
}

// ---- the session ----

const signature = (s: Signer, expiresMs: number) => signText(s.key, `${APP_ID}:panel:${expiresMs}${s.who}`);

/** Set-Cookie for a new session. */
export async function newSession(request: Request, signer: Signer, now: number): Promise<string> {
  const expires = now + SESSION_MS;
  // Strict: another site can neither send a command with this cookie nor open the panel's data.
  return setCookie(request, SESSION, `${expires}.${await signature(signer, expires)}`, SESSION_MS / 1000, "Strict");
}

/** After the right password. */
export async function passwordSession(request: Request, env: Env, now: number): Promise<string> {
  const signer = signers(env).find((s) => s.way === "password");
  if (!signer) throw new Error("password sign-in is off");
  return newSession(request, signer, now);
}

export const endSession = (request: Request) => setCookie(request, SESSION, "", 0, "Strict");

/** Null without a valid session; `renew`: it is time to send a new cookie. */
export async function readSession(request: Request, env: Env, now: number): Promise<{ signer: Signer; renew: boolean } | null> {
  const m = /^(\d{13})\.([0-9a-f]{64})$/.exec(readCookie(request, SESSION));
  if (!m) return null;
  const expires = Number(m[1]);
  if (expires <= now || expires > now + SESSION_MS + 60_000) return null;
  for (const signer of signers(env)) {
    if (await same(m[2]!, await signature(signer, expires))) return { signer, renew: expires - now < SESSION_MS - RENEW_AFTER_MS };
  }
  return null;
}

// ---- signing in with GitHub or Google ----

/** The library's own `state` for Claude and ChatGPT never starts like this. */
const STATE_PREFIX = "panel.";
export const isPanelSignIn = (url: URL) => (url.searchParams.get("state") ?? "").startsWith(STATE_PREFIX);

const configOf = (env: Env, way: "github" | "google") => (way === "github" ? githubConfig(env) : googleConfig(env));
const signInSignature = (key: string, value: string) => signText(key, `${APP_ID}:panel-sign-in:${value}`);

/** Where to send the browser, and a cookie that ties the way back to this browser. Null when that way is off. */
export async function startSignIn(request: Request, env: Env, way: "github" | "google", now: number): Promise<{ url: string; cookie: string } | null> {
  const app = configOf(env, way);
  if (!app) return null;
  const [state, verifier, nonce] = [randomText(), randomText(), randomText()];
  const value = `${way}.${now + SIGN_IN_MS}.${state}.${verifier}.${nonce}`;
  // Lax: the cookie must come along when GitHub or Google sends the browser back.
  const cookie = setCookie(request, SIGN_IN, `${value}.${await signInSignature(app.clientSecret, value)}`, SIGN_IN_MS / 1000, "Lax");
  const sent = STATE_PREFIX + state;
  const url = way === "github" ? githubSignInUrl(request, app.clientId, sent).toString() : await googleSignInUrl(request, app.clientId, sent, { verifier, nonce });
  return { url, cookie };
}

/** What the panel says when there is no session after all (`#signin=` in its address). */
type Outcome = "too_many" | "expired" | "cancelled" | "not_allowed" | "failed";

/** GitHub or Google has sent the browser back: on to the panel, with a session or with the reason why not. */
export async function finishSignIn(request: Request, env: Env, way: "github" | "google", now: number): Promise<Response> {
  const headers = new Headers({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  // The browser forgets the cookie; the server keeps no list, so a kept copy works until it expires. It is still
  // useless without a fresh code from GitHub or Google, and burstRefused limits how often they are asked.
  headers.append("Set-Cookie", setCookie(request, SIGN_IN, "", 0, "Lax"));
  const result = await signerFor(request, env, way, now);
  if (typeof result !== "string") headers.append("Set-Cookie", await newSession(request, result, now));
  headers.set("Location", typeof result === "string" ? `/#signin=${result}` : "/");
  return new Response(null, { status: 302, headers });
}

async function signerFor(request: Request, env: Env, way: "github" | "google", now: number): Promise<Signer | Outcome> {
  const url = new URL(request.url);
  const { searchParams } = url;
  const app = configOf(env, way);
  if (!app || !isSafeAddress(url)) return "failed";
  if (await burstRefused(request, env, url.pathname)) return "too_many";
  const m = /^((github|google)\.(\d{13})\.([\w-]{43})\.([\w-]{43})\.([\w-]{43}))\.([0-9a-f]{64})$/.exec(readCookie(request, SIGN_IN));
  if (!m) return "expired";
  const [, value = "", startedWith, expires, state = "", verifier = "", nonce = "", sig = ""] = m;
  const valid =
    (await same(sig, await signInSignature(app.clientSecret, value))) &&
    startedWith === way &&
    Number(expires) > now &&
    (await same(searchParams.get("state") ?? "", STATE_PREFIX + state));
  if (!valid) return "expired";
  if (searchParams.get("error") === "access_denied") return "cancelled";
  try {
    const user = way === "github" ? await githubUser(request, env, app) : await googleUser(request, env, app, { verifier, nonce });
    if ("refused" in user) return user.status === 403 ? "not_allowed" : "failed";
    const who = "email" in user ? `:google:${user.email}` : `:github:${user.id}`;
    return signers(env).find((s) => s.way === way && s.who === who) ?? "not_allowed";
  } catch {
    return "failed";
  }
}
