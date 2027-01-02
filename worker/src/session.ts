// The Xiaomi session, and the two ways to the robot: CloudClient goes through Xiaomi's cloud, HomeClient straight
// to the robot in the home network (only when the program runs at home, see local/robot.ts).
//
// The local login script puts the first session into the XIAOMI_SESSION secret ("seed").
// The Worker copies it into D1, encrypted with AES-GCM under a key derived from the seed's
// random vaultKey, and keeps the renewed credentials there. A newer seed (a new QR login)
// replaces whatever D1 holds; an older one (a Worker version still running with the previous
// secret) never overwrites a newer login.
import { APP_ID } from "./name.ts";
import { addEvent, deleteSetting, forgetRobot, getSetting, putSetting } from "./store.ts";
import {
  ACCOUNT_TIMEOUT_MS,
  AuthError,
  b64,
  type CloudAnswer,
  CloudError,
  type FetchFn,
  fetchFailure,
  miotRequest,
  REGIONS,
  type Region,
  ReloginRequired,
  RenewIncomplete,
  renewSession,
  type Session,
  unb64,
  utf8,
} from "./xiaomi.ts";

export type Seed = { version: 1; issuedAt: number; vaultKey: string; did: string; model: string; session: Session };

/** `did`: the robot of that login. */
export type StoredSession = { seedIssuedAt: number; did?: string; iv: string; ct: string };

export type RenewState = {
  lastAttemptMs: number;
  lastOkMs: number | null;
  lastError: string | null;
  reloginRequired: boolean;
  /** Renewals in a row whose fresh credentials the API refused; grows the back-off. Missing in older rows. */
  freshRefused?: number;
};

/** No renewal attempt sooner than this after the previous one, whatever its outcome (Xiaomi dislikes repeated logins). */
const RENEW_BACKOFF_MS = 10 * 60_000;
/** After the passToken was refused, try it again only this often. */
const RELOGIN_RETRY_MS = 6 * 3_600_000;

/** Wait before the next renewal: 10 min, then 1 h, then 6 h while the API keeps refusing fresh credentials. */
function renewBackoffMs(state: RenewState): number {
  const refused = state.freshRefused ?? 0;
  return refused >= 3 ? RELOGIN_RETRY_MS : refused === 2 ? 3_600_000 : RENEW_BACKOFF_MS;
}

const FRESH_RENEW: RenewState = { lastAttemptMs: 0, lastOkMs: null, lastError: null, reloginRequired: false, freshRefused: 0 };

/** Reads the XIAOMI_SESSION secret; `error` says what is wrong with a secret that exists but cannot be used. */
export function readSeed(raw: string | undefined): { seed: Seed | null; error: string | null } {
  if (!raw || !raw.trim()) return { seed: null, error: null };
  let j: Partial<Seed>;
  try {
    j = JSON.parse(raw) as Partial<Seed>;
  } catch {
    return { seed: null, error: "it is not JSON (maybe it was cut off when it was copied)" };
  }
  const s = j?.session;
  if (j?.version !== 1) return { seed: null, error: "unknown version" };
  if (typeof j.issuedAt !== "number" || !j.vaultKey || !j.did) return { seed: null, error: "issuedAt, vaultKey or did is missing" };
  if (!s || !s.userId || !s.passToken || !s.ssecurity || !s.serviceToken || !s.deviceId || !s.userAgent) {
    return { seed: null, error: "the login data is incomplete" };
  }
  if (!REGIONS.includes(s.region as Region)) return { seed: null, error: `unknown region "${s.region}"` };
  return { seed: { version: 1, issuedAt: j.issuedAt, vaultKey: j.vaultKey, did: String(j.did), model: j.model ?? "", session: s }, error: null };
}

export function parseSeed(raw: string | undefined): Seed | null {
  return readSeed(raw).seed;
}

async function aesKey(seed: Seed): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest("SHA-256", utf8(`${APP_ID}:${seed.vaultKey}`));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function seal(seed: Seed, session: Session): Promise<StoredSession> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(seed), utf8(JSON.stringify(session)));
  return { seedIssuedAt: seed.issuedAt, did: seed.did, iv: b64(iv), ct: b64(new Uint8Array(ct)) };
}

async function open(seed: Seed, stored: StoredSession): Promise<Session> {
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(stored.iv) }, await aesKey(seed), unb64(stored.ct));
  return JSON.parse(new TextDecoder().decode(plain)) as Session;
}

/**
 * The current session: from D1 if it belongs to this seed, otherwise the seed itself.
 * `stale` means D1 holds a newer login than this seed: use the seed read-only, write nothing.
 */
export async function loadSession(db: D1Database, seed: Seed, now: number): Promise<{ session: Session; stale: boolean }> {
  const stored = await getSetting(db, "session");
  if (stored && stored.seedIssuedAt > seed.issuedAt) {
    // What is saved belongs to the other robot: it must not be mixed with this one.
    if (stored.did !== undefined && stored.did !== seed.did) throw new CloudError("There is a newer Xiaomi login with another robot, but this version of the Worker still works with the old one. Try again in a minute.");
    return { session: seed.session, stale: true };
  }
  if (stored && stored.seedIssuedAt === seed.issuedAt) {
    let session: Session | null = null;
    try {
      session = await open(seed, stored);
    } catch {
      // Unreadable (wrong key): fall back to the seed below.
    }
    if (session) {
      if (stored.did === undefined) {
        // A row of an older version. One statement, so credentials renewed meanwhile are not overwritten.
        await db
          .prepare("UPDATE settings SET value = json_set(value, '$.did', ?) WHERE key = 'session' AND json_extract(value, '$.seedIssuedAt') = ? AND json_extract(value, '$.did') IS NULL")
          .bind(seed.did, seed.issuedAt)
          .run();
      }
      return { session, stale: false };
    }
  }
  // Before the session row is written: a run cut off here repeats this next time.
  if (stored && stored.did !== seed.did) await forgetRobot(db, now);
  await putSetting(db, "session", await seal(seed, seed.session), now);
  await putSetting(db, "renew", FRESH_RENEW, now);
  if (stored) await addEvent(db, now, "session", "The program took over a new Xiaomi login (a new QR login).");
  return { session: seed.session, stale: false };
}

async function saveSession(db: D1Database, seed: Seed, session: Session, now: number): Promise<void> {
  await putSetting(db, "session", await seal(seed, session), now);
}

/**
 * Claims the right to renew: a compare-and-set on the "renew" row, so two runs that hit an
 * expired token at the same moment do not both log in.
 */
async function claimRenewal(db: D1Database, state: RenewState, now: number): Promise<boolean> {
  const before = await db.prepare("SELECT value FROM settings WHERE key = 'renew'").first<{ value: string }>();
  const next = JSON.stringify({ ...state, lastAttemptMs: now } satisfies RenewState);
  if (!before) {
    const r = await db.prepare("INSERT OR IGNORE INTO settings (key, value, updated_ms) VALUES ('renew', ?, ?)").bind(next, now).run();
    return (r.meta.changes ?? 0) > 0;
  }
  if ((JSON.parse(before.value) as RenewState).lastAttemptMs !== state.lastAttemptMs) return false;
  const r = await db
    .prepare("UPDATE settings SET value = ?, updated_ms = ? WHERE key = 'renew' AND value = ?")
    .bind(next, now, before.value)
    .run();
  return (r.meta.changes ?? 0) > 0;
}

// ---- MIoT client ----

export type PropRef = { siid: number; piid: number };
export type PropValue = PropRef & { code: number; value?: unknown };
export type PropSet = PropRef & { value: unknown };
export type ActionResult = { code: number; out?: unknown[] };

/** `modifiedMs`: when the file was written, if the storage says so. */
export type Download = { bytes: Uint8Array; modifiedMs: number | null };

export interface MiotClient {
  readonly did: string;
  readonly model: string;
  /** Talks to the robot itself, not through Xiaomi's cloud. */
  readonly direct?: boolean;
  /** Called before the saved state is read: after a login with another robot, the old robot's state is dropped here. */
  prepare?(): Promise<void>;
  getProps(props: PropRef[]): Promise<PropValue[]>;
  setProps(props: PropSet[]): Promise<PropValue[]>;
  action(siid: number, aiid: number, input: unknown[]): Promise<ActionResult>;
  /** Any signed API call; `path` excludes "/app". */
  call(path: string, body: unknown): Promise<CloudAnswer>;
  /** Plain GET of a temporary file URL handed out by the cloud (the map). */
  download(url: string): Promise<Download>;
}

/** Codes of Xiaomi's cloud that this program gives a meaning to. The direct way to the robot uses them too. */
export const MIOT = {
  offline: -704042011,
  /** The robot did not confirm in time; it may have done it all the same (seen live with a counter reset). */
  unconfirmed: -704083036,
  noProperty: -704040003,
  noAction: -704040005,
  unreadable: -704030013,
  readOnly: -704030023,
  wrongValue: -704220043,
  wrongInput: -704220035,
  /** Not a code of the cloud: a stop came before this command left this computer (local/robot.ts). */
  overtaken: -1_000_000_001,
} as const;

const MIOT_ERRORS: Record<number, string> = {
  [MIOT.offline]: "the robot is offline",
  [MIOT.unconfirmed]: "the robot did not confirm it in time, but it may have done it all the same",
  [-704053100]: "the robot cannot do this now",
  [MIOT.wrongInput]: "wrong parameters of the command",
  [MIOT.wrongValue]: "the robot does not take this value",
  [MIOT.noAction]: "there is no such command",
  [MIOT.noProperty]: "the robot does not have this",
  [MIOT.unreadable]: "this value cannot be read",
  [MIOT.readOnly]: "this value cannot be changed",
  [-706012015]: "an error while running the command",
  [MIOT.overtaken]: "it was not sent, because a stop came first",
};

export function miotErrorText(code: number): string {
  return MIOT_ERRORS[code] ?? `code ${code}`;
}

/** MIoT per-item codes: 0 is OK, 1 means "accepted, applying". */
export function itemOk(code: number): boolean {
  return code === 0 || code === 1;
}

/** `timeoutMs` replaces every Xiaomi timeout (API 15 s, account and map download 20 s); for tests. */
export type ClientDeps = { fetch: FetchFn; now: () => number; timeoutMs?: number };

export class CloudClient implements MiotClient {
  readonly did: string;
  readonly model: string;
  private session: Session | null = null;
  private stale = false;
  /** Whether this client already checked the renew row for a refusal count to clear. */
  private acceptedNoted = false;
  private readonly db: D1Database;
  private readonly seed: Seed;
  private readonly deps: ClientDeps;

  constructor(db: D1Database, seed: Seed, deps: ClientDeps) {
    this.db = db;
    this.seed = seed;
    this.deps = deps;
    this.did = seed.did;
    this.model = seed.model;
  }

  private async current(): Promise<Session> {
    if (!this.session) {
      const loaded = await loadSession(this.db, this.seed, this.deps.now());
      this.session = loaded.session;
      this.stale = loaded.stale;
    }
    return this.session;
  }

  async prepare(): Promise<void> {
    await this.current();
  }

  async call(path: string, body: unknown): Promise<CloudAnswer> {
    const s = await this.current();
    const opts = { fetch: this.deps.fetch, now: this.deps.now, timeoutMs: this.deps.timeoutMs };
    let json: CloudAnswer;
    try {
      json = await miotRequest(s, path, body, opts);
    } catch (e) {
      if (!(e instanceof AuthError)) throw e;
      if (this.stale) throw new CloudError("There is a newer Xiaomi login, but this version of the Worker still works with the old one. Try again in a minute.");
      this.session = await this.renew(s);
      try {
        json = await miotRequest(this.session, path, body, opts);
      } catch (e2) {
        if (!(e2 instanceof AuthError)) throw e2;
        // Fresh credentials refused: record it so later renewals back off further and the status tool shows it.
        const now = this.deps.now();
        const state = (await getSetting(this.db, "renew")) ?? FRESH_RENEW;
        const message = "the Xiaomi cloud does not accept the login that was just renewed";
        const next: RenewState = { ...state, lastError: message, freshRefused: (state.freshRefused ?? 0) + 1 };
        await putSetting(this.db, "renew", next, now);
        throw new CloudError(`${message} (${e2.message})`);
      }
    }
    // The cloud has answered, and the robot may have obeyed already: an error here must not look like one of the command.
    await this.noteAccepted().catch(() => {});
    return json;
  }

  /** The API accepted the credentials: clear a refusal count (one D1 read per client, a write only when needed). */
  private async noteAccepted(): Promise<void> {
    if (this.acceptedNoted || this.stale) return;
    this.acceptedNoted = true;
    const row = await this.db.prepare("SELECT value FROM settings WHERE key = 'renew'").first<{ value: string }>();
    if (!row) return;
    const state = JSON.parse(row.value) as RenewState;
    if (!state.freshRefused) return;
    // Compare-and-set, so a renewal claimed meanwhile by another run is not overwritten.
    const next = JSON.stringify({ ...state, freshRefused: 0, lastError: null } satisfies RenewState);
    await this.db
      .prepare("UPDATE settings SET value = ?, updated_ms = ? WHERE key = 'renew' AND value = ?")
      .bind(next, this.deps.now(), row.value)
      .run();
  }

  /** Swaps the passToken for new credentials, at most once per back-off period. */
  private async renew(current: Session): Promise<Session> {
    const db = this.db;
    const now = this.deps.now();
    // Another run may have renewed already: use its credentials instead of renewing again.
    const latest = await loadSession(db, this.seed, now);
    if (latest.stale) throw new CloudError("There is a newer Xiaomi login; this version of the Worker is out of date.");
    if (latest.session.serviceToken !== current.serviceToken) return latest.session;

    const state = (await getSetting(db, "renew")) ?? FRESH_RENEW;
    if (state.reloginRequired && now - state.lastAttemptMs < RELOGIN_RETRY_MS) {
      throw new ReloginRequired(state.lastError ?? "passToken refused");
    }
    const backoff = renewBackoffMs(state);
    if (state.lastAttemptMs > 0 && now - state.lastAttemptMs < backoff) {
      const why = state.lastError ?? "a renewal was tried just now";
      const minutes = Math.ceil((backoff - (now - state.lastAttemptMs)) / 60_000);
      throw new CloudError(`The renewal of the Xiaomi login is postponed (${why}); the next try is in about ${minutes} min.`);
    }
    if (!(await claimRenewal(db, state, now))) {
      throw new CloudError("Another request is renewing the Xiaomi login right now; try again in a minute.");
    }
    try {
      const renewed = await renewSession(current, this.deps.fetch, this.deps.timeoutMs);
      await saveSession(db, this.seed, renewed, now);
      // freshRefused is kept: only an API call that accepts the new credentials clears it.
      const ok: RenewState = { lastAttemptMs: now, lastOkMs: now, lastError: null, reloginRequired: false, freshRefused: state.freshRefused ?? 0 };
      await putSetting(db, "renew", ok, now);
      return renewed;
    } catch (e) {
      // Another run may have succeeded meanwhile: then its credentials win and nothing is marked failed.
      const again = await loadSession(db, this.seed, now);
      if (!again.stale && again.session.serviceToken !== current.serviceToken) return again.session;
      if (e instanceof RenewIncomplete && e.passToken !== current.passToken) {
        // The passToken was accepted and rotated; keep the new one even though the rest failed.
        await saveSession(db, this.seed, { ...current, passToken: e.passToken }, now);
      }
      const relogin = e instanceof ReloginRequired;
      const next: RenewState = {
        ...state,
        lastAttemptMs: now,
        lastError: (e as Error).message,
        reloginRequired: relogin || state.reloginRequired,
      };
      await putSetting(db, "renew", next, now);
      if (relogin && !state.reloginRequired) {
        await addEvent(db, now, "relogin_required", `Xiaomi no longer accepts the saved login. A new QR login is needed: ${LOGIN_COMMANDS}.`, { alert: "login" });
      }
      throw e;
    }
  }

  async getProps(props: PropRef[]): Promise<PropValue[]> {
    const json = await this.call("/miotspec/prop/get", { params: props.map((p) => ({ did: this.did, ...p })) });
    if (json.code !== 0) throw new CloudError(`The Xiaomi cloud refused: ${json.message ?? json.code}`);
    return (json.result ?? []) as PropValue[];
  }

  async setProps(props: PropSet[]): Promise<PropValue[]> {
    const json = await this.call("/miotspec/prop/set", { params: props.map((p) => ({ did: this.did, ...p })) });
    if (json.code !== 0) throw new CloudError(`The Xiaomi cloud refused: ${json.message ?? json.code}`);
    return (json.result ?? []) as PropValue[];
  }

  async action(siid: number, aiid: number, input: unknown[]): Promise<ActionResult> {
    const json = await this.call("/miotspec/action", { params: { did: this.did, siid, aiid, in: input } });
    if (json.code !== 0) throw new CloudError(`The Xiaomi cloud refused: ${json.message ?? json.code}`);
    const r = (json.result ?? {}) as { code?: number; out?: unknown[] };
    return { code: Number(r.code ?? 0), out: r.out };
  }

  async download(url: string): Promise<Download> {
    const timeoutMs = this.deps.timeoutMs ?? ACCOUNT_TIMEOUT_MS;
    try {
      const res = await this.deps.fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new CloudError(`The map file could not be downloaded (HTTP ${res.status}).`);
      return { bytes: new Uint8Array(await res.arrayBuffer()), modifiedMs: Date.parse(res.headers.get("Last-Modified") ?? "") || null };
    } catch (e) {
      if (e instanceof CloudError) throw e;
      throw fetchFailure("Xiaomi map storage", e, timeoutMs);
    }
  }
}

// ---- straight to the robot, at home ----

/** What HomeClient asks through the binding ROBOT, and what local/robot.ts answers. */
export type RobotCall = { do: "get"; props: PropRef[] } | { do: "set"; props: PropSet[] } | { do: "action"; siid: number; aiid: number; input: unknown[] };
export type RobotReply = { ok: true; value: PropValue[] | ActionResult } | { ok: false; error: string; /** The saved key may be an old one. */ key?: boolean };

/** The robot is in the home network, but does not answer what it is asked. */
export class RobotSilent extends Error {
  readonly key: boolean;
  constructor(message: string, key: boolean) {
    super(message);
    this.key = key;
  }
}

/** The robot of the direct way, as local/server.ts writes it into HOME_ROBOT. The robot's key is not in it. */
export type HomeRobot = { did: string; model: string; issuedAt: number };
type HomeEnv = { XIAOMI_SESSION?: string; HOME_ROBOT?: string; ROBOT?: { fetch: FetchFn } };

const NO_CLOUD = "This program works without the Xiaomi cloud, and the map comes only from there.";

/**
 * Commands and states go straight to the robot; only the map still comes from the cloud, if there is a login.
 * The program never changes over to the cloud by itself: a command that the robot has got but not confirmed
 * would be sent a second time.
 */
export class HomeClient implements MiotClient {
  readonly direct = true;
  readonly did: string;
  readonly model: string;
  private readonly db: D1Database;
  private readonly robot: HomeRobot;
  private readonly send: FetchFn;
  private readonly cloud: CloudClient | null;

  constructor(db: D1Database, robot: HomeRobot, send: FetchFn, cloud: CloudClient | null) {
    this.db = db;
    this.robot = robot;
    this.send = send;
    this.cloud = cloud;
    this.did = robot.did;
    this.model = robot.model;
  }

  async prepare(): Promise<void> {
    if (this.cloud) return this.cloud.prepare();
    // The same row as with a login, but empty. It tells which robot it was. (Old copies of a login may stay in the
    // files of the database; scripts/connection.ts throws away the key that opens them.)
    const { did, issuedAt } = this.robot;
    const now = Date.now();
    const stored = await getSetting(this.db, "session");
    if (stored?.seedIssuedAt === issuedAt && stored.did === did && !stored.ct) return;
    if (stored && stored.did !== did) await forgetRobot(this.db, now);
    await putSetting(this.db, "session", { seedIssuedAt: issuedAt, did, iv: "", ct: "" }, now);
    await deleteSetting(this.db, "renew");
  }

  private async ask<T>(call: RobotCall): Promise<T> {
    const res = await this.send("http://robot/", { method: "POST", body: JSON.stringify(call) });
    if (!res.ok) throw new Error("The part of the program that talks to the robot did not answer.");
    const reply = (await res.json()) as RobotReply;
    if (!reply.ok) throw new RobotSilent(reply.error, !!reply.key);
    return reply.value as T;
  }

  getProps(props: PropRef[]): Promise<PropValue[]> {
    return this.ask({ do: "get", props });
  }

  setProps(props: PropSet[]): Promise<PropValue[]> {
    return this.ask({ do: "set", props });
  }

  action(siid: number, aiid: number, input: unknown[]): Promise<ActionResult> {
    return this.ask({ do: "action", siid, aiid, input });
  }

  async call(path: string, body: unknown): Promise<CloudAnswer> {
    if (!this.cloud) throw new Error(NO_CLOUD);
    return this.cloud.call(path, body);
  }

  async download(url: string): Promise<Download> {
    if (!this.cloud) throw new Error(NO_CLOUD);
    return this.cloud.download(url);
  }
}

/** How the program reaches the robot. direct: only the map comes through the cloud; direct_only: nothing does. */
export type Way = "cloud" | "direct" | "direct_only";
export const wayOf = (env: HomeEnv): Way => (!env.ROBOT || !env.HOME_ROBOT ? "cloud" : env.XIAOMI_SESSION ? "direct" : "direct_only");

/** The real client for this Worker, or why there is none. */
export function clientFromEnv(env: { DB: D1Database } & HomeEnv): { client: CloudClient | HomeClient | null; seedError: string | null } {
  const { seed, error } = readSeed(env.XIAOMI_SESSION);
  const cloud = seed ? new CloudClient(env.DB, seed, { fetch: (input, init) => fetch(input, init), now: () => Date.now() }) : null;
  if (wayOf(env) === "cloud") return { client: cloud, seedError: error };
  return { client: new HomeClient(env.DB, JSON.parse(env.HOME_ROBOT!) as HomeRobot, (input, init) => env.ROBOT!.fetch(input, init), cloud), seedError: null };
}

/** For the status tool: what we know about the login, without any secret value. */
export async function sessionHealth(env: { DB: D1Database } & HomeEnv): Promise<Record<string, unknown>> {
  const way = wayOf(env);
  if (way === "direct_only") return { needed: false, detail: "The program talks to the robot directly in the home network and keeps no Xiaomi login. So there is no map." };
  const login = await cloudLogin(env.DB, env.XIAOMI_SESSION);
  return way === "cloud" ? login : { ...login, used_for: "only the map: the program talks to the robot directly in the home network, also when this login has expired" };
}

/** For the texts that ask for a login: the program does not know how it was started. */
export const LOGIN_COMMANDS =
  "`npm run login`, with Docker `docker exec -it robovacuum-assistant npm run login`, for a program on Cloudflare `npm run login -- --upload`";

export const damagedLogin = (error: string) =>
  `The saved Xiaomi login (XIAOMI_SESSION) is damaged: ${error}. Sign in again: ${LOGIN_COMMANDS}.`;

async function cloudLogin(db: D1Database, raw: string | undefined): Promise<Record<string, unknown>> {
  const { seed, error } = readSeed(raw);
  if (error) return { logged_in: false, detail: damagedLogin(error) };
  if (!seed) return { logged_in: false, detail: "The Xiaomi login is not set up yet (there is no secret XIAOMI_SESSION)." };
  const renew = await getSetting(db, "renew");
  return {
    logged_in: !renew?.reloginRequired,
    region: seed.session.region,
    login_date: new Date(seed.issuedAt).toISOString().slice(0, 10),
    last_renewal_ok: renew?.lastOkMs ? new Date(renew.lastOkMs).toISOString() : null,
    last_renewal_error: renew?.lastError ?? null,
    relogin_required: renew?.reloginRequired ?? false,
  };
}
