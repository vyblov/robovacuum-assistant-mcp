import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { runCommand } from "../src/actions.ts";
import { CloudClient, loadSession, parseSeed, readSeed, type Seed, sessionHealth } from "../src/session.ts";
import {
  AuthError,
  b64,
  CloudError,
  cookieFrom,
  decodeResponse,
  type FetchFn,
  makeNonce,
  miotRequest,
  rc4,
  ReloginRequired,
  type Session,
  signedNonce,
  signRequest,
  unb64,
  utf8,
} from "../src/xiaomi.ts";
import { Clock, dbWith, failingDb, mcpDeps, resetDb } from "./helpers.ts";

const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join(" ");

describe("crypto", () => {
  it("RC4 matches RFC 6229 at keystream offset 1024", () => {
    // Key 0102030405: keystream bytes 1024..1039 (RFC 6229, section 2).
    const ks = rc4(new Uint8Array([1, 2, 3, 4, 5]), new Uint8Array(16), 1024);
    expect(hex(ks)).toBe("30 ab bc c7 c2 0b 01 60 9f 23 ee 2d 5f 6b b7 df");
  });

  it("signs a request exactly like the reference implementation", async () => {
    // Synthetic vectors, recomputed independently during research (token_extractor algorithm).
    const ssecurity = "AAECAwQFBgcICQoLDA0ODw==";
    const nonce = makeNonce(1765500000000, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(nonce).toBe("AQIDBAUGBwgBwP1o");
    expect(await signedNonce(ssecurity, nonce)).toBe("8hCpzn0V7wVy1p3QzJj44ISaBK+IjIsgRBFnMo2Ek2Y=");
    const { form, key } = await signRequest("/miotspec/prop/get", '{"params":[{"did":"123456789","siid":2,"piid":1}]}', ssecurity, nonce);
    expect(form.data).toBe("GTQCpNYuza8sdZfbgluTKRNVN1ZnrJNqtMkOgJ3gmlEUxKurRhof8wSqaX/mE3Vneac=");
    expect(form.rc4_hash__).toBe("GnIDhOshzbFpH7jDzGaNZl4MRiwe9sAlsqZdhA==");
    expect(form.signature).toBe("OBDnO/2wfQHsKNsm5Zxgow8ghr0=");
    expect(await decodeResponse("GTQRqsAqguY+Y+7NxUyJLFYKN1138Mx9rtxE3My51FZfl5TUAQ==", key)).toEqual({ code: 0, message: "ok", result: [] });
  });

  it("reads plain JSON error bodies and cookies", async () => {
    expect(await decodeResponse('{"code":3,"message":"auth err"}', new Uint8Array(32))).toEqual({ code: 3, message: "auth err" });
    const h = new Headers();
    h.append("Set-Cookie", "userId=1; Path=/");
    h.append("Set-Cookie", "serviceToken=abc%2Fdef; Domain=.mi.com; Path=/; HttpOnly");
    expect(cookieFrom(h, "serviceToken")).toBe("abc%2Fdef");
    expect(cookieFrom(h, "passToken")).toBeNull();
  });
});

// ---- a fake Xiaomi cloud and account server ----

const SESSION: Session = {
  userId: "1001",
  passToken: "pass-1",
  deviceId: "abcdefghijklmnop",
  userAgent: "test-agent",
  ssecurity: b64(new Uint8Array(16).fill(7)),
  serviceToken: "st-old",
  region: "de",
};

function seed(over: Partial<Seed> = {}): Seed {
  return { version: 1, issuedAt: 1000, vaultKey: "vault-key", did: "123456789", model: "xiaomi.vacuum.d109gl", session: SESSION, ...over };
}

type Hit = { url: string; cookie: string | null; body?: string };

type FakeOpts = {
  passTokenOk?: boolean;
  /** serviceLogin answers this HTTP status and code instead (a temporary failure). */
  serviceLoginError?: { status: number; code: number };
  /** serviceLogin answers exactly this (status and JSON after &&&START&&&). */
  serviceLoginRaw?: { status: number; json: string };
  /** STS answers without a serviceToken cookie. */
  stsBroken?: boolean;
};

/** Answers like the real servers; serviceTokens in `valid` are accepted. */
function fakeXiaomi(valid: Set<string>, opts: FakeOpts = {}) {
  const hits: Hit[] = [];
  const fetchFn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    hits.push({ url, cookie: headers.get("Cookie"), body: init?.body as string | undefined });
    if (url.startsWith("https://account.xiaomi.com/pass/serviceLogin")) {
      if (opts.serviceLoginRaw) return new Response(`&&&START&&&${opts.serviceLoginRaw.json}`, { status: opts.serviceLoginRaw.status });
      if (opts.serviceLoginError) {
        return new Response(`&&&START&&&{"code":${opts.serviceLoginError.code},"desc":"system error","captchaUrl":null}`, {
          status: opts.serviceLoginError.status,
        });
      }
      const cookie = headers.get("Cookie") ?? "";
      if (opts.passTokenOk === false || !/passToken=pass-[12]/.test(cookie)) {
        // Like the real answer: _sign is there, and captchaUrl is null.
        return new Response('&&&START&&&{"code":70016,"desc":"login required","_sign":"abc=","captchaUrl":null,"notificationUrl":null}');
      }
      return new Response(`&&&START&&&{"code":0,"ssecurity":"${b64(new Uint8Array(16).fill(9))}","location":"https://sts.api.io.mi.com/sts?x=1","passToken":"pass-2"}`);
    }
    if (url.startsWith("https://sts.api.io.mi.com/sts")) {
      if (opts.stsBroken) return new Response("bad gateway", { status: 502 });
      return new Response("ok", { headers: { "Set-Cookie": "serviceToken=st-new; Path=/; HttpOnly" } });
    }
    if (url.startsWith("https://de.api.io.mi.com/app/")) {
      const token = /serviceToken=([^;]+)/.exec(headers.get("Cookie") ?? "")?.[1] ?? "";
      if (!valid.has(token)) return new Response('{"code":0,"message":"SERVICETOKEN_EXPIRED"}', { status: 426 });
      const form = new URLSearchParams(init!.body as string);
      const key = unb64(await signedNonce(form.get("ssecurity")!, form.get("_nonce")!));
      const answer = { code: 0, message: "ok", result: [{ did: "123456789", siid: 2, piid: 2, code: 0, value: 9 }] };
      return new Response(b64(rc4(key, utf8(JSON.stringify(answer)))));
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchFn, hits };
}

/**
 * A server that accepts the connection and then says nothing: the promise settles only when the
 * caller's signal aborts. With `body`, the headers arrive and the body stalls instead.
 */
function stalling(match: (url: string) => boolean, fallback: FetchFn, opts: { body?: boolean } = {}) {
  let stalled = 0;
  const fetchFn: FetchFn = (input, init) => {
    if (!match(String(input))) return fallback(input, init);
    stalled++;
    const signal = init?.signal;
    return new Promise<Response>((resolve, reject) => {
      if (!signal) return; // no timeout: never settles
      if (!opts.body) {
        signal.addEventListener("abort", () => reject(signal.reason));
        return;
      }
      const body = new ReadableStream<Uint8Array>({ start: (c) => signal.addEventListener("abort", () => c.error(signal.reason)) });
      resolve(new Response(body));
    });
  };
  return { fetchFn, stalled: () => stalled };
}

/** Runs `fn` once before the first request to an address with `part` in it, which then gets `answer`, if there is one. */
function fetchWith(part: string, fallback: FetchFn, fn: () => Promise<unknown>, answer?: Response): FetchFn {
  let done = false;
  return async (input, init) => {
    if (done || !String(input).includes(part)) return fallback(input, init);
    done = true;
    await fn();
    return answer ?? fallback(input, init);
  };
}

describe("cloud client", () => {
  beforeEach(resetDb);

  it("gives up on an API call that gets no answer, or no body, in time", async () => {
    const none = fakeXiaomi(new Set(["st-old"]));
    for (const body of [false, true]) {
      const { fetchFn } = stalling((u) => u.includes("api.io.mi.com"), none.fetchFn, { body });
      const err = await miotRequest(SESSION, "/miotspec/prop/get", { params: [] }, { fetch: fetchFn, timeoutMs: 50 }).catch((e) => e);
      expect(err).toBeInstanceOf(CloudError);
      expect(err.message).toContain("did not answer");
    }
  });

  it("a stalled renewal fails like any other temporary error and does not lock renewals out", async () => {
    const real = fakeXiaomi(new Set(["st-new"]));
    for (const host of ["account.xiaomi.com", "sts.api.io.mi.com"]) {
      await resetDb();
      const { fetchFn, stalled } = stalling((u) => u.includes(host), real.fetchFn);
      const client = new CloudClient(env.DB, seed(), { fetch: fetchFn, now: () => 5_000_000, timeoutMs: 50 });
      const err = await client.getProps([{ siid: 2, piid: 2 }]).catch((e) => e);
      expect(stalled()).toBe(1);
      expect(err).toBeInstanceOf(CloudError);
      expect(err).not.toBeInstanceOf(ReloginRequired);
      const renew = await env.DB.prepare("SELECT value FROM settings WHERE key = 'renew'").first<{ value: string }>();
      expect(JSON.parse(renew!.value)).toMatchObject({ lastAttemptMs: 5_000_000, reloginRequired: false });
      expect(JSON.parse(renew!.value).lastError).toContain("did not answer");
      // Eleven minutes later the next run renews normally.
      const values = await new CloudClient(env.DB, seed(), { fetch: real.fetchFn, now: () => 5_660_000 }).getProps([{ siid: 2, piid: 2 }]);
      expect(values[0]!.value).toBe(9);
    }
  });

  it("gives up on a map download that stalls", async () => {
    const { fetchFn } = stalling(() => true, fakeXiaomi(new Set()).fetchFn, { body: true });
    const client = new CloudClient(env.DB, seed(), { fetch: fetchFn, now: () => 5_000_000, timeoutMs: 50 });
    const err = await client.download("https://example.invalid/map.bin").catch((e) => e);
    expect(err).toBeInstanceOf(CloudError);
  });

  it("calls the regional API with the session cookie and decrypts the answer", async () => {
    const { fetchFn, hits } = fakeXiaomi(new Set(["st-old"]));
    const json = await miotRequest(SESSION, "/miotspec/prop/get", { params: [] }, { fetch: fetchFn });
    expect(json.result).toMatchObject([{ value: 9 }]);
    expect(hits[0]!.url).toBe("https://de.api.io.mi.com/app/miotspec/prop/get");
    expect(hits[0]!.cookie).toContain("serviceToken=st-old");
  });

  it("throws AuthError on HTTP 426 SERVICETOKEN_EXPIRED", async () => {
    const { fetchFn } = fakeXiaomi(new Set());
    await expect(miotRequest(SESSION, "/miotspec/prop/get", { params: [] }, { fetch: fetchFn })).rejects.toBeInstanceOf(AuthError);
  });

  it("renews an expired session with the passToken and keeps it encrypted in D1", async () => {
    const { fetchFn, hits } = fakeXiaomi(new Set(["st-new"]));
    const client = new CloudClient(env.DB, seed(), { fetch: fetchFn, now: () => 5_000_000 });
    const values = await client.getProps([{ siid: 2, piid: 2 }]);
    expect(values[0]!.value).toBe(9);
    expect(hits.map((h) => new URL(h.url).host)).toEqual(["de.api.io.mi.com", "account.xiaomi.com", "sts.api.io.mi.com", "de.api.io.mi.com"]);
    const stored = await env.DB.prepare("SELECT value FROM settings WHERE key = 'session'").first<{ value: string }>();
    expect(stored!.value).not.toContain("st-new");
    expect(stored!.value).not.toContain("pass-2");

    // A new client (next cron run) uses the renewed credentials straight away.
    const again = fakeXiaomi(new Set(["st-new"]));
    const next = new CloudClient(env.DB, seed(), { fetch: again.fetchFn, now: () => 5_100_000 });
    await next.getProps([{ siid: 2, piid: 2 }]);
    expect(again.hits).toHaveLength(1);
    expect(again.hits[0]!.cookie).toContain("serviceToken=st-new");
  });

  it("never encrypts the saved login twice with the same start value", async () => {
    const saved = async () => {
      await resetDb();
      await loadSession(env.DB, seed(), 1);
      const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'session'").first<{ value: string }>();
      return JSON.parse(row!.value) as { iv: string; ct: string };
    };
    const [a, b] = [await saved(), await saved()];
    expect(unb64(a.iv)).toHaveLength(12);
    expect(b.iv).not.toBe(a.iv);
    expect(b.ct).not.toBe(a.ct);
  });

  it("does not open the saved login with the key of another login", async () => {
    await loadSession(env.DB, seed(), 1);
    const other = { ...SESSION, serviceToken: "st-other" };
    // With the same key the saved one counts, not the one that the seed brings.
    expect((await loadSession(env.DB, seed({ session: other }), 2)).session.serviceToken).toBe("st-old");
    expect((await loadSession(env.DB, seed({ session: other, vaultKey: "another-key" }), 2)).session.serviceToken).toBe("st-other");
  });

  for (const [when, sql] of [
    ["before this one looks", "SELECT value FROM settings WHERE key = 'renew'"],
    ["after this one looked", "UPDATE settings SET value = ?, updated_ms = ? WHERE key = 'renew'"],
  ] as const) {
    it(`does not sign in a second time when another run takes the renewal just ${when}`, async () => {
      const { fetchFn, hits } = fakeXiaomi(new Set(["st-new"]));
      const client = (db: D1Database) => new CloudClient(db, seed(), { fetch: fetchFn, now: () => 5_000_000 });
      await client(env.DB).prepare();
      const other = () => client(env.DB).getProps([{ siid: 2, piid: 2 }]);
      await expect(client(dbWith(sql, other)).getProps([{ siid: 2, piid: 2 }])).rejects.toThrow("Another request is renewing");
      expect(hits.filter((h) => h.url.includes("serviceLogin"))).toHaveLength(1);
    });
  }

  for (const [when, part, answer] of [
    ["before this one tries to", "api.io.mi.com/app/", undefined],
    ["while this one fails to", "serviceLogin", new Response("bad gateway", { status: 502 })],
  ] as const) {
    it(`does not fail when another run renews the login ${when}: that login is used`, async () => {
      const { fetchFn, hits } = fakeXiaomi(new Set(["st-new"]));
      const client = (f: FetchFn) => new CloudClient(env.DB, seed(), { fetch: f, now: () => 5_000_000 });
      // The other run does not see that this one has begun to renew, as after a login that took too long.
      const other = async () => {
        await env.DB.prepare("DELETE FROM settings WHERE key = 'renew'").run();
        await client(fetchFn).getProps([{ siid: 2, piid: 2 }]);
      };
      const values = await client(fetchWith(part, fetchFn, other, answer)).getProps([{ siid: 2, piid: 2 }]);
      expect(values[0]!.value).toBe(9);
      expect(hits.filter((h) => h.url.includes("serviceLogin"))).toHaveLength(1);
      const renew = await env.DB.prepare("SELECT value FROM settings WHERE key = 'renew'").first<{ value: string }>();
      expect(JSON.parse(renew!.value)).toMatchObject({ lastError: null, reloginRequired: false });
    });
  }

  it("asks for a new QR login when the passToken is refused, and does not retry in a loop", async () => {
    const { fetchFn, hits } = fakeXiaomi(new Set(), { passTokenOk: false });
    const client = new CloudClient(env.DB, seed(), { fetch: fetchFn, now: () => 5_000_000 });
    await expect(client.getProps([{ siid: 2, piid: 2 }])).rejects.toBeInstanceOf(ReloginRequired);
    const renewCalls = () => hits.filter((h) => h.url.includes("serviceLogin")).length;
    expect(renewCalls()).toBe(1);
    const later = new CloudClient(env.DB, seed(), { fetch: fetchFn, now: () => 5_000_000 + 60_000 });
    await expect(later.getProps([{ siid: 2, piid: 2 }])).rejects.toBeInstanceOf(ReloginRequired);
    expect(renewCalls()).toBe(1);
    const ev = await env.DB.prepare("SELECT COUNT(*) AS n, message FROM events WHERE kind = 'relogin_required'").first<{ n: number; message: string }>();
    expect(ev?.message).toContain("with Docker `docker exec -it robovacuum-assistant npm run login`");
    expect(ev!.n).toBe(1);
  });

  it("does not log in again and again when fresh credentials are refused", async () => {
    const { fetchFn, hits } = fakeXiaomi(new Set()); // renewal works, the API refuses everything
    const logins = () => hits.filter((h) => h.url.includes("serviceLogin")).length;
    const client = new CloudClient(env.DB, seed(), { fetch: fetchFn, now: () => 5_000_000 });
    await expect(client.getProps([{ siid: 2, piid: 2 }])).rejects.toThrow("the login that was just renewed");
    expect(logins()).toBe(1);
    for (const t of [5_060_000, 5_300_000]) {
      const next = new CloudClient(env.DB, seed(), { fetch: fetchFn, now: () => t });
      await expect(next.getProps([{ siid: 2, piid: 2 }])).rejects.toBeInstanceOf(CloudError);
    }
    expect(logins()).toBe(1);
    const renew = await env.DB.prepare("SELECT value FROM settings WHERE key = 'renew'").first<{ value: string }>();
    expect(JSON.parse(renew!.value).lastError).toContain("the login that was just renewed");
  });

  it("backs off further each time freshly renewed credentials are refused again, and resets once the API accepts them", async () => {
    const refusing = fakeXiaomi(new Set()); // renewal works, the API refuses everything
    const logins = () => refusing.hits.filter((h) => h.url.includes("serviceLogin")).length;
    const tick = (t: number) => new CloudClient(env.DB, seed(), { fetch: refusing.fetchFn, now: () => t }).getProps([{ siid: 2, piid: 2 }]).catch((e) => e);
    const t0 = 5_000_000;
    const min = 60_000;
    // A cron tick every 5 minutes for 8 hours.
    const loginTimes: number[] = [];
    for (let t = t0; t <= t0 + 8 * 60 * min; t += 5 * min) {
      const before = logins();
      expect(await tick(t)).toBeInstanceOf(CloudError);
      if (logins() > before) loginTimes.push((t - t0) / min);
    }
    // 10 minutes after the first refusal, then 1 hour, then 6 hours (not every 10 minutes).
    expect(loginTimes).toEqual([0, 10, 70, 430]);
    const health = await sessionHealth({ DB: env.DB, XIAOMI_SESSION: JSON.stringify(seed()) });
    expect(health).toMatchObject({ logged_in: true, relogin_required: false });
    expect(String(health.last_renewal_error)).toContain("the login that was just renewed");

    // Once the API accepts a renewed login, the next refusal starts over at 10 minutes.
    const t1 = t0 + 8 * 60 * min + 6 * 60 * min;
    const working = fakeXiaomi(new Set(["st-new"]));
    await new CloudClient(env.DB, seed(), { fetch: working.fetchFn, now: () => t1 }).getProps([{ siid: 2, piid: 2 }]);
    expect(working.hits.filter((h) => h.url.includes("serviceLogin"))).toHaveLength(0);
    const renew = await env.DB.prepare("SELECT value FROM settings WHERE key = 'renew'").first<{ value: string }>();
    expect(JSON.parse(renew!.value)).toMatchObject({ lastError: null, freshRefused: 0 });
  });

  it("gives the answer of the cloud also when the database fails just after it: the robot may have obeyed already", async () => {
    const { fetchFn } = fakeXiaomi(new Set(["st-old"]));
    const client = new CloudClient(failingDb("key = 'renew'"), seed(), { fetch: fetchFn, now: () => 5_000_000 });
    expect((await client.getProps([{ siid: 2, piid: 2 }]))[0]!.value).toBe(9);
  });

  it("treats a broken STS step as temporary and keeps the rotated passToken", async () => {
    const broken = fakeXiaomi(new Set(["st-new"]), { stsBroken: true });
    const client = new CloudClient(env.DB, seed(), { fetch: broken.fetchFn, now: () => 5_000_000 });
    const err = await client.getProps([{ siid: 2, piid: 2 }]).catch((e) => e);
    expect(err).toBeInstanceOf(CloudError);
    expect(err).not.toBeInstanceOf(ReloginRequired);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'relogin_required'").first<{ n: number }>()).toEqual({ n: 0 });
    // Eleven minutes later the next renewal uses the new passToken.
    const fixed = fakeXiaomi(new Set(["st-new"]));
    await new CloudClient(env.DB, seed(), { fetch: fixed.fetchFn, now: () => 5_660_000 }).getProps([{ siid: 2, piid: 2 }]);
    expect(fixed.hits.find((h) => h.url.includes("serviceLogin"))!.cookie).toContain("passToken=pass-2");
  });

  it("treats account-server errors other than 70016 as temporary", async () => {
    const { fetchFn } = fakeXiaomi(new Set(), { serviceLoginError: { status: 503, code: 10001 } });
    const client = new CloudClient(env.DB, seed(), { fetch: fetchFn, now: () => 5_000_000 });
    const err = await client.getProps([{ siid: 2, piid: 2 }]).catch((e) => e);
    expect(err).toBeInstanceOf(CloudError);
    expect(await sessionHealth({ DB: env.DB, XIAOMI_SESSION: JSON.stringify(seed()) })).toMatchObject({ logged_in: true, relogin_required: false });
  });

  it("treats a rate limit or an account-server error with an empty captchaUrl as temporary", async () => {
    const answers = [
      { status: 200, json: '{"code":10001,"desc":"system error","captchaUrl":null,"notificationUrl":null}' },
      { status: 429, json: '{"code":0,"desc":"too many requests","captchaUrl":null}' },
      { status: 200, json: '{"code":0,"captchaUrl":"","notificationUrl":""}' },
    ];
    let t = 5_000_000;
    for (const raw of answers) {
      const { fetchFn } = fakeXiaomi(new Set(), { serviceLoginRaw: raw });
      t += 11 * 60_000;
      const err = await new CloudClient(env.DB, seed(), { fetch: fetchFn, now: () => t }).getProps([{ siid: 2, piid: 2 }]).catch((e) => e);
      expect(err).toBeInstanceOf(CloudError);
      expect(err).not.toBeInstanceOf(ReloginRequired);
    }
    expect(await sessionHealth({ DB: env.DB, XIAOMI_SESSION: JSON.stringify(seed()) })).toMatchObject({ logged_in: true, relogin_required: false });
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'relogin_required'").first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("a stop that cannot go out because the login does not renew names the robot's own button, also before the next renewal", async () => {
    const down = fakeXiaomi(new Set(["st-new"]), { serviceLoginError: { status: 500, code: 1 } });
    const up = fakeXiaomi(new Set(["st-new"]));
    for (const [cloud, t] of [[down, 5_000_000], [up, 5_060_000]] as const) {
      const client = new CloudClient(env.DB, seed(), { fetch: cloud.fetchFn, now: () => t });
      await expect(runCommand(env.DB, mcpDeps(client, new Clock(t)), "stop")).rejects.toThrow("use the button on the robot");
    }
  });

  it("asks for a new QR login when the account server sends a security-check or captcha link", async () => {
    for (const json of [
      '{"code":0,"captchaUrl":null,"notificationUrl":"https://account.xiaomi.com/identity/authStart?sid=xiaomiio"}',
      '{"code":87001,"captchaUrl":"/pass/getCode?icodeType=login","notificationUrl":null}',
    ]) {
      await resetDb();
      const { fetchFn } = fakeXiaomi(new Set(), { serviceLoginRaw: { status: 200, json } });
      const err = await new CloudClient(env.DB, seed(), { fetch: fetchFn, now: () => 5_000_000 }).getProps([{ siid: 2, piid: 2 }]).catch((e) => e);
      expect(err).toBeInstanceOf(ReloginRequired);
    }
  });

  it("keeps 'new QR login needed' through a temporary error on the 6-hourly retry", async () => {
    const refused = fakeXiaomi(new Set(), { passTokenOk: false });
    await new CloudClient(env.DB, seed(), { fetch: refused.fetchFn, now: () => 5_000_000 }).getProps([{ siid: 2, piid: 2 }]).catch(() => null);
    const down = fakeXiaomi(new Set(), { serviceLoginError: { status: 502, code: 1 } });
    const later = 5_000_000 + 7 * 3_600_000;
    await new CloudClient(env.DB, seed(), { fetch: down.fetchFn, now: () => later }).getProps([{ siid: 2, piid: 2 }]).catch(() => null);
    expect(await sessionHealth({ DB: env.DB, XIAOMI_SESSION: JSON.stringify(seed()) })).toMatchObject({ logged_in: false, relogin_required: true });
  });

  it("an older seed (a Worker version with the previous secret) never overwrites a newer login", async () => {
    const newer = seed({ issuedAt: 2000, vaultKey: "other", session: { ...SESSION, serviceToken: "st-fresh" } });
    const fresh = fakeXiaomi(new Set(["st-fresh"]));
    await new CloudClient(env.DB, newer, { fetch: fresh.fetchFn, now: () => 1 }).getProps([{ siid: 2, piid: 2 }]);
    const before = await env.DB.prepare("SELECT value FROM settings WHERE key = 'session'").first<{ value: string }>();
    const old = fakeXiaomi(new Set(["st-old"]));
    await new CloudClient(env.DB, seed(), { fetch: old.fetchFn, now: () => 2 }).getProps([{ siid: 2, piid: 2 }]);
    const expired = fakeXiaomi(new Set());
    await expect(new CloudClient(env.DB, seed(), { fetch: expired.fetchFn, now: () => 3 }).getProps([{ siid: 2, piid: 2 }])).rejects.toThrow("newer Xiaomi login");
    expect(expired.hits.filter((h) => h.url.includes("serviceLogin"))).toHaveLength(0);
    const after = await env.DB.prepare("SELECT value FROM settings WHERE key = 'session'").first<{ value: string }>();
    expect(after!.value).toBe(before!.value);
  });

  it("explains a damaged secret", async () => {
    expect(readSeed('{"version":1,"issuedAt":1').error).toContain("not JSON");
    expect(readSeed(undefined)).toEqual({ seed: null, error: null });
    expect((await sessionHealth({ DB: env.DB, XIAOMI_SESSION: "{oops" })).detail).toContain("damaged");
  });

  it("a newer seed (new QR login) replaces the stored session", async () => {
    const first = fakeXiaomi(new Set(["st-new"]));
    await new CloudClient(env.DB, seed(), { fetch: first.fetchFn, now: () => 1 }).getProps([{ siid: 2, piid: 2 }]);
    const fresh = fakeXiaomi(new Set(["st-fresh"]));
    const newer = seed({ issuedAt: 2000, vaultKey: "other", session: { ...SESSION, serviceToken: "st-fresh" } });
    await new CloudClient(env.DB, newer, { fetch: fresh.fetchFn, now: () => 2 }).getProps([{ siid: 2, piid: 2 }]);
    expect(fresh.hits).toHaveLength(1);
    expect(fresh.hits[0]!.cookie).toContain("serviceToken=st-fresh");
  });

  it("parses only complete seeds", () => {
    expect(parseSeed(JSON.stringify(seed()))?.did).toBe("123456789");
    expect(parseSeed(JSON.stringify({ ...seed(), session: { ...SESSION, region: "xx" } }))).toBeNull();
    expect(parseSeed("not json")).toBeNull();
    expect(parseSeed(undefined)).toBeNull();
  });
});
