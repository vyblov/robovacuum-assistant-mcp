import { env, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { finishSignIn, readSession, startSignIn } from "../src/panel-session.ts";
import { BASE, earlyInTheMinute, type Json, resetDb } from "./helpers.ts";

const OWNER_ID = 1234567; // ALLOWED_GITHUB_ID in vitest.config.ts
const MINUTE = 60_000;

/** env with some values changed and no limit of tries; the original is not touched. */
const withEnv = (changes: Record<string, unknown>) => ({ ...env, AUTH_LIMITER: undefined, ...changes }) as unknown as Cloudflare.Env;
/** As on a server where nobody set a password. */
const NO_PASSWORD = { OWNER_PASSWORD: undefined };

const pair = (setCookie: string) => setCookie.split(";")[0]!;
const named = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
const jwt = (claims: Json) => ["{}", JSON.stringify(claims), "sig"].map((x) => btoa(x).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")).join(".");

/** GitHub and Google as the Worker calls them. */
function stub(answers: { github?: Json; google?: (nonce: string) => Json }, nonce = "") {
  const calls: { url: string; body: string }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push({ url, body: String(init?.body ?? "") });
    if (url === "https://github.com/login/oauth/access_token") return Response.json({ access_token: "gh-token" });
    if (url === "https://api.github.com/user") return Response.json(answers.github);
    if (url === "https://oauth2.googleapis.com/token") return Response.json({ id_token: jwt(answers.google!(nonce)) });
    throw new Error(`unexpected fetch ${url}`);
  });
  return calls;
}

const claims = (over: Json = {}) => (nonce: string) => ({
  iss: "https://accounts.google.com",
  aud: "test-google-client.apps.googleusercontent.com", // vitest.config.ts
  exp: Math.floor(Date.now() / 1000) + 3600,
  sub: "42",
  email: "Friend@example.com",
  email_verified: true,
  nonce,
  ...over,
});

const at = (path: string, cookie = "") => new Request(`${BASE}${path}`, { headers: cookie ? { Cookie: cookie } : {} });

async function start(way: "github" | "google", e = withEnv({}), now = Date.now()) {
  const s = (await startSignIn(at("/login/start"), e, way, now))!;
  const url = new URL(s.url);
  return { url, state: url.searchParams.get("state")!, cookie: pair(s.cookie), set: s.cookie };
}

const back = (way: "github" | "google", state: string, query = "code=the-code") => `/callback${way === "google" ? "/google" : ""}?${query}&state=${encodeURIComponent(state)}`;

describe("signing in to the panel with GitHub or Google", () => {
  beforeEach(resetDb);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const post = (path: string, body: unknown, ip: string, headers: Record<string, string> = {}) =>
    SELF.fetch(`${BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: BASE, "CF-Connecting-IP": ip, ...headers },
      body: JSON.stringify(body),
    });

  it("goes to GitHub and back, and the session opens the panel", async () => {
    const res = await post("/login/start", { with: "github" }, "203.0.113.1");
    const { ok, url: to } = (await res.json()) as Json;
    expect(ok).toBe(true);
    const url = new URL(to);
    expect(`${url.origin}${url.pathname}`).toBe("https://github.com/login/oauth/authorize");
    // The address already registered for Claude's sign-in: nothing to change at GitHub.
    expect(url.searchParams.get("redirect_uri")).toBe(`${BASE}/callback`);
    const set = named(res, "__Host-vacuum_signin")!;
    expect(set).toMatch(/; Path=\/; HttpOnly; SameSite=Lax; Max-Age=600; Secure$/);

    const calls = stub({ github: { id: OWNER_ID, login: "octo-owner" } });
    const done = await SELF.fetch(`${BASE}${back("github", url.searchParams.get("state")!)}`, { headers: { Cookie: pair(set) }, redirect: "manual" });
    vi.restoreAllMocks();
    expect(done.status).toBe(302);
    expect(done.headers.get("Location")).toBe("/");
    expect(calls.map((c) => c.url)).toEqual(["https://github.com/login/oauth/access_token", "https://api.github.com/user"]);
    expect(named(done, "__Host-vacuum_signin")).toMatch(/^__Host-vacuum_signin=; .*Max-Age=0/);
    const session = named(done, "__Host-vacuum_panel")!;
    expect(session).toMatch(/^__Host-vacuum_panel=\d{13}\.[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure$/);
    const state = await SELF.fetch(`${BASE}/api/state`, { headers: { Cookie: pair(session) } });
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({ ok: true });
  });

  it("goes to Google and back with PKCE and a nonce; the session names nobody and ends with the address", async () => {
    const s = await start("google");
    expect(s.url.searchParams.get("redirect_uri")).toBe(`${BASE}/callback/google`);
    expect(s.url.searchParams.get("code_challenge_method")).toBe("S256");
    const calls = stub({ google: claims() }, s.url.searchParams.get("nonce")!);
    const done = await finishSignIn(at(back("google", s.state), s.cookie), withEnv({}), "google", Date.now());
    expect(done.headers.get("Location")).toBe("/");
    const verifier = new URLSearchParams(calls[0]!.body).get("code_verifier")!;
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    expect(btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")).toBe(s.url.searchParams.get("code_challenge"));

    const session = pair(named(done, "__Host-vacuum_panel")!);
    const open = async (changes: Json) => (await readSession(at("/api/state", session), withEnv(changes), Date.now())) !== null;
    expect(await open({})).toBe(true);
    expect(await open(NO_PASSWORD)).toBe(true);
    expect(await open({ GITHUB_CLIENT_ID: "" })).toBe(true);
    // Off the list, sign-in turned off, a new client secret: over at once.
    expect(await open({ ALLOWED_GOOGLE_EMAILS: "second@example.org" })).toBe(false);
    expect(await open({ GOOGLE_CLIENT_ID: "" })).toBe(false);
    expect(await open({ GOOGLE_CLIENT_SECRET: "another-secret" })).toBe(false);
  });

  it("ends a GitHub session when GitHub is turned off or another account is allowed", async () => {
    const s = await start("github");
    stub({ github: { id: OWNER_ID, login: "octo-owner" } });
    const done = await finishSignIn(at(back("github", s.state), s.cookie), withEnv({}), "github", Date.now());
    const session = pair(named(done, "__Host-vacuum_panel")!);
    const open = async (changes: Json) => (await readSession(at("/", session), withEnv(changes), Date.now())) !== null;
    expect(await open(NO_PASSWORD)).toBe(true);
    for (const changes of [{ ALLOWED_GITHUB_ID: "0" }, { ALLOWED_GITHUB_ID: "7654321" }, { GITHUB_CLIENT_SECRET: "" }]) expect(await open(changes), JSON.stringify(changes)).toBe(false);
  });

  it("lets no other account in", async () => {
    const gh = await start("github");
    stub({ github: { id: 99, login: "octo-owner" } });
    const refusedGithub = await finishSignIn(at(back("github", gh.state), gh.cookie), withEnv({}), "github", Date.now());
    vi.restoreAllMocks();
    expect(refusedGithub.headers.get("Location")).toBe("/#signin=not_allowed");
    expect(named(refusedGithub, "__Host-vacuum_panel")).toBeUndefined();

    for (const [over, outcome] of [
      [{ email: "stranger@example.com" }, "not_allowed"],
      [{ email_verified: false }, "not_allowed"],
      [{ nonce: "another" }, "not_allowed"],
      [{ aud: "someone-else" }, "not_allowed"],
    ] as const) {
      const g = await start("google");
      stub({ google: claims(over) }, g.url.searchParams.get("nonce")!);
      const res = await finishSignIn(at(back("google", g.state), g.cookie), withEnv({}), "google", Date.now());
      vi.restoreAllMocks();
      expect(res.headers.get("Location"), JSON.stringify(over)).toBe(`/#signin=${outcome}`);
      expect(named(res, "__Host-vacuum_panel")).toBeUndefined();
    }
  });

  it("finishes only in the browser that began, once, in time, and at the right address", async () => {
    const calls = stub({ github: { id: OWNER_ID, login: "octo-owner" }, google: claims() });
    const a = await start("github");
    const b = await start("github");
    const g = await start("google");
    const now = Date.now();
    const [name, value = ""] = a.cookie.split("=");
    const try_ = async (way: "github" | "google", state: string, cookie: string, when = now, changes: Json = {}) => {
      const res = await finishSignIn(at(back(way, state), cookie), withEnv(changes), way, when);
      expect(named(res, "__Host-vacuum_panel")).toBeUndefined();
      return res.headers.get("Location");
    };
    expect(await try_("github", a.state, "")).toBe("/#signin=expired");
    expect(await try_("github", a.state, b.cookie)).toBe("/#signin=expired");
    expect(await try_("github", "panel.", a.cookie)).toBe("/#signin=expired");
    expect(await try_("github", a.state, a.cookie, now + 11 * MINUTE)).toBe("/#signin=expired");
    // A later end written into the cookie, or a cookie signed with another secret.
    const longer = value.replace(/\.(\d{13})\./, (_, ms) => `.${Number(ms) + 60 * MINUTE}.`);
    expect(await try_("github", a.state, `${name}=${longer}`)).toBe("/#signin=expired");
    expect(await try_("github", a.state, a.cookie, now, { GITHUB_CLIENT_SECRET: "another-secret" })).toBe("/#signin=expired");
    // Begun with one, finished with the other.
    expect(await try_("github", g.state, g.cookie)).toBe("/#signin=expired");
    expect(await try_("google", a.state, a.cookie)).toBe("/#signin=expired");
    expect(calls).toEqual([]);
  });

  it("tells a cancelled sign-in and one that broke apart", async () => {
    const s = await start("github");
    const run = async (query: string) => (await finishSignIn(at(back("github", s.state, query), s.cookie), withEnv({}), "github", Date.now())).headers.get("Location");
    expect(await run("error=access_denied")).toBe("/#signin=cancelled");
    expect(await run("error=other")).toBe("/#signin=failed");
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network"));
    expect(await run("code=x")).toBe("/#signin=failed");
  });

  it("asks GitHub at most 10 times a minute for one address, and nothing over plain http", async () => {
    const calls = stub({ github: { id: 99, login: "x" } });
    const s = await start("github");
    const outcomes: (string | null)[] = [];
    await earlyInTheMinute();
    for (let i = 0; i < 12; i++) {
      const res = await SELF.fetch(`${BASE}${back("github", s.state)}`, { headers: { Cookie: s.cookie, "CF-Connecting-IP": "203.0.113.9" }, redirect: "manual" });
      outcomes.push(res.headers.get("Location"));
    }
    expect(outcomes).toEqual([...Array(10).fill("/#signin=not_allowed"), "/#signin=too_many", "/#signin=too_many"]);
    expect(calls).toHaveLength(20);
    const plain = new Request(`${BASE.replace("https:", "http:")}${back("github", s.state)}`, { headers: { Cookie: s.cookie.replace("__Host-", "") } });
    const res = await finishSignIn(plain, withEnv({}), "github", Date.now());
    expect(res.headers.get("Location")).toBe("/#signin=failed");
    expect(calls).toHaveLength(20);
  });

  it("says which ways are on, starts none that is off, and only from its own page", async () => {
    const answer = async () => (await (await SELF.fetch(`${BASE}/api/state`)).json()) as Json;
    expect(await answer()).toEqual({ ok: false, code: "sign_in", ways: { password: true, github: true, google: true } });
    const e = env as unknown as Record<string, unknown>;
    const saved = { ...e };
    try {
      Object.assign(e, { OWNER_PASSWORD: undefined, GOOGLE_CLIENT_SECRET: "" });
      expect(await answer()).toEqual({ ok: false, code: "sign_in", ways: { password: false, github: true, google: false } });
      const off = await post("/login/start", { with: "google" }, "203.0.113.2");
      expect(off.status).toBe(403);
      expect(await off.json()).toEqual({ ok: false, code: "way_off" });
      expect((await post("/login", { password: "" }, "203.0.113.2")).status).toBe(403);
      e.GITHUB_CLIENT_ID = "";
      expect(await answer()).toEqual({ ok: false, code: "password_off", ways: { password: false, github: false, google: false } });
    } finally {
      for (const k of ["OWNER_PASSWORD", "GOOGLE_CLIENT_SECRET", "GITHUB_CLIENT_ID"]) e[k] = saved[k];
    }
    expect((await post("/login/start", { with: "github" }, "203.0.113.3", { Origin: "https://evil.example" })).status).toBe(403);
    expect((await post("/login/start", { with: "password" }, "203.0.113.3")).status).toBe(400);
    expect((await SELF.fetch(`${BASE}/login/start`)).status).toBe(405);
    const codes: number[] = [];
    await earlyInTheMinute();
    for (let i = 0; i < 11; i++) codes.push((await post("/login/start", { with: "github" }, "203.0.113.4")).status);
    expect(codes).toEqual([...Array(10).fill(200), 429]);
  });

  it("gives no session for a sign-in cookie, and no panel sign-in for Claude's", async () => {
    const s = await start("github");
    const value = s.cookie.split("=")[1]!;
    expect((await SELF.fetch(`${BASE}/api/state`, { headers: { Cookie: `__Host-vacuum_panel=${value}` } })).status).toBe(401);
    // A state that is not the panel's goes to the connector's sign-in, which knows nothing about it.
    const res = await SELF.fetch(`${BASE}/callback?code=x&state=${s.state.slice("panel.".length)}`, { headers: { Cookie: s.cookie }, redirect: "manual" });
    expect(res.status).toBe(400);
    expect(res.headers.getSetCookie().some((c) => c.startsWith("__Host-vacuum_panel"))).toBe(false);
  });
});
