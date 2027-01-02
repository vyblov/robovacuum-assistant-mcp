// Sign-in for the Claude and ChatGPT connectors: the owner's password, and optionally GitHub or Google.
//
//   Claude or ChatGPT -> GET /authorize -> consent page (who asks, where the token goes)
//     -> POST /authorize with OWNER_PASSWORD (password.ts)
//     -> POST /authorize, button "Sign in with GitHub" -> GitHub sign-in -> GET /callback
//          -> only the account with ALLOWED_GITHUB_ID passes
//     -> POST /authorize, button "Sign in with Google" -> Google sign-in -> GET /callback/google
//          -> only a verified address on ALLOWED_GOOGLE_EMAILS passes
//     -> back to the app with an authorization code (and `iss`, RFC 9207, added by the library).
//
// GitHub sign-in is off unless GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are set and ALLOWED_GITHUB_ID is not 0.
// Google sign-in is off (no button, the form value refused) unless GOOGLE_CLIENT_ID,
// GOOGLE_CLIENT_SECRET and ALLOWED_GOOGLE_EMAILS are all set. /mcp checks the grant's identity on
// every request (isAllowed), so taking an address off the list, or a new password, cuts it off at once.
//
// Only clients whose redirect goes back to Claude or ChatGPT can register or see the consent page
// (isAllowedRedirectUri). Client ID Metadata Documents stay off, so every client passes /register.
//
// The consent and upstream helpers of workers-oauth-provider bind each step to this browser
// with __Host- cookies, so a sign-in link cannot be replayed in someone else's browser.
import { DAILY_CAP_TEXT, dailyCapReached, tooMany, untilTomorrowS } from "./limits.ts";
import { APP_ID, APP_NAME } from "./name.ts";
import { passwordMatches, passwordOn, passwordTag } from "./password.ts";
import { utf8 } from "./xiaomi.ts";

/** A GitHub sign-in. Grants made before Google sign-in existed have no `provider` field. */
export type GithubProps = { provider?: "github"; githubId: number; login: string; name: string | null };
/** A Google sign-in: `sub` is Google's stable account id, `email` the address Google verified. */
export type GoogleProps = { provider: "google"; sub: string; email: string; name: string | null };
/** A sign-in with the owner's password; `tag` stops matching when the password changes. */
export type PasswordProps = { provider: "password"; tag: string };
/** What a grant carries to /mcp (encrypted in KV by workers-oauth-provider). */
export type Props = GithubProps | GoogleProps | PasswordProps;

type AccessEnv = {
  ALLOWED_GITHUB_ID: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  ALLOWED_GOOGLE_EMAILS?: string;
};

/** Access is by GitHub's numeric user id (ALLOWED_GITHUB_ID); the login is only shown. */
export function isAllowedGithubId(id: unknown, env: { ALLOWED_GITHUB_ID: string }): boolean {
  return typeof id === "number" && String(id) === String(env.ALLOWED_GITHUB_ID).trim();
}

type GithubEnv = { GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string };

/** The GitHub OAuth App, or null when GitHub sign-in is off. */
export function githubConfig(env: GithubEnv & Pick<AccessEnv, "ALLOWED_GITHUB_ID">): { clientId: string; clientSecret: string } | null {
  const clientId = String(env.GITHUB_CLIENT_ID ?? "").trim();
  const clientSecret = String(env.GITHUB_CLIENT_SECRET ?? "").trim();
  return clientId && clientSecret && Number(env.ALLOWED_GITHUB_ID) > 0 ? { clientId, clientSecret } : null;
}

/** ALLOWED_GOOGLE_EMAILS: comma-separated, case-insensitive; spaces and empty entries are ignored. */
export function allowedGoogleEmails(env: Pick<AccessEnv, "ALLOWED_GOOGLE_EMAILS">): string[] {
  return String(env.ALLOWED_GOOGLE_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/** Google's client id and secret, or null when Google sign-in is off (any of the three secrets missing). */
export function googleConfig(env: Omit<AccessEnv, "ALLOWED_GITHUB_ID">): { clientId: string; clientSecret: string } | null {
  const clientId = String(env.GOOGLE_CLIENT_ID ?? "").trim();
  const clientSecret = String(env.GOOGLE_CLIENT_SECRET ?? "").trim();
  return clientId && clientSecret && allowedGoogleEmails(env).length > 0 ? { clientId, clientSecret } : null;
}

/** An address on ALLOWED_GOOGLE_EMAILS while Google sign-in is on. */
export function isAllowedGoogleEmail(email: unknown, env: Omit<AccessEnv, "ALLOWED_GITHUB_ID">): boolean {
  return typeof email === "string" && googleConfig(env) !== null && allowedGoogleEmails(env).includes(email.trim().toLowerCase());
}

/**
 * The check for GitHub and Google, for the props stored with the token's grant. GitHub: the
 * numeric id, as before (old grants have no `provider`). Google: the address must still be on
 * ALLOWED_GOOGLE_EMAILS with Google sign-in on, so removing it cuts that person off at once.
 */
export function isAllowedProps(props: unknown, env: AccessEnv): boolean {
  if (typeof props !== "object" || props === null) return false;
  const p = props as Record<string, unknown>;
  if (p.provider === "google") return typeof p.sub === "string" && p.sub !== "" && isAllowedGoogleEmail(p.email, env);
  if (p.provider !== undefined && p.provider !== "github") return false;
  return isAllowedGithubId(p.githubId, env);
}

/** The check on every /mcp request: isAllowedProps, or a connection made with the password that is set now. */
export async function isAllowed(props: unknown, env: AccessEnv & GithubEnv & { OWNER_PASSWORD?: string }): Promise<boolean> {
  const p = props as Partial<PasswordProps> | null | undefined;
  if (p?.provider !== "password") {
    // GitHub: turning the sign-in off also ends the connections made with it, as for Google (isAllowedProps).
    return isAllowedProps(props, env) && (p?.provider === "google" || githubConfig(env) !== null);
  }
  const tag = await passwordTag(env);
  return tag !== null && p.tag === tag;
}

/**
 * Where Claude takes the sign-in code. Anthropic's page names exactly the first address, for claude.ai on the web,
 * Desktop, mobile and Cowork: https://claude.com/docs/connectors/building/authentication (read on 1 January 2027).
 * It does not name the second one: the same path on Anthropic's other site, allowed so that a move there would not
 * stop new connections. Claude Code uses an address on the person's own computer and is refused.
 */
const CLAUDE_CALLBACKS: unknown[] = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];

/**
 * ChatGPT's connector callbacks: the stable one (used when the server sends `iss` on every
 * authorization response, RFC 9207, as workers-oauth-provider does) and the per-connection
 * fallback /connector/oauth/{callback_id}. Any other page on chatgpt.com is refused.
 * Both are on https://developers.openai.com/apps-sdk/build/auth (read on 1 January 2027).
 */
const CHATGPT_PATH = /^\/connector_platform_oauth_redirect$|^\/connector\/oauth\/[A-Za-z0-9._~-]{1,200}$/;

/** True when a redirect URI goes back to Claude or ChatGPT over https. Used for every client. */
export function isAllowedRedirectUri(uri: unknown): boolean {
  // The whole text, not the parts of an address: a port, a user name, "?" or "#" makes it another one.
  if (CLAUDE_CALLBACKS.includes(uri)) return true;
  let url: URL;
  try {
    url = new URL(String(uri));
  } catch {
    return false;
  }
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  return (
    host === "chatgpt.com" && !url.port && !url.username && !url.password && !url.search && !url.hash && CHATGPT_PATH.test(url.pathname)
  );
}

/** What an app says about itself is under 1 KB; without a limit a stranger could fill the KV storage with it. */
const MAX_REGISTRATION_BYTES = 8192;

/**
 * Open client registration (/register) writes to KV for anyone; accept only clients that send the
 * user back to Claude or ChatGPT, the only places a sign-in can finish anyway. Runs as the
 * provider's clientRegistrationCallback, so the library has already refused a body over 1 MiB.
 */
export function registrationAllowed(metadata: { redirect_uris?: unknown }): boolean {
  if (utf8(JSON.stringify(metadata ?? null)).length > MAX_REGISTRATION_BYTES) return false;
  const uris = Array.isArray(metadata?.redirect_uris) ? metadata.redirect_uris : [];
  return uris.length > 0 && uris.length <= 5 && uris.every(isAllowedRedirectUri);
}

/** The consent form is a handle and a button (under 100 bytes); nothing bigger is read. */
export const MAX_CONSENT_FORM_BYTES = 4096;

/** Reads at most `max` bytes of the body; undefined when it is longer (the rest is never read). */
export async function readBodyLimited(request: Request, max: number): Promise<Uint8Array | undefined> {
  if (Number(request.headers.get("Content-Length") ?? 0) > max) return undefined;
  if (!request.body) return new Uint8Array();
  const reader = (request.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  // Not "no-referrer": with it a browser sends "Origin: null" with the password form (see passwordSignIn).
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
};

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Merges headers from the OAuth helpers, keeping every Set-Cookie. */
function mergeHeaders(...sources: (Headers | Record<string, string>)[]): Headers {
  const out = new Headers();
  for (const source of sources) {
    const h = source instanceof Headers ? source : new Headers(source);
    h.forEach((value, key) => {
      if (key.toLowerCase() !== "set-cookie") out.set(key, value);
    });
    for (const cookie of h.getSetCookie()) out.append("Set-Cookie", cookie);
  }
  return out;
}

function page(title: string, body: string, status = 200, extra?: Headers): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222}
.box{border:1px solid #ddd;border-radius:12px;padding:1rem 1.25rem}.muted{color:#666;font-size:.9em}
input{font:inherit;box-sizing:border-box;width:100%;padding:.6rem;border-radius:8px;border:1px solid #999}
button{font:inherit;padding:.6rem 1.2rem;border-radius:8px;border:1px solid #999;background:#fff;cursor:pointer}
button.primary{background:#1f6feb;border-color:#1f6feb;color:#fff}.warn{color:#b42318}</style></head>
<body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
  // Our headers go last: the OAuth helper's weaker Content-Security-Policy must not replace ours.
  const headers = mergeHeaders(extra ?? new Headers(), SECURITY_HEADERS);
  headers.set("Content-Type", "text/html; charset=utf-8");
  return new Response(html, { status, headers });
}

function redirect(location: string, ...headerSources: Headers[]): Response {
  const headers = mergeHeaders(...headerSources);
  headers.set("Location", location);
  headers.set("Cache-Control", "no-store");
  return new Response(null, { status: 302, headers });
}

function errorPage(status: number, message: string): Response {
  return page(APP_NAME, `<p class="warn">${escapeHtml(message)}</p>`, status);
}

/**
 * Asked just before a step that writes to KV for somebody who has not signed in yet. Null: go on. Otherwise the answer
 * to give instead: today's limit is reached, or the database could not count, and nothing is written uncounted.
 * On the way to GitHub or Google the open sign-in page is used up by then, so the person has to start again. Asking
 * earlier would count presses that are refused anyway.
 */
async function refusedToday(env: Cloudflare.Env): Promise<Response | null> {
  try {
    return (await dailyCapReached(env.DB)) ? tooMany(DAILY_CAP_TEXT, untilTomorrowS()) : null;
  } catch (e) {
    console.error("The sign-in was not counted, so it was refused:", e);
    return errorPage(503, `The database did not answer. ${START_AGAIN}`);
  }
}

/** GET shows the consent page; POST handles its buttons. */
export async function handleAuthorize(request: Request, env: Cloudflare.Env): Promise<Response> {
  return request.method === "POST" ? submitConsent(request, env) : showConsent(request, env);
}

async function showConsent(request: Request, env: Cloudflare.Env): Promise<Response> {
  let authRequest;
  try {
    authRequest = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch (e) {
    return errorPage(400, `Not a valid sign-in request: ${(e as Error).message}`);
  }
  const consent = await env.OAUTH_PROVIDER.describeConsent(authRequest);

  // The only redirect check for a client that never passed /register (an older or KV-written one).
  if (!isAllowedRedirectUri(consent.redirectUri)) {
    const host = consent.redirectHost;
    return errorPage(403, `Only Claude and ChatGPT can connect. This request leads to ${host}.`);
  }

  if (!passwordOn(env) && !githubConfig(env) && !googleConfig(env)) {
    return errorPage(503, "Sign-in is not set up yet. Run npm run password on the computer the program was installed from.");
  }
  const refused = await refusedToday(env);
  if (refused) return refused;
  const tx = await env.OAUTH_PROVIDER.beginConsent(authRequest);
  return consentPage(env, { handle: tx.handle, client: consent.clientName, host: consent.redirectHost }, 200, tx.headers);
}

/** Who asks and where the token goes: shown again after a wrong password. */
type Asking = { handle: string; client: string; host: string };

function consentPage(env: Cloudflare.Env, a: Asking, status: 200 | 403, headers?: Headers): Response {
  const password = passwordOn(env);
  const github = githubConfig(env) !== null;
  const google = googleConfig(env) !== null;
  // The allowed Google addresses are private: the page never shows them.
  const login = escapeHtml(env.ALLOWED_GITHUB_LOGIN);
  const ways = [
    password ? "enter the password" : null,
    github ? `sign in with GitHub (only the account ${login})` : null,
    google ? "sign in with Google (only the allowed addresses)" : null,
  ].filter((w) => w !== null);
  const client = `<b>${escapeHtml(a.client)}</b>`;
  const handle = `<input type="hidden" name="handle" value="${escapeHtml(a.handle)}">`;
  // The panel and Claude use the same password.
  const passwordForm = `<form method="post" action="/authorize">
${handle}<input type="hidden" name="action" value="approve-password">
<input type="hidden" name="client" value="${escapeHtml(a.client)}"><input type="hidden" name="host" value="${escapeHtml(a.host)}">
<p><label>Password<br><input type="password" name="password" autocomplete="current-password" required autofocus></label></p>
<p><button class="primary" type="submit">Allow</button></p>
</form>
`;
  const body = `<div class="box">
<p>${client} asks for access to the robot vacuum: to see its state, start and stop cleaning and send it to the dock.</p>
<p class="muted">The token will be sent to: <b>${escapeHtml(a.host)}</b></p>
<p>Allow this only if you have just started to connect Claude or ChatGPT yourself. If somebody sent you this link, close the page.</p>
<p class="muted">To allow it, ${ways.join(" or ")}.</p>
${status === 403 ? `<p class="warn">Wrong password. Try again.</p>\n` : ""}${password ? passwordForm : ""}<form method="post" action="/authorize">
${handle}
<p>${github ? '<button class="primary" type="submit" name="action" value="approve">Sign in with GitHub</button>\n' : ""}${google ? '<button class="primary" type="submit" name="action" value="approve-google">Sign in with Google</button>\n' : ""}<button type="submit" name="action" value="deny">Decline</button></p>
</form></div>`;
  return page(`Connect: ${APP_NAME}`, body, status, headers);
}

/** The password from the consent page. A wrong one leaves the consent open for another try. */
async function passwordSignIn(request: Request, env: Cloudflare.Env, handle: string, form: FormData): Promise<Response> {
  if (!passwordOn(env)) return errorPage(403, "Sign-in with the password is off.");
  // The page's own form only: another site must not be able to try passwords through this browser.
  if (request.headers.get("Origin") !== new URL(request.url).origin) return errorPage(403, SIGN_IN_EXPIRED);
  if (!(await passwordMatches(form.get("password"), env))) {
    // `client` and `host` come from our own page, as Origin shows.
    return consentPage(env, { handle, client: String(form.get("client") ?? ""), host: String(form.get("host") ?? "") }, 403);
  }
  const approved = await env.OAUTH_PROVIDER.approveConsent(request, handle);
  const props: PasswordProps = { provider: "password", tag: (await passwordTag(env))! };
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: approved.request,
    userId: "owner",
    metadata: { label: "password" },
    scope: approved.request.scope,
    props,
  });
  return redirect(redirectTo, approved.headers);
}

export function githubSignInUrl(request: Request, clientId: string, state: string): URL {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", new URL("/callback", request.url).toString());
  url.searchParams.set("scope", "read:user");
  url.searchParams.set("state", state);
  url.searchParams.set("allow_signup", "false");
  return url;
}

async function submitConsent(request: Request, env: Cloudflare.Env): Promise<Response> {
  const body = await readBodyLimited(request, MAX_CONSENT_FORM_BYTES);
  if (!body) return errorPage(413, `The request is too large. ${START_AGAIN}`);
  let form: FormData;
  try {
    form = await new Response(body, { headers: { "Content-Type": request.headers.get("Content-Type") ?? "" } }).formData();
  } catch {
    return errorPage(400, `The form is not valid. ${START_AGAIN}`);
  }
  const handle = String(form.get("handle") ?? "");
  const action = form.get("action");
  try {
    if (action === "approve-password") return await passwordSignIn(request, env, handle, form);
    if (action === "approve-google") return await startGoogleSignIn(request, env, handle);
    if (action !== "approve") {
      const denied = await env.OAUTH_PROVIDER.denyConsent(request, handle);
      return redirect(denied.redirectTo, denied.headers);
    }
    const app = githubConfig(env);
    if (!app) return errorPage(403, GITHUB_OFF);
    const approved = await env.OAUTH_PROVIDER.approveConsent(request, handle);
    const refused = await refusedToday(env);
    if (refused) return refused;
    const upstream = await env.OAUTH_PROVIDER.beginUpstream(approved.request);

    const github = githubSignInUrl(request, app.clientId, upstream.state);
    return redirect(github.toString(), approved.headers, upstream.headers);
  } catch (e) {
    return errorPage(400, `The connection request is not valid or has expired. ${START_AGAIN} (${(e as Error).message})`);
  }
}

const START_AGAIN = "Start connecting in Claude or ChatGPT again.";
const SIGN_IN_EXPIRED = `The sign-in is not valid or has expired. ${START_AGAIN}`;
const GITHUB_OFF = "Sign-in with GitHub is off.";
const GOOGLE_OFF = "Sign-in with Google is off.";

/** Every request to GitHub and Google gives up after this long. */
export const SIGN_IN_TIMEOUT_MS = 10_000;

/** Why a sign-in went no further: 403 = this account may not, or the person said no. */
export type Refused = { status: number; refused: string };

/** The allowed GitHub account behind the `code` that GitHub sent the browser back with. */
export async function githubUser(
  request: Request,
  env: Cloudflare.Env,
  app: { clientId: string; clientSecret: string },
): Promise<{ id: number; login: string; name: string | null } | Refused> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  if (!code) {
    return { status: 400, refused: `GitHub did not confirm the sign-in: ${url.searchParams.get("error") ?? "no code"}.` };
  }

  let user: { id?: number; login?: string; name?: string | null };
  try {
    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": APP_ID },
      body: JSON.stringify({
        client_id: app.clientId,
        client_secret: app.clientSecret,
        code,
        redirect_uri: new URL("/callback", request.url).toString(),
      }),
      signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS),
    });
    const token = (await tokenResponse.json()) as { access_token?: string; error?: string };
    if (!token.access_token) {
      return { status: 502, refused: `GitHub gave no token: ${token.error ?? tokenResponse.status}.` };
    }

    const userResponse = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": APP_ID,
      },
      signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS),
    });
    user = (await userResponse.json()) as typeof user;
  } catch {
    // No answer, or one that is not JSON.
    return { status: 502, refused: "GitHub did not answer. Try to sign in again." };
  }
  // The numeric id never changes; a login name can be released and registered by someone else.
  if (!user.login || !user.id || !isAllowedGithubId(user.id, env)) {
    return { status: 403, refused: `This GitHub account has no access to ${APP_NAME}.` };
  }
  return { id: user.id, login: user.login, name: user.name ?? null };
}

/** GitHub sends the browser back here after sign-in. */
export async function handleCallback(request: Request, env: Cloudflare.Env): Promise<Response> {
  let resumed;
  try {
    resumed = await env.OAUTH_PROVIDER.finishUpstream(request);
  } catch {
    return errorPage(400, SIGN_IN_EXPIRED);
  }
  // A GitHub sign-in saves no data; a Google one finishes only at /callback/google.
  if (resumed.data !== undefined) return errorPage(400, SIGN_IN_EXPIRED);
  const app = githubConfig(env);
  if (!app) return errorPage(403, GITHUB_OFF);

  const user = await githubUser(request, env, app);
  if ("refused" in user) return errorPage(user.status, user.refused);
  const props: GithubProps = { githubId: user.id, login: user.login, name: user.name };
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: resumed.request,
    userId: String(user.id),
    metadata: { label: user.login },
    scope: resumed.request.scope,
    props,
  });
  return redirect(redirectTo, resumed.headers);
}

// --- Google sign-in ---------------------------------------------------------------------------
//
// Authorization code flow with PKCE (S256) and a nonce. The ID token comes straight from Google's
// token endpoint over TLS, in exchange for the client secret, so its claims are read without a
// signature check, as Google's OpenID Connect guide allows; iss, aud, exp and nonce are checked.

const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

/** Saved (encrypted) with the upstream transaction and checked at /callback/google. */
type GoogleUpstream = { provider: "google"; verifier: string; nonce: string };

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Google's account id as a grant's user id: no ":" (the library forbids it), never a bare number like GitHub's. */
export function googleUserId(sub: string): string {
  return `google-${encodeURIComponent(sub)}`;
}

/** 32 random bytes as text. */
export const randomText = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

export async function googleSignInUrl(request: Request, clientId: string, state: string, data: { verifier: string; nonce: string }): Promise<string> {
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data.verifier)));

  const url = new URL(GOOGLE_AUTHORIZE);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", new URL("/callback/google", request.url).toString());
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email");
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", data.nonce);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  // Asks which account to use, so a shared browser or phone does not pick someone else's.
  url.searchParams.set("prompt", "select_account");
  return url.toString();
}

/** After the consent page: save the approved request and send the browser to Google. */
async function startGoogleSignIn(request: Request, env: Cloudflare.Env, handle: string): Promise<Response> {
  const google = googleConfig(env);
  // Checked before the consent is used up: the same page can still go on with GitHub.
  if (!google) return errorPage(403, GOOGLE_OFF);
  const approved = await env.OAUTH_PROVIDER.approveConsent(request, handle);
  const refused = await refusedToday(env);
  if (refused) return refused;
  const data: GoogleUpstream = { provider: "google", verifier: randomText(), nonce: randomText() };
  const upstream = await env.OAUTH_PROVIDER.beginUpstream(approved.request, { data });
  return redirect(await googleSignInUrl(request, google.clientId, upstream.state, data), approved.headers, upstream.headers);
}

/** The middle part of a JWT as an object, or undefined. */
function jwtClaims(jwt: string): Record<string, unknown> | undefined {
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const claims: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    return typeof claims === "object" && claims !== null && !Array.isArray(claims) ? (claims as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The identity in Google's ID token, or the reason it is refused. */
export function googleIdentity(
  idToken: string,
  expected: { clientId: string; nonce: string; nowMs: number },
): { sub: string; email: string; name: string | null } | { refused: string } {
  const c = jwtClaims(idToken);
  const valid =
    c !== undefined &&
    typeof c.iss === "string" &&
    GOOGLE_ISSUERS.includes(c.iss) &&
    c.aud === expected.clientId &&
    typeof c.exp === "number" &&
    c.exp * 1000 > expected.nowMs &&
    c.nonce === expected.nonce &&
    typeof c.sub === "string" &&
    c.sub !== "";
  if (!valid) return { refused: "Google's confirmation of the sign-in is not valid. Try to sign in again." };
  // Google's own sample shows email_verified as the string "true"; real tokens carry a boolean.
  if ((c.email_verified !== true && c.email_verified !== "true") || typeof c.email !== "string" || !c.email.trim()) {
    return { refused: "Google has not verified the email address of this account, so it cannot sign in." };
  }
  return { sub: c.sub as string, email: c.email.trim().toLowerCase(), name: typeof c.name === "string" ? c.name : null };
}

/** The allowed Google account behind the `code` that Google sent the browser back with. */
export async function googleUser(
  request: Request,
  env: Cloudflare.Env,
  google: { clientId: string; clientSecret: string },
  data: { verifier: string; nonce: string },
): Promise<{ sub: string; email: string; name: string | null } | Refused> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  if (!code) {
    return url.searchParams.get("error") === "access_denied"
      ? { status: 403, refused: "The sign-in with Google was cancelled. To connect, start again." }
      : { status: 400, refused: "Google did not confirm the sign-in. Start connecting again." };
  }

  let status: number;
  let token: { id_token?: unknown; error?: unknown } = {};
  try {
    const res = await fetch(GOOGLE_TOKEN, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: google.clientId,
        client_secret: google.clientSecret,
        redirect_uri: new URL("/callback/google", request.url).toString(),
        code_verifier: data.verifier,
      }),
      signal: AbortSignal.timeout(SIGN_IN_TIMEOUT_MS),
    });
    status = res.status;
    token = ((await res.json().catch(() => ({}))) ?? {}) as typeof token;
  } catch {
    return { status: 502, refused: "Google did not answer. Try to sign in again." };
  }
  if (typeof token.id_token !== "string") {
    // Only Google's short error code is shown (e.g. invalid_grant), never a token or a secret.
    const reason = typeof token.error === "string" && /^[a-z_]{1,64}$/.test(token.error) ? token.error : `HTTP ${status}`;
    return { status: 502, refused: `Google gave no confirmation of the sign-in (${reason}). Try to sign in again.` };
  }

  const identity = googleIdentity(token.id_token, { clientId: google.clientId, nonce: data.nonce, nowMs: Date.now() });
  if ("refused" in identity) return { status: 403, refused: identity.refused };
  if (!isAllowedGoogleEmail(identity.email, env)) return { status: 403, refused: `This Google account has no access to ${APP_NAME}.` };
  return identity;
}

/** Google sends the browser back here after sign-in. */
export async function handleGoogleCallback(request: Request, env: Cloudflare.Env): Promise<Response> {
  let resumed;
  try {
    resumed = await env.OAUTH_PROVIDER.finishUpstream<Partial<GoogleUpstream> | undefined>(request);
  } catch {
    return errorPage(400, SIGN_IN_EXPIRED);
  }
  const data = resumed.data;
  // Only a sign-in started with the Google button finishes here (a GitHub one has no data).
  if (data?.provider !== "google" || typeof data.verifier !== "string" || typeof data.nonce !== "string") {
    return errorPage(400, SIGN_IN_EXPIRED);
  }
  const google = googleConfig(env);
  if (!google) return errorPage(403, GOOGLE_OFF);

  const identity = await googleUser(request, env, google, { verifier: data.verifier, nonce: data.nonce });
  if ("refused" in identity) return errorPage(identity.status, identity.refused);

  const props: GoogleProps = { provider: "google", sub: identity.sub, email: identity.email, name: identity.name };
  const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
    request: resumed.request,
    userId: googleUserId(identity.sub),
    // Grant metadata is stored in plain text: no address here (props are encrypted).
    metadata: { label: "google" },
    scope: resumed.request.scope,
    props,
  });
  return redirect(redirectTo, resumed.headers);
}
