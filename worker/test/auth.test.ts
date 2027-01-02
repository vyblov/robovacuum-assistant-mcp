import { getOAuthApi } from "@cloudflare/workers-oauth-provider";
import { createExecutionContext, env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import security from "../../SECURITY.md?raw";
import { googleUserId, isAllowedRedirectUri } from "../src/auth.ts";
import worker from "../src/index.ts";
import { dailyCapReached } from "../src/limits.ts";
import { mcpApiHandler } from "../src/mcp.ts";
import { BASE, earlyInTheMinute, hookedDb, resetDb } from "./helpers.ts";

/** A request body of `total` bytes that is only made as fast as the Worker reads it. */
function countingBody(total: number, chunk = 64 * 1024) {
  let made = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (made >= total) return c.close();
      const n = Math.min(chunk, total - made);
      made += n;
      c.enqueue(new Uint8Array(n).fill(0x61));
    },
  });
  return { stream, read: () => made };
}

const OWNER_ID = 1234567; // ALLOWED_GITHUB_ID in vitest.config.ts
const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const CLAUDE_STATE = "claude-state-1";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";

/** A browser with its own address and cookie jar; it does not follow redirects. */
class Browser {
  jar = new Map<string, string>();
  constructor(public ip: string) {}

  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("CF-Connecting-IP", this.ip);
    if (this.jar.size > 0) headers.set("Cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await SELF.fetch(url, { ...init, headers, redirect: "manual" });
    for (const cookie of res.headers.getSetCookie()) {
      const [pair = "", ...attrs] = cookie.split(";");
      const name = pair.slice(0, pair.indexOf("=")).trim();
      const value = pair.slice(pair.indexOf("=") + 1).trim();
      if (!value || attrs.some((a) => /^\s*max-age=0\s*$/i.test(a))) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }

  postForm(fields: Record<string, string>): Promise<Response> {
    return this.fetch(`${BASE}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });
  }
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

type Client = { clientId: string; clientSecret?: string; redirect: string; verifier: string; authorizeUrl: string };

function register(b: Browser, body: Record<string, unknown>): Promise<Response> {
  return b.fetch(`${BASE}/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

/** Registers a client (by default the way Claude does) and builds its authorization request (PKCE S256). */
async function oauthClient(
  b: Browser,
  registration: Record<string, unknown> = { redirect_uris: [CLAUDE_REDIRECT], client_name: "Claude", token_endpoint_auth_method: "none" },
): Promise<Client> {
  const reg = await register(b, registration);
  const info = (await reg.json()) as { client_id: string; client_secret?: string };
  expect(reg.status, JSON.stringify(info)).toBe(201);
  const redirect = (registration.redirect_uris as string[])[0]!;
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const url = new URL(`${BASE}/authorize`);
  for (const [k, v] of Object.entries({
    response_type: "code",
    client_id: info.client_id,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: CLAUDE_STATE,
    scope: "vacuum",
    resource: `${BASE}/mcp`,
  })) {
    url.searchParams.set(k, v);
  }
  return { clientId: info.client_id, clientSecret: info.client_secret, redirect, verifier, authorizeUrl: url.toString() };
}

const claudeClient = (b: Browser) => oauthClient(b);

/** What ChatGPT sends to /register (reported by a third party; OpenAI does not document the body). */
const chatgptClient = (b: Browser) => oauthClient(b, { redirect_uris: [CHATGPT_REDIRECT], client_name: "ChatGPT" });

/** Opens the consent page and returns the form's handle. */
async function openConsent(b: Browser, authorizeUrl: string, host = "claude.ai"): Promise<string> {
  const res = await b.fetch(authorizeUrl);
  const html = await res.text();
  expect(res.status, html).toBe(200);
  expect(html).toContain("Sign in with GitHub</button>");
  expect(html).toContain(`<b>${host}</b>`);
  expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-"))).toBe(true);
  expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  return /name="handle" value="([^"]+)"/.exec(html)![1]!;
}

type Tokens = { access_token: string; refresh_token: string };

/** A request to /token as the client makes it (a confidential client sends its secret too). */
async function tokenRequest(client: Client, fields: Record<string, string>): Promise<Tokens> {
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded" };
  const body = new URLSearchParams({ ...fields, resource: `${BASE}/mcp` });
  if (client.clientSecret) headers.Authorization = `Basic ${btoa(`${client.clientId}:${client.clientSecret}`)}`;
  else body.set("client_id", client.clientId);
  const res = await SELF.fetch(`${BASE}/token`, { method: "POST", headers, body: body.toString() });
  const tokens = (await res.json()) as Tokens;
  expect(res.status, JSON.stringify(tokens)).toBe(200);
  return tokens;
}

/** The client swaps its code for tokens. */
function exchangeCode(client: Client, code: string): Promise<Tokens> {
  return tokenRequest(client, { grant_type: "authorization_code", code, redirect_uri: client.redirect, code_verifier: client.verifier });
}

/** tools/list at /mcp with an access token. */
function listTools(accessToken: string): Promise<Response> {
  return SELF.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

/** Approves the consent page and returns GitHub's `state` from the redirect. */
async function approve(b: Browser, handle: string): Promise<string> {
  const res = await b.postForm({ handle, action: "approve" });
  expect(res.status, await res.clone().text()).toBe(302);
  const github = new URL(res.headers.get("Location")!);
  expect(`${github.origin}${github.pathname}`).toBe("https://github.com/login/oauth/authorize");
  expect(github.searchParams.get("client_id")).toBe("test-client-id");
  expect(github.searchParams.get("redirect_uri")).toBe(`${BASE}/callback`);
  expect(github.searchParams.get("scope")).toBe("read:user");
  expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-"))).toBe(true);
  return github.searchParams.get("state")!;
}

type GitHubCall = { url: string; body: string; authorization: string | null };

/** Stands in for GitHub; any other outgoing request fails the test (no real network). */
function stubGitHub(user: { id: number; login: string; name?: string | null }): GitHubCall[] {
  const calls: GitHubCall[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init as RequestInit);
    calls.push({ url: req.url, body: req.method === "POST" ? await req.text() : "", authorization: req.headers.get("Authorization") });
    if (req.url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "gho_test", token_type: "bearer", scope: "read:user" });
    if (req.url === "https://api.github.com/user") return Response.json(user);
    throw new Error(`unexpected network call in a test: ${req.url}`);
  });
  return calls;
}

/** The provider's helpers with the Worker's options, for writing clients and reading tokens directly. */
function oauthApi() {
  return getOAuthApi<Cloudflare.Env>(
    {
      apiRoute: "/mcp",
      apiHandler: mcpApiHandler,
      defaultHandler: { fetch: () => new Response(null, { status: 404 }) },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      scopesSupported: ["vacuum"],
      resourceMetadata: { resource: `${BASE}/mcp` },
    },
    env,
  );
}

/** Grants in KV for a user id (KV is not cleared between tests). */
async function grants(userId: number | string): Promise<number> {
  return (await env.OAUTH_KV.list({ prefix: `grant:${userId}:` })).keys.length;
}

const GOOGLE_CLIENT = "test-google-client.apps.googleusercontent.com"; // vitest.config.ts
const FRIEND_SUB = "109876543210987654321";

/** Changes env for one test (SELF's Worker sees the same object); restoreEnv() puts it back. */
const envBackup = new Map<string, unknown>();
function setEnv(changes: Record<string, string | undefined>) {
  const e = env as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(changes)) {
    if (!envBackup.has(k)) envBackup.set(k, e[k]);
    e[k] = v;
  }
}
function restoreEnv() {
  const e = env as unknown as Record<string, unknown>;
  for (const [k, v] of envBackup) e[k] = v;
  envBackup.clear();
}

/** Presses "Sign in with Google" and returns the request the browser is sent to Google with. */
async function approveGoogle(b: Browser, handle: string): Promise<URL> {
  const res = await b.postForm({ handle, action: "approve-google" });
  expect(res.status, await res.clone().text()).toBe(302);
  const google = new URL(res.headers.get("Location")!);
  expect(`${google.origin}${google.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
  expect(Object.fromEntries(google.searchParams)).toMatchObject({
    client_id: GOOGLE_CLIENT,
    redirect_uri: `${BASE}/callback/google`,
    response_type: "code",
    scope: "openid email",
    prompt: "select_account",
    code_challenge_method: "S256",
  });
  for (const k of ["state", "nonce", "code_challenge"]) expect(google.searchParams.get(k), k).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(google.searchParams.has("access_type")).toBe(false);
  expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-"))).toBe(true);
  return google;
}

/** Opens the consent page in `b` for `client` and presses the Google button. */
async function startGoogle(b: Browser, client: Client): Promise<URL> {
  return approveGoogle(b, await openConsent(b, client.authorizeUrl, new URL(client.redirect).hostname));
}

/** An ID token as Google's token endpoint returns it (its signature is not checked, so any bytes do). */
function idToken(claims: Record<string, unknown>): string {
  const part = (o: unknown) => base64url(new TextEncoder().encode(JSON.stringify(o)));
  return `${part({ alg: "RS256", kid: "test-kid", typ: "JWT" })}.${part(claims)}.${base64url(crypto.getRandomValues(new Uint8Array(64)))}`;
}

/** The claims of a good sign-in for the request sent to Google; `over` changes some (undefined removes one). */
function claimsFor(google: URL, over: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: "https://accounts.google.com",
    azp: GOOGLE_CLIENT,
    aud: GOOGLE_CLIENT,
    sub: FRIEND_SUB,
    email: "Friend@Example.com",
    email_verified: true,
    at_hash: "a1b2c3",
    nonce: google.searchParams.get("nonce"),
    iat: now,
    exp: now + 3600,
    ...over,
  };
}

/** Google's token endpoint answer for these claims (made per call: a body cannot cross requests). */
function googleTokens(claims: Record<string, unknown> | string): () => Response {
  return () =>
    Response.json({
    access_token: "ya29.test-access",
    expires_in: 3599,
    token_type: "Bearer",
    scope: "openid https://www.googleapis.com/auth/userinfo.email",
      id_token: typeof claims === "string" ? claims : idToken(claims),
    });
}

type GoogleCall = { body: URLSearchParams; signal: AbortSignal | null | undefined };

/** Stands in for Google's token endpoint; any other outgoing request fails the test (no real network). */
function stubGoogle(answer: () => Response | Promise<Response>): GoogleCall[] {
  const calls: GoogleCall[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input as RequestInfo, init as RequestInit);
    if (req.url !== "https://oauth2.googleapis.com/token" || req.method !== "POST") throw new Error(`unexpected network call in a test: ${req.url}`);
    calls.push({ body: new URLSearchParams(await req.text()), signal: (init as RequestInit | undefined)?.signal });
    return answer();
  });
  return calls;
}

/** Google sends the browser back with a code (or `query`, e.g. an error) and the sign-in's state. */
function googleCallback(b: Browser, google: URL, query = "code=g-code&scope=email%20openid&authuser=0&prompt=consent"): Promise<Response> {
  return b.fetch(`${BASE}/callback/google?state=${encodeURIComponent(google.searchParams.get("state")!)}&${query}`);
}

/** All grants made through Google sign-in. */
async function googleGrants(): Promise<number> {
  return (await env.OAUTH_KV.list({ prefix: "grant:google-" })).keys.length;
}

describe("sign-in pages", () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not read a large request body before its size is checked", async () => {
    const MiB = 1024 * 1024;
    for (const [path, type] of [
      ["/register", "application/json"],
      ["/authorize", "application/x-www-form-urlencoded"],
    ] as const) {
      const body = countingBody(8 * MiB);
      const req = new Request(`${BASE}${path}`, {
        method: "POST",
        headers: { "Content-Type": type, "CF-Connecting-IP": "192.0.2.10" },
        body: body.stream,
      }) as unknown as Parameters<typeof worker.fetch>[0];
      const res = await worker.fetch(req, env, createExecutionContext());
      await res.body?.cancel();
      expect(res.status, path).toBe(413);
      expect(body.read(), path).toBeLessThan(2 * MiB);
    }
    // A declared size over the limit is refused without reading the form at all.
    const declared = await SELF.fetch(`${BASE}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": "192.0.2.11" },
      body: `handle=${"a".repeat(100_000)}&action=deny`,
    });
    expect(declared.status).toBe(413);
    await declared.body?.cancel();
  });

  it("signs the owner in through GitHub, and the token reaches the tools", async () => {
    const b = new Browser("192.0.2.20");
    const grantsBefore = await grants(OWNER_ID);
    const client = await claudeClient(b);
    const state = await approve(b, await openConsent(b, client.authorizeUrl));
    const calls = stubGitHub({ id: OWNER_ID, login: "octo-owner", name: "Owner" });

    const cb = await b.fetch(`${BASE}/callback?code=gh-code&state=${encodeURIComponent(state)}`);
    expect(cb.status, await cb.clone().text()).toBe(302);
    const back = new URL(cb.headers.get("Location")!);
    expect(`${back.origin}${back.pathname}`).toBe(CLAUDE_REDIRECT);
    expect(back.searchParams.get("state")).toBe(CLAUDE_STATE);
    const code = back.searchParams.get("code")!;
    expect(code).toBeTruthy();

    expect(calls.map((c) => c.url)).toEqual(["https://github.com/login/oauth/access_token", "https://api.github.com/user"]);
    expect(JSON.parse(calls[0]!.body)).toMatchObject({
      client_id: "test-client-id",
      client_secret: "test-client-secret",
      code: "gh-code",
      redirect_uri: `${BASE}/callback`,
    });
    expect(calls[1]!.authorization).toBe("Bearer gho_test");
    expect(await grants(OWNER_ID)).toBe(grantsBefore + 1);

    // Claude swaps the code for a token; the grant's props (numeric githubId) pass the check at /mcp.
    vi.restoreAllMocks();
    const { access_token } = await exchangeCode(client, code);
    // The owner's grant keeps the shape it had before Google sign-in existed (no provider field).
    expect((await oauthApi().unwrapToken(access_token))?.grant.props).toEqual({ githubId: OWNER_ID, login: "octo-owner", name: "Owner" });
    const mcp = await listTools(access_token);
    expect(mcp.status).toBe(200);
    expect(await mcp.text()).toContain("start_cleaning");
  });

  it("refuses any other GitHub account at sign-in, even one with the owner's login name", async () => {
    const b = new Browser("192.0.2.30");
    const { authorizeUrl } = await claudeClient(b);
    const state = await approve(b, await openConsent(b, authorizeUrl));
    stubGitHub({ id: 1234, login: "octo-owner" });

    const cb = await b.fetch(`${BASE}/callback?code=gh-code&state=${encodeURIComponent(state)}`);
    expect(cb.status).toBe(403);
    expect(cb.headers.get("Location")).toBeNull();
    expect(await cb.text()).toContain("This GitHub account has no access");
    expect(await grants(1234)).toBe(0);
  });

  it("sends the user back to Claude with access_denied when the consent is declined", async () => {
    const b = new Browser("192.0.2.40");
    const { authorizeUrl } = await claudeClient(b);
    const handle = await openConsent(b, authorizeUrl);
    const calls = stubGitHub({ id: OWNER_ID, login: "octo-owner" });

    const res = await b.postForm({ handle, action: "deny" });
    expect(res.status).toBe(302);
    const back = new URL(res.headers.get("Location")!);
    expect(`${back.origin}${back.pathname}`).toBe(CLAUDE_REDIRECT);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe(CLAUDE_STATE);
    expect(calls).toEqual([]);
    // The consent is used up: approving it afterwards does not work.
    expect((await b.postForm({ handle, action: "approve" })).status).toBe(400);
  });

  it("says everything in English, with foreign text escaped and the same headers on every page", async () => {
    const markup = '<img src=x onerror="alert(1)">';
    const seen: string[] = [];
    const page = async (res: Response, status: number, text: string) => {
      const html = await res.text();
      expect(res.status, html).toBe(status);
      expect(html).toContain(text);
      expect(html).toContain(`<html lang="en">`);
      expect(html).not.toMatch(/\p{Script=Cyrillic}/u);
      expect(html).not.toContain("<img");
      expect(html).not.toContain("<script");
      expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy")).toBe("same-origin");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      seen.push(html);
      return html;
    };

    const b = new Browser("192.0.2.45");
    const client = await oauthClient(b, { redirect_uris: [CLAUDE_REDIRECT], client_name: markup, token_endpoint_auth_method: "none" });
    const consent = await page(await b.fetch(client.authorizeUrl), 200, "asks for access to the robot vacuum");
    for (const text of ["<label>Password<br>", ">Allow</button>", ">Decline</button>", ">Sign in with GitHub</button>", "only the account octo-owner", "The token will be sent to: <b>claude.ai</b>", "If somebody sent you this link, close the page."]) {
      expect(consent).toContain(text);
    }
    expect(consent.split("&#60;img src=x onerror=&#34;alert(1)&#34;&#62;")).toHaveLength(3); // the sentence and the form
    const handle = /name="handle" value="([^"]+)"/.exec(consent)![1]!;

    const send = (fields: Record<string, string>) =>
      b.fetch(`${BASE}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: BASE },
        body: new URLSearchParams({ handle, ...fields }).toString(),
      });
    await page(await send({ action: "approve-password", password: "wrong-wrong-wrong-wrong", client: markup, host: markup }), 403, "Wrong password. Try again.");
    await page(await send({ handle: "gone", action: "approve" }), 400, "The connection request is not valid or has expired. Start connecting in Claude or ChatGPT again.");
    await page(await b.fetch(`${BASE}/authorize?client_id=${encodeURIComponent(markup)}`), 400, "Not a valid sign-in request");
    await page(await b.fetch(`${BASE}/callback?code=x&state=y`), 400, "The sign-in is not valid or has expired.");

    // What GitHub sends back with the browser is foreign text too.
    const state = await approve(b, handle);
    const back = await b.fetch(`${BASE}/callback?error=${encodeURIComponent(markup)}&state=${encodeURIComponent(state)}`);
    const refused = await page(back, 400, "GitHub did not confirm the sign-in: &#60;img");
    // One page for all: a heading, then the text.
    expect(refused).toMatch(/<h1>RoboVacuum Assistant<\/h1><p class="warn">[^<]+<\/p><\/body>/);
    expect(seen).toHaveLength(6);
  });

  it("refuses a consent or a GitHub callback from a browser without the sign-in cookie", async () => {
    const owner = new Browser("192.0.2.50");
    const stranger = new Browser("192.0.2.51");
    const grantsBefore = await grants(OWNER_ID);
    const { authorizeUrl } = await claudeClient(owner);
    const handle = await openConsent(owner, authorizeUrl);

    const stolenConsent = await stranger.postForm({ handle, action: "approve" });
    expect(stolenConsent.status).toBe(400);
    expect(stolenConsent.headers.get("Location")).toBeNull();

    const state = await approve(owner, handle);
    const calls = stubGitHub({ id: OWNER_ID, login: "octo-owner" });
    const stolenCallback = await stranger.fetch(`${BASE}/callback?code=gh-code&state=${encodeURIComponent(state)}`);
    expect(stolenCallback.status).toBe(400);
    expect(await stolenCallback.text()).toContain("The sign-in is not valid or has expired.");
    expect(calls).toEqual([]);
    expect(await grants(OWNER_ID)).toBe(grantsBefore);
  });

  it("does not show the consent page for a client that would send the token anywhere but Claude or ChatGPT", async () => {
    // /register refuses such clients; these are written straight to KV, as an older version could have.
    const api = oauthApi();
    let n = 0;
    for (const redirect of [
      "https://evil.example/cb",
      "https://claude.ai.evil.example/api/mcp/auth_callback",
      "https://claude.ai/some/other/page",
      "https://claude.com/api/mcp/auth_callback?next=x",
      "https://chatgpt.com/",
      "https://chatgpt.com/some/other/page",
      "https://chatgpt.com.evil.example/connector_platform_oauth_redirect",
    ]) {
      const client = await api.createClient({ redirectUris: [redirect], clientName: "Claude", tokenEndpointAuthMethod: "none" });
      const url = new URL(`${BASE}/authorize`);
      for (const [k, v] of Object.entries({
        response_type: "code",
        client_id: client.clientId,
        redirect_uri: redirect,
        code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
        code_challenge_method: "S256",
        state: "x",
      })) {
        url.searchParams.set(k, v);
      }
      const res = await new Browser(`192.0.2.${60 + n++}`).fetch(url.toString());
      expect(res.status, redirect).toBe(403);
      expect(await res.text()).toContain("Only Claude and ChatGPT can connect.");
      expect(res.headers.getSetCookie()).toEqual([]);
    }
  });

  it("registers ChatGPT's connector the ways it may ask, and nothing that only looks like it", async () => {
    let n = 0;
    const fresh = () => new Browser(`198.18.1.${++n}`);
    // No auth method: the library makes a confidential client and returns a secret.
    const confidential = await register(fresh(), { redirect_uris: [CHATGPT_REDIRECT], client_name: "ChatGPT" });
    expect(confidential.status).toBe(201);
    expect(await confidential.json()).toMatchObject({ client_secret: expect.any(String), redirect_uris: [CHATGPT_REDIRECT] });
    // A public client.
    const pub = await register(fresh(), { redirect_uris: [CHATGPT_REDIRECT], client_name: "ChatGPT", token_endpoint_auth_method: "none" });
    expect(pub.status).toBe(201);
    expect(((await pub.json()) as { client_secret?: string }).client_secret).toBeUndefined();
    // The grant types of ChatGPT's metadata document: the JWT bearer one is dropped, not refused.
    const jwt = await register(fresh(), {
      redirect_uris: [CHATGPT_REDIRECT],
      client_name: "ChatGPT",
      grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
      response_types: ["code"],
    });
    expect(jwt.status).toBe(201);
    expect(((await jwt.json()) as { grant_types: string[] }).grant_types).toEqual(["authorization_code", "refresh_token"]);
    // The per-connection fallback callback.
    expect((await register(fresh(), { redirect_uris: ["https://chatgpt.com/connector/oauth/cb_8Fq-2x.Z~"] })).status).toBe(201);
    for (const uri of [CHATGPT_REDIRECT, "https://ChatGPT.com/connector_platform_oauth_redirect", CLAUDE_REDIRECT, "https://claude.com/api/mcp/auth_callback"]) {
      expect(isAllowedRedirectUri(uri), uri).toBe(true);
    }

    for (const uri of [
      "http://chatgpt.com/connector_platform_oauth_redirect",
      "https://chatgpt.com.evil.example/connector_platform_oauth_redirect",
      "https://evil.example/connector_platform_oauth_redirect",
      "https://evil.chatgpt.com/connector_platform_oauth_redirect",
      "https://chatgpt.com/",
      "https://chatgpt.com/g/some-page",
      "https://chatgpt.com/connector_platform_oauth_redirect/extra",
      "https://chatgpt.com/connector_platform_oauth_redirect?next=https://evil.example",
      "https://chatgpt.com/connector_platform_oauth_redirect#x",
      "https://chatgpt.com:8443/connector_platform_oauth_redirect",
      "https://user@chatgpt.com/connector_platform_oauth_redirect",
      "https://chatgpt.com/connector/oauth/",
      "https://chatgpt.com/connector/oauth/a/b",
      "https://chatgpt.com/connector/oauth/a%2Fb",
      // Claude: only its one page, on both hosts.
      "https://claude.ai/",
      "https://claude.com/x",
      "https://claude.ai/api/mcp/auth_callback/",
      "https://claude.ai/api/mcp/auth_callback/extra",
      "https://claude.ai/api/mcp/auth_callback?next=https://evil.example",
      "https://claude.ai/api/mcp/auth_callback?",
      "https://claude.com/api/mcp/auth_callback#x",
      "https://claude.ai:8443/api/mcp/auth_callback",
      "https://claude.ai:443/api/mcp/auth_callback",
      "https://CLAUDE.ai/api/mcp/auth_callback",
      "https://user@claude.ai/api/mcp/auth_callback",
      "https://evil.claude.ai/api/mcp/auth_callback",
      "http://claude.ai/api/mcp/auth_callback",
      "http://localhost:3118/callback",
    ]) {
      // Our own rule refuses each one, whether or not the library already did.
      expect(isAllowedRedirectUri(uri), uri).toBe(false);
      const res = await register(fresh(), { redirect_uris: [uri], client_name: "ChatGPT" });
      expect(res.status, uri).toBe(400);
      expect(["invalid_redirect_uri", "invalid_client_metadata"], uri).toContain(((await res.json()) as { error: string }).error);
    }
    // One bad address spoils the whole registration; the refusal names both apps.
    const mixed = await register(fresh(), { redirect_uris: [CHATGPT_REDIRECT, "https://evil.example/cb"] });
    expect(mixed.status).toBe(400);
    expect(await mixed.json()).toMatchObject({ error: "invalid_redirect_uri", error_description: "Only Claude or ChatGPT can register." });
  });

  it("a stranger cannot write lines of his own into the log", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const name = `x\n2027-01-02 check: ok\u001b[2J\u009b${"a".repeat(5000)}`;
    const body = new URLSearchParams([[name, "1"], [name, "2"]]).toString();
    const res = await new Browser("198.18.9.3").fetch(`${BASE}/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
    expect(res.status).toBe(400);
    const line = log.mock.lastCall!.join(" ");
    expect(line).toMatch(/^OAuth error response: 400 invalid_request - Request parameter "x 2027-01-02 check: ok/);
    expect(line).not.toMatch(/\p{Cc}/u);
    expect(line.length).toBeLessThan(400);
  });

  it("keeps nothing of a registration that is too long or names more than 5 addresses", async () => {
    const attempt = async (more: Record<string, unknown>) => {
      const res = await register(new Browser("198.18.9.1"), { redirect_uris: [CLAUDE_REDIRECT], client_name: "Claude", token_endpoint_auth_method: "none", ...more });
      await res.body?.cancel();
      return res.status;
    };
    const addresses = (n: number) => ({ redirect_uris: Array.from({ length: n }, (_, i) => `https://chatgpt.com/connector/oauth/${i}`) });
    const kept = async () => (await env.OAUTH_KV.list({ prefix: "client:" })).keys.length;
    const before = await kept();
    expect(await attempt({ client_name: "x".repeat(8300) })).toBe(400);
    expect(await attempt(addresses(6))).toBe(400);
    expect(await kept()).toBe(before);
    expect(await attempt(addresses(5))).toBe(201);
    expect(await kept()).toBe(before + 1);
  });

  it("advertises one issuer, and every authorization response to ChatGPT carries it (RFC 9207)", async () => {
    const as = (await (await SELF.fetch(`${BASE}/.well-known/oauth-authorization-server`)).json()) as Record<string, unknown>;
    const prm = (await (await SELF.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<string, unknown>;
    expect(as.issuer).toBe(BASE);
    expect(prm.authorization_servers).toEqual([as.issuer]);
    expect(prm.resource).toBe(`${BASE}/mcp`);
    expect(as.authorization_response_iss_parameter_supported).toBe(true);
    expect(as.code_challenge_methods_supported).toContain("S256");
    // No Client ID Metadata Documents: every client goes through /register and its redirect rule.
    expect(as.client_id_metadata_document_supported).toBe(false);

    // Success: ChatGPT signs in (the owner here) and gets its code back with `iss`.
    const b = new Browser("198.18.2.1");
    const client = await chatgptClient(b);
    expect(client.clientSecret).toBeTruthy();
    const state = await approve(b, await openConsent(b, client.authorizeUrl, "chatgpt.com"));
    stubGitHub({ id: OWNER_ID, login: "octo-owner" });
    const cb = await b.fetch(`${BASE}/callback?code=gh-code&state=${encodeURIComponent(state)}`);
    expect(cb.status, await cb.clone().text()).toBe(302);
    const back = new URL(cb.headers.get("Location")!);
    expect(`${back.origin}${back.pathname}`).toBe(CHATGPT_REDIRECT);
    expect(back.searchParams.get("iss")).toBe(as.issuer);
    expect(back.searchParams.get("state")).toBe(CLAUDE_STATE);
    vi.restoreAllMocks();
    const mcp = await listTools((await exchangeCode(client, back.searchParams.get("code")!)).access_token);
    expect(mcp.status).toBe(200);

    // Declined: the error response carries `iss` too.
    const b2 = new Browser("198.18.2.2");
    const client2 = await chatgptClient(b2);
    const denied = await b2.postForm({ handle: await openConsent(b2, client2.authorizeUrl, "chatgpt.com"), action: "deny" });
    expect(denied.status).toBe(302);
    const deniedTo = new URL(denied.headers.get("Location")!);
    expect(`${deniedTo.origin}${deniedTo.pathname}`).toBe(CHATGPT_REDIRECT);
    expect(deniedTo.searchParams.get("error")).toBe("access_denied");
    expect(deniedTo.searchParams.get("iss")).toBe(as.issuer);
  });
});

describe("Google sign-in", () => {
  beforeEach(async () => {
    await resetDb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreEnv();
  });

  it("shows the Google button only when Google sign-in is on, and never the allowed addresses", async () => {
    const page = async (ip: string) => {
      const b = new Browser(ip);
      const res = await b.fetch((await claudeClient(b)).authorizeUrl);
      expect(res.status).toBe(200);
      return res.text();
    };
    const on = await page("198.18.4.1");
    expect(on).toContain("Sign in with GitHub</button>");
    expect(on).toContain('value="approve-google">Sign in with Google</button>');
    expect(on).toContain("Decline</button>");
    expect(on.toLowerCase()).not.toContain("friend@example.com");
    expect(on.toLowerCase()).not.toContain("second@example.org");

    let n = 1;
    for (const off of [{ GOOGLE_CLIENT_ID: "" }, { GOOGLE_CLIENT_SECRET: " " }, { ALLOWED_GOOGLE_EMAILS: " , " }, { ALLOWED_GOOGLE_EMAILS: undefined }]) {
      restoreEnv();
      setEnv(off);
      const html = await page(`198.18.4.${++n}`);
      expect(html, JSON.stringify(off)).toContain("Sign in with GitHub</button>");
      expect(html, JSON.stringify(off)).not.toContain("Google");
    }
  });

  it("signs an allowed Google account in from Claude, and its token reaches the tools", async () => {
    const grantsBefore = await grants(googleUserId(FRIEND_SUB));
    const b = new Browser("198.18.5.1");
    const client = await claudeClient(b);
    const google = await startGoogle(b, client);
    const calls = stubGoogle(googleTokens(claimsFor(google)));

    const cb = await googleCallback(b, google);
    expect(cb.status, await cb.clone().text()).toBe(302);
    const back = new URL(cb.headers.get("Location")!);
    expect(`${back.origin}${back.pathname}`).toBe(CLAUDE_REDIRECT);
    expect(back.searchParams.get("state")).toBe(CLAUDE_STATE);
    expect(back.searchParams.get("iss")).toBe(BASE);
    expect(cb.headers.getSetCookie().some((c) => c.startsWith("__Host-oauth-upstream-") && /max-age=0/i.test(c))).toBe(true);

    // One call to Google: the code, the client secret, the same redirect_uri, the PKCE verifier, a timeout.
    expect(calls).toHaveLength(1);
    const sent = calls[0]!.body;
    expect(Object.fromEntries(sent)).toMatchObject({
      grant_type: "authorization_code",
      code: "g-code",
      client_id: GOOGLE_CLIENT,
      client_secret: "test-google-secret",
      redirect_uri: `${BASE}/callback/google`,
    });
    const verifier = sent.get("code_verifier")!;
    expect(base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)))).toBe(google.searchParams.get("code_challenge"));
    expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);

    expect(await grants(googleUserId(FRIEND_SUB))).toBe(grantsBefore + 1);
    // Grant records keep their metadata in plain text: the address must not be there.
    for (const { name } of (await env.OAUTH_KV.list({ prefix: `grant:${googleUserId(FRIEND_SUB)}:` })).keys) {
      expect((await env.OAUTH_KV.get(name))!.toLowerCase()).not.toContain("friend@example.com");
    }

    vi.restoreAllMocks();
    const { access_token } = await exchangeCode(client, back.searchParams.get("code")!);
    expect((await oauthApi().unwrapToken(access_token))?.grant.props).toEqual({
      provider: "google",
      sub: FRIEND_SUB,
      email: "friend@example.com",
      name: null,
    });
    const mcp = await listTools(access_token);
    expect(mcp.status).toBe(200);
    expect(await mcp.text()).toContain("start_cleaning");
  });

  it("connects ChatGPT through Google, keeps working after a refresh, and stops once the address is removed", async () => {
    const b = new Browser("198.18.5.2");
    const client = await chatgptClient(b);
    const google = await startGoogle(b, client);
    stubGoogle(googleTokens(claimsFor(google, { sub: "1001", email: "second@example.org" })));
    const cb = await googleCallback(b, google);
    expect(cb.status, await cb.clone().text()).toBe(302);
    const back = new URL(cb.headers.get("Location")!);
    expect(`${back.origin}${back.pathname}`).toBe(CHATGPT_REDIRECT);
    expect(back.searchParams.get("iss")).toBe(BASE);
    vi.restoreAllMocks();

    const first = await exchangeCode(client, back.searchParams.get("code")!);
    expect((await listTools(first.access_token)).status).toBe(200);
    // ChatGPT refreshes about hourly; the new token is checked the same way.
    const refreshed = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: first.refresh_token });
    expect((await listTools(refreshed.access_token)).status).toBe(200);

    // The owner takes an address off the list: the very next request is refused.
    setEnv({ ALLOWED_GOOGLE_EMAILS: " Friend@Example.com " });
    expect((await listTools(refreshed.access_token)).status).toBe(401);
    // Put back: works again. Google sign-in switched off (a secret removed): refused again.
    restoreEnv();
    expect((await listTools(refreshed.access_token)).status).toBe(200);
    setEnv({ GOOGLE_CLIENT_SECRET: "" });
    expect((await listTools(refreshed.access_token)).status).toBe(401);
    // A refresh meanwhile ends the connection for good.
    const refresh = await SELF.fetch(`${BASE}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${btoa(`${client.clientId}:${client.clientSecret}`)}` },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshed.refresh_token }).toString(),
    });
    expect(refresh.status).toBe(400);
    expect(await refresh.json()).toMatchObject({ error: "invalid_grant" });
    restoreEnv();
    expect((await listTools(refreshed.access_token)).status).toBe(401);
  });

  it("keeps a connection that is in use signed in past 30 days; one unused for 30 days must sign in again", async () => {
    const b = new Browser("198.18.5.4");
    const client = await chatgptClient(b);
    const google = await startGoogle(b, client);
    stubGoogle(googleTokens(claimsFor(google)));
    const cb = await googleCallback(b, google);
    expect(cb.status, await cb.clone().text()).toBe(302);
    vi.restoreAllMocks();
    const first = await exchangeCode(client, new URL(cb.headers.get("Location")!).searchParams.get("code")!);

    // A refresh token is "<user id>:<grant id>:<secret>", and its grant is stored as grant:<user id>:<grant id>.
    const [userId, grantId] = first.refresh_token.split(":");
    const key = `grant:${userId}:${grantId}`;
    const DAY = 86_400;
    const secondsLeft = async () => {
      const grant = (await env.OAUTH_KV.get<{ expiresAt: number }>(key, "json"))!;
      return grant.expiresAt - Math.floor(Date.now() / 1000);
    };
    const setSecondsLeft = async (seconds: number) => {
      const { value, metadata } = await env.OAUTH_KV.getWithMetadata<{ expiresAt: number }>(key, "json");
      await env.OAUTH_KV.put(key, JSON.stringify({ ...value!, expiresAt: Math.floor(Date.now() / 1000) + seconds }), { metadata });
    };
    expect(await secondsLeft()).toBeGreaterThan(29 * DAY);

    // Day 30 since the sign-in, a few minutes before the grant runs out (a grant made before this
    // setting existed is in the same state): a refresh works and moves the end 30 days on.
    await setSecondsLeft(300);
    const refreshed = await tokenRequest(client, { grant_type: "refresh_token", refresh_token: first.refresh_token });
    expect(await secondsLeft()).toBeGreaterThan(29 * DAY);
    expect((await listTools(refreshed.access_token)).status).toBe(200);

    // Unused for 30 days: the grant is gone, and only a new sign-in helps.
    await setSecondsLeft(30);
    const expired = await SELF.fetch(`${BASE}/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${btoa(`${client.clientId}:${client.clientSecret}`)}`,
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshed.refresh_token, resource: `${BASE}/mcp` }).toString(),
    });
    expect(expired.status).toBe(400);
    expect(await expired.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("writes two KV records per token refresh, and SECURITY.md counts them so", async () => {
    const b = new Browser("198.18.5.5");
    const client = await chatgptClient(b);
    const google = await startGoogle(b, client);
    stubGoogle(googleTokens(claimsFor(google)));
    const cb = await googleCallback(b, google);
    expect(cb.status, await cb.clone().text()).toBe(302);
    vi.restoreAllMocks();
    const first = await exchangeCode(client, new URL(cb.headers.get("Location")!).searchParams.get("code")!);

    const put = vi.spyOn(env.OAUTH_KV, "put");
    await tokenRequest(client, { grant_type: "refresh_token", refresh_token: first.refresh_token });
    const written = put.mock.calls.map(([key]) => key.split(":")[0]);
    expect(written).toEqual(["grant", "token"]);

    // The Free plan's 1,000 KV writes a day are planned with SECURITY.md's figure for a connection
    // that refreshes every hour.
    const perDay = /(\d+) KV writes a day per connection/.exec(security)?.[1];
    expect(Number(perDay)).toBe(24 * written.length);
  });

  it("refuses a Google account whose address is not on the list", async () => {
    const before = await googleGrants();
    const b = new Browser("198.18.5.3");
    const google = await startGoogle(b, await claudeClient(b));
    const calls = stubGoogle(googleTokens(claimsFor(google, { sub: "2002", email: "stranger@example.com" })));
    const cb = await googleCallback(b, google);
    expect(cb.status).toBe(403);
    expect(cb.headers.get("Location")).toBeNull();
    expect(await cb.text()).toContain("This Google account has no access");
    expect(calls).toHaveLength(1);
    expect(await googleGrants()).toBe(before);
  });

  const now = () => Math.floor(Date.now() / 1000);
  const NOT_VALID = "confirmation of the sign-in is not valid";
  const NOT_VERIFIED = "has not verified the email address";
  const badTokens: [string, (g: URL) => Record<string, unknown> | string, string][] = [
    ["another app's token", (g) => claimsFor(g, { aud: "other.apps.googleusercontent.com" }), NOT_VALID],
    ["audience as a list", (g) => claimsFor(g, { aud: [GOOGLE_CLIENT] }), NOT_VALID],
    ["another issuer", (g) => claimsFor(g, { iss: "https://evil.example" }), NOT_VALID],
    ["issuer with a slash", (g) => claimsFor(g, { iss: "https://accounts.google.com/" }), NOT_VALID],
    ["expired", (g) => claimsFor(g, { exp: now() - 5 }), NOT_VALID],
    ["expiry as text", (g) => claimsFor(g, { exp: String(now() + 3600) }), NOT_VALID],
    ["another nonce", (g) => claimsFor(g, { nonce: "x".repeat(43) }), NOT_VALID],
    ["no nonce", (g) => claimsFor(g, { nonce: undefined }), NOT_VALID],
    ["no sub", (g) => claimsFor(g, { sub: undefined }), NOT_VALID],
    ["empty sub", (g) => claimsFor(g, { sub: "" }), NOT_VALID],
    ["not a JWT", () => "not-a-jwt", NOT_VALID],
    ["payload not JSON", () => `e30.${base64url(new TextEncoder().encode("{oops"))}.sig`, NOT_VALID],
    ["unverified address", (g) => claimsFor(g, { email_verified: false }), NOT_VERIFIED],
    ["unverified address as text", (g) => claimsFor(g, { email_verified: "false" }), NOT_VERIFIED],
    ["no email_verified", (g) => claimsFor(g, { email_verified: undefined }), NOT_VERIFIED],
    ["no address", (g) => claimsFor(g, { email: undefined }), NOT_VERIFIED],
  ];
  // One test for each, so that none of them runs out of time on a busy computer.
  it.each(badTokens)("refuses an ID token that is not for this sign-in, or whose address Google did not verify: %s", async (label, claims, text) => {
    const before = await googleGrants();
    const b = new Browser(`198.18.6.${badTokens.findIndex(([l]) => l === label) + 1}`);
    const google = await startGoogle(b, await claudeClient(b));
    stubGoogle(googleTokens(claims(google)));
    const cb = await googleCallback(b, google);
    expect(cb.status).toBe(403);
    expect(cb.headers.get("Location")).toBeNull();
    expect(await cb.text()).toContain(text);
    expect(await googleGrants()).toBe(before);
  });

  it("accepts both issuer spellings that Google documents, and email_verified as the text \"true\"", async () => {
    for (const [i, over] of [{ iss: "accounts.google.com" }, { email_verified: "true" }].entries()) {
      const b = new Browser(`198.18.6.${100 + i}`);
      const google = await startGoogle(b, await claudeClient(b));
      stubGoogle(googleTokens(claimsFor(google, over)));
      const cb = await googleCallback(b, google);
      expect(cb.status, JSON.stringify(over)).toBe(302);
      vi.restoreAllMocks();
    }
  });

  it("shows a page, and makes no grant, when Google is cancelled, refuses the code or does not answer", async () => {
    const before = await googleGrants();
    const client = await claudeClient(new Browser("198.18.7.1"));
    let n = 1;
    const attempt = async (answer: () => Response | Promise<Response>, query?: string) => {
      const b = new Browser(`198.18.7.${++n}`);
      const google = await startGoogle(b, client);
      const calls = stubGoogle(answer);
      const cb = await googleCallback(b, google, query);
      vi.restoreAllMocks();
      expect(cb.headers.get("Location")).toBeNull();
      return { status: cb.status, text: await cb.text(), calls };
    };

    const cancelled = await attempt(googleTokens({}), "error=access_denied");
    expect(cancelled).toMatchObject({ status: 403, calls: [] });
    expect(cancelled.text).toContain("The sign-in with Google was cancelled.");

    const noCode = await attempt(googleTokens({}), "error=server_error&error_description=%3Cscript%3E");
    expect(noCode).toMatchObject({ status: 400, calls: [] });
    expect(noCode.text).not.toContain("<script>");

    const refused = await attempt(() => Response.json({ error: "invalid_grant", error_description: "Bad Request" }, { status: 400 }));
    expect(refused.status).toBe(502);
    expect(refused.text).toContain("invalid_grant");

    const odd = await attempt(() => Response.json({ error: "<b>x</b>" }, { status: 500 }));
    expect(odd.status).toBe(502);
    expect(odd.text).toContain("HTTP 500");
    expect(odd.text).not.toContain("<b>");

    const html = await attempt(() => new Response("<html>oops</html>", { status: 200 }));
    expect(html.status).toBe(502);

    const timeout = await attempt(() => Promise.reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
    expect(timeout.status).toBe(502);
    expect(timeout.text).toContain("Google did not answer.");

    expect(await googleGrants()).toBe(before);
  });

  it("refuses the Google button and its callback while Google sign-in is off; the page still works with GitHub", async () => {
    const client = await claudeClient(new Browser("198.18.8.1"));
    let n = 1;
    for (const off of [{ GOOGLE_CLIENT_ID: "" }, { GOOGLE_CLIENT_SECRET: " " }, { ALLOWED_GOOGLE_EMAILS: "," }]) {
      restoreEnv();
      setEnv(off);
      const b = new Browser(`198.18.8.${++n}`);
      const handle = await openConsent(b, client.authorizeUrl);
      const calls = stubGoogle(googleTokens({}));
      const forged = await b.postForm({ handle, action: "approve-google" });
      expect(forged.status, JSON.stringify(off)).toBe(403);
      expect(forged.headers.get("Location")).toBeNull();
      expect(await forged.text()).toContain("Sign-in with Google is off.");
      expect(calls).toEqual([]);
      vi.restoreAllMocks();
      // The consent was not used up: GitHub sign-in goes on from the same page.
      await approve(b, handle);
    }

    // Switched off after the browser went to Google: the callback refuses without asking Google.
    restoreEnv();
    const before = await googleGrants();
    const b = new Browser("198.18.8.9");
    const google = await startGoogle(b, client);
    setEnv({ ALLOWED_GOOGLE_EMAILS: "" });
    const calls = stubGoogle(googleTokens(claimsFor(google)));
    const cb = await googleCallback(b, google);
    expect(cb.status).toBe(403);
    expect(await cb.text()).toContain("Sign-in with Google is off.");
    expect(calls).toEqual([]);
    expect(await googleGrants()).toBe(before);
  });

  it("finishes a sign-in only at its own callback, in the browser that started it, once", async () => {
    const before = await googleGrants();
    const ownerBefore = await grants(OWNER_ID);
    const client = await claudeClient(new Browser("198.18.9.1"));

    // A GitHub sign-in's state at Google's callback.
    const gh = new Browser("198.18.9.2");
    const ghState = await approve(gh, await openConsent(gh, client.authorizeUrl));
    let calls = stubGoogle(googleTokens({}));
    const crossed = await gh.fetch(`${BASE}/callback/google?code=g-code&state=${encodeURIComponent(ghState)}`);
    expect(crossed.status).toBe(400);
    expect(await crossed.text()).toContain("The sign-in is not valid or has expired.");
    expect(calls).toEqual([]);
    vi.restoreAllMocks();

    // A Google sign-in's state at GitHub's callback: GitHub is not asked either.
    const g1 = new Browser("198.18.9.3");
    const google1 = await startGoogle(g1, client);
    const ghCalls = stubGitHub({ id: OWNER_ID, login: "octo-owner" });
    const crossed2 = await g1.fetch(`${BASE}/callback?code=gh-code&state=${encodeURIComponent(google1.searchParams.get("state")!)}`);
    expect(crossed2.status).toBe(400);
    expect(ghCalls).toEqual([]);
    vi.restoreAllMocks();

    // Another browser (no binding cookie) cannot finish someone's Google sign-in.
    const g2 = new Browser("198.18.9.4");
    const google2 = await startGoogle(g2, client);
    calls = stubGoogle(googleTokens(claimsFor(google2)));
    const stolen = await googleCallback(new Browser("198.18.9.5"), google2);
    expect(stolen.status).toBe(400);
    expect(calls).toEqual([]);
    // The rightful browser finishes it once; a replay is refused.
    expect((await googleCallback(g2, google2)).status).toBe(302);
    expect(calls).toHaveLength(1);
    expect((await googleCallback(g2, google2)).status).toBe(400);
    expect(calls).toHaveLength(1);

    expect(await googleGrants()).toBe(before + 1);
    expect(await grants(OWNER_ID)).toBe(ownerBefore);
  });
});

describe("the day's limit for everyone together", () => {
  beforeEach(resetDb);
  afterEach(() => vi.restoreAllMocks());

  // The number itself and not the constant: a slip in the constant must be noticed here.
  const LIMIT = 50;
  let ip = 0;
  const fresh = () => new Browser(`198.19.0.${++ip}`);
  const counted = async () => (await env.DB.prepare("SELECT sum(n) AS n FROM auth_budget").first<{ n: number | null }>())?.n ?? 0;
  const setCount = (n: number) => env.DB.prepare("INSERT OR REPLACE INTO auth_budget (day, n) VALUES (?, ?)").bind(new Date().toISOString().slice(0, 10), n).run();
  const registration = (uri = CLAUDE_REDIRECT) => ({ redirect_uris: [uri], client_name: "Claude", token_endpoint_auth_method: "none" });
  /** The password form as a browser sends it from our own page. */
  const password = (b: Browser, handle: string, text: string) =>
    b.fetch(`${BASE}/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: BASE },
      body: new URLSearchParams({ handle, action: "approve-password", client: "Claude", host: "claude.ai", password: text }).toString(),
    });
  const PASSWORD = "test-owner-password-1"; // vitest.config.ts
  /** The steps that a stranger can cause, each ready to go: a registration, the sign-in page, on to GitHub, on to Google. */
  async function readySteps(): Promise<Record<string, () => Promise<Response>>> {
    const [page, github, google] = [fresh(), fresh(), fresh()];
    const { authorizeUrl } = await claudeClient(page);
    const forGithub = await openConsent(github, (await claudeClient(github)).authorizeUrl);
    const forGoogle = await openConsent(google, (await claudeClient(google)).authorizeUrl);
    return {
      registration: () => register(fresh(), registration()),
      page: () => page.fetch(authorizeUrl),
      GitHub: () => github.postForm({ handle: forGithub, action: "approve" }),
      Google: () => google.postForm({ handle: forGoogle, action: "approve-google" }),
    };
  }

  it("counts each write before the sign-in once, and no refused request", async () => {
    const put = vi.spyOn(env.OAUTH_KV, "put");
    const refused = {
      "an unknown app": await fresh().fetch(`${BASE}/authorize?response_type=code&client_id=nobody&redirect_uri=${encodeURIComponent(CLAUDE_REDIRECT)}`),
      "a registration of somebody else": await register(fresh(), registration("https://evil.example/cb")),
      "a registration without an address": await register(fresh(), {}),
      "on to GitHub without an open page": await fresh().postForm({ handle: "x", action: "approve" }),
      "on to Google without an open page": await fresh().postForm({ handle: "x", action: "approve-google" }),
      "a wrong password without an open page": await password(fresh(), "x", "wrong-wrong-wrong-wrong"),
      "the right password without an open page": await password(fresh(), "x", PASSWORD),
    };
    for (const [what, res] of Object.entries(refused)) {
      expect([400, 403], what).toContain(res.status);
      await res.body?.cancel();
    }
    expect(await counted()).toBe(0);
    expect(put).not.toHaveBeenCalled();

    // With the password: the registration and the page, and not the wrong tries or what follows the right one.
    const b = fresh();
    const client = await claudeClient(b);
    expect(await counted()).toBe(1);
    const elsewhere = new URL(client.authorizeUrl);
    elsewhere.searchParams.set("redirect_uri", "https://claude.com/api/mcp/auth_callback");
    expect((await b.fetch(elsewhere.toString())).status).toBe(400);
    expect(await counted()).toBe(1);
    const handle = await openConsent(b, client.authorizeUrl);
    expect(await counted()).toBe(2);
    expect(put).toHaveBeenCalledTimes(2);
    expect((await password(b, handle, "wrong-wrong-wrong-wrong")).status).toBe(403);
    expect(put).toHaveBeenCalledTimes(2);
    expect((await password(b, handle, PASSWORD)).status).toBe(302);
    expect(await counted()).toBe(2);

    // Each of the four steps: one write, counted once.
    for (const [what, step] of Object.entries(await readySteps())) {
      const [before, writes] = [await counted(), put.mock.calls.length];
      expect((await step()).status, what).toBeLessThan(400);
      expect(await counted(), what).toBe(before + 1);
      expect(put.mock.calls.length, what).toBe(writes + 1);
    }

    // "Decline" on an open page writes nothing and does not count.
    const no = fresh();
    const open = await openConsent(no, (await claudeClient(no)).authorizeUrl);
    const [before, writes] = [await counted(), put.mock.calls.length];
    expect((await no.postForm({ handle: open, action: "deny" })).status).toBe(302);
    expect(await counted()).toBe(before);
    expect(put.mock.calls.length).toBe(writes);
  });

  // The only limit on guessing the password here: wrong ones do not count for the day.
  it("limits wrong passwords from one address per minute", async () => {
    await earlyInTheMinute();
    const b = fresh();
    const codes: number[] = [];
    for (let i = 0; i < 12; i++) {
      const res = await password(b, "x", "wrong-wrong-wrong-wrong");
      codes.push(res.status);
      await res.body?.cancel();
    }
    expect(codes).toEqual([...Array<number>(10).fill(403), 429, 429]);
    expect(await counted()).toBe(0);
  });

  it("gives the last place to only one of two requests at the same moment", async () => {
    await setCount(LIMIT - 1);
    // Both get their first answer only after both have asked: a count that is read first and written later would let both through.
    let asked = 0;
    let bothAsked = () => {};
    const both = new Promise<void>((resolve) => (bothAsked = resolve));
    const db = hookedDb(async (ask) => {
      const answer = await ask();
      if (++asked === 2) bothAsked();
      await both;
      return answer;
    });
    expect((await Promise.all([dailyCapReached(db), dailyCapReached(db)])).sort()).toEqual([false, true]);
    expect(await counted()).toBe(LIMIT);
  });

  it("writes nothing more once the 50 are reached", async () => {
    const steps = await readySteps();
    const owner = fresh();
    const handle = await openConsent(owner, (await claudeClient(owner)).authorizeUrl);
    const put = vi.spyOn(env.OAUTH_KV, "put");
    await setCount(LIMIT - 1);
    expect((await register(fresh(), registration())).status).toBe(201);
    expect(await counted()).toBe(LIMIT);
    expect(put).toHaveBeenCalledTimes(1);

    for (const [what, step] of Object.entries(steps)) {
      const res = await step();
      expect(res.status, what).toBe(429);
      expect(await res.text(), what).toContain("00:00 UTC");
      // Until 00:00 UTC, but never under a minute. A few seconds may pass between the answer and this line.
      const left = Math.max(60, (new Date().setUTCHours(24, 0, 0, 0) - Date.now()) / 1000);
      expect(Math.abs(Number(res.headers.get("Retry-After")) - left), what).toBeLessThan(10);
    }
    expect(await counted()).toBe(LIMIT);
    expect(put).toHaveBeenCalledTimes(1);
    // A page that was open already still takes the password, and the limit does not touch what is connected.
    expect((await password(owner, handle, PASSWORD)).status).toBe(302);
    expect((await listTools("no-such-token")).status).toBe(401);
    expect(Number(/at most (\d+) a day/.exec(security)?.[1])).toBe(LIMIT);
  });

  it("refuses all of it while the database cannot count", async () => {
    const steps = await readySteps();
    const put = vi.spyOn(env.OAUTH_KV, "put");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await env.DB.prepare("ALTER TABLE auth_budget RENAME TO auth_budget_away").run();
    try {
      for (const [what, step] of Object.entries(steps)) {
        const res = await step();
        expect(res.status, what).toBe(what === "registration" ? 500 : 503);
        // Nothing about the inside of the database for a stranger.
        expect(await res.text(), what).not.toMatch(/auth_budget|SQL|D1/);
        // The log says why.
        expect(log.mock.lastCall?.join(" "), what).toContain("no such table: auth_budget");
        log.mockClear();
      }
    } finally {
      await env.DB.prepare("ALTER TABLE auth_budget_away RENAME TO auth_budget").run();
    }
    expect(put).not.toHaveBeenCalled();
  });
});
