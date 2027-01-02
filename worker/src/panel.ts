// The web panel's side of the Worker. The page itself is static (public/); it calls:
//
//   POST /login, /logout    the owner's password -> a session cookie (panel-session.ts)
//   POST /login/start       the address of GitHub's or Google's sign-in; it ends at /callback or /callback/google
//   GET  /api/state         robot, automation, latest events
//   GET  /api/rooms, /api/parts, /api/map
//   POST /api/clean, /api/command, /api/reset, /api/auto
//
// Answers carry codes and numbers; the page puts them into words in its own language. `detail` is the
// Worker's text, in English. A command goes through the same functions as Claude's tools (actions.ts).
import { z } from "zod";
import { COMMANDS, type Command, defaultDeps, type Deps, MODES, need, resetPart, runCommand, saveAutoDry, startCleaning, SUCTIONS, WATER_LEVELS } from "./actions.ts";
import { readBodyLimited } from "./auth.ts";
import { burstRefused } from "./limits.ts";
import { fetchMapView } from "./map.ts";
import { hasAction, isUnfamiliar, type Profile, profileOf, SLEEPING } from "./models.ts";
import { APP_VERSION } from "./name.ts";
import { endSession, isSafeAddress, newSession, passwordSession, readSession, startSignIn, waysOn } from "./panel-session.ts";
import { passwordMatches, passwordOn } from "./password.ts";
import { lastRooms, listRooms } from "./rooms.ts";
import { getConfig, nextCheck, unconfirmedChangeMs } from "./schedule.ts";
import { RobotSilent, sessionHealth, wayOf } from "./session.ts";
import { getSetting, recentEvents, startWaits } from "./store.ts";
import { homeZone } from "./time.ts";
import {
  A,
  BUSY,
  CLEANING,
  CONSUMABLE_IDS,
  CONSUMABLES,
  DEFAULT_WATER_CODES,
  DOCKED_IDLE,
  hasCarpets,
  isIn,
  OfflineError,
  readConsumables,
  readState,
  type RobotState,
} from "./vacuum.ts";

type Env = Cloudflare.Env;

const PATHS = ["/login", "/login/start", "/logout", "/api/state", "/api/rooms", "/api/parts", "/api/map", "/api/clean", "/api/command", "/api/reset", "/api/auto"];
export const isPanelPath = (pathname: string) => pathname.startsWith("/api/") || PATHS.includes(pathname);

const MAX_BODY_BYTES = 4096;

function json(value: unknown, status = 200, cookie?: string): Response {
  const headers = new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  if (cookie) headers.append("Set-Cookie", cookie);
  return Response.json(value, { status, headers });
}

const refused = (status: number, code: string) => json({ ok: false, code }, status);

const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

const keys = <T extends string>(o: Record<T, unknown>) => Object.keys(o) as [T, ...T[]];

const BODY = {
  "/login": z.strictObject({ password: z.string().max(500) }),
  "/login/start": z.strictObject({ with: z.enum(["github", "google"]) }),
  "/logout": z.strictObject({}),
  "/api/clean": z.strictObject({
    mode: z.enum(keys(MODES)),
    /** Ids from /api/rooms, and the map they belong to; empty = the whole home. */
    rooms: z.array(z.number().int().positive()).max(50).default([]),
    mapUid: z.string().max(100).nullable().default(null),
    suction: z.enum(keys(SUCTIONS)).optional(),
    water: z.enum(keys(WATER_LEVELS)).optional(),
    passes: z.number().int().min(1).max(3).optional(),
    carpets: z.enum(["avoid"]).optional(),
  }),
  "/api/command": z.strictObject({ command: z.enum(COMMANDS) }),
  "/api/reset": z.strictObject({ part: z.enum(CONSUMABLE_IDS) }),
  /** At least one of the fields; the others keep their values. `times` or `days` also confirm the times (saveAutoDry). */
  "/api/auto": z
    .strictObject({
      enabled: z.boolean(),
      times: z.array(z.string().max(10)).max(6),
      days: z.array(z.enum(DAYS)).max(7),
      trigger: z.enum(["missed", "water"]),
      wait_minutes: z.number().int().min(5).max(60),
    })
    .partial()
    .refine((body) => Object.keys(body).length > 0),
};
type PostPath = keyof typeof BODY;

/**
 * Why a POST is not taken, or null. The cookie is SameSite=Strict already; this also holds for a browser
 * that ignores it, and for /login, which needs no cookie.
 */
function foreign(request: Request, url: URL): string | null {
  if (request.headers.get("Origin") !== url.origin) return "origin";
  return /^application\/json\b/i.test(request.headers.get("Content-Type") ?? "") ? null : "type";
}

/** Replaced by the demo (demo/worker.ts), which has a simulated robot. */
let makeDeps: (env: Env) => Deps = defaultDeps;
export function usePanelDeps(make: typeof makeDeps): void {
  makeDeps = make;
}

export async function handlePanel(request: Request, env: Env, deps: Deps = makeDeps(env)): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const post = Object.hasOwn(BODY, path);
  if (!PATHS.includes(path)) return refused(404, "not_found");
  if (request.method !== (post ? "POST" : "GET")) return refused(405, "method");
  if (!isSafeAddress(url)) return refused(403, "https");

  if (post) {
    const why = foreign(request, url);
    if (why) return refused(403, why);
  }
  const now = Date.now();
  const session = await readSession(request, env, now);
  const signingIn = path === "/login" || path === "/login/start";
  if (!signingIn && !session) {
    const ways = waysOn(env);
    // The page shows only the ways that are on.
    return json({ ok: false, code: Object.values(ways).some(Boolean) ? "sign_in" : "password_off", ways }, 401);
  }
  const renewed = session?.renew ? await newSession(request, session.signer, now) : undefined;

  if (!post) {
    try {
      const read = { "/api/state": state, "/api/rooms": rooms, "/api/parts": parts, "/api/map": map }[path]!;
      const value = await read(env, deps);
      return json(value, 200, renewed);
    } catch (e) {
      return json({ ok: false, code: e instanceof OfflineError ? "offline" : "error", detail: (e as Error).message }, 200, renewed);
    }
  }

  if (path === "/login" && !passwordOn(env)) return refused(403, "password_off");
  if (signingIn && (await burstRefused(request, env, path))) return refused(429, "too_many");
  const raw = await readBodyLimited(request, MAX_BODY_BYTES);
  if (!raw) return refused(413, "too_large");
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return refused(400, "bad_request");
  }
  const parsed = BODY[path as PostPath].safeParse(value);
  if (!parsed.success) return refused(400, "bad_request");
  const body = parsed.data as never;

  if (path === "/login") {
    const { password } = body as { password: string };
    return (await passwordMatches(password, env)) ? json({ ok: true }, 200, await passwordSession(request, env, now)) : refused(403, "wrong_password");
  }
  if (path === "/login/start") {
    const start = await startSignIn(request, env, (body as { with: "github" | "google" }).with, now);
    return start ? json({ ok: true, url: start.url }, 200, start.cookie) : refused(403, "way_off");
  }
  if (path === "/logout") return json({ ok: true, ways: waysOn(env) }, 200, endSession(request));
  try {
    return json(await command(path as PostPath, body, env, deps), 200, renewed);
  } catch (e) {
    return json({ ok: false, code: e instanceof OfflineError ? "offline" : "error", detail: (e as Error).message }, 200, renewed);
  }
}

async function command(path: PostPath, body: never, env: Env, deps: Deps): Promise<unknown> {
  if (path === "/api/clean") {
    const { rooms: ids, mapUid, ...rest } = body as z.infer<(typeof BODY)["/api/clean"]>;
    const r = await startCleaning(env.DB, deps, { ...rest, roomIds: { ids, mapUid } });
    return { ok: r.result === "started" || r.result === "accepted", code: r.result, detail: r.detail, notApplied: r.not_applied ?? [], wrongMode: r.wrongMode, stoppedByHand: r.stoppedByHand, gone: r.gone };
  }
  if (path === "/api/command") {
    const { command: c } = body as { command: Command };
    const r = await runCommand(env.DB, deps, c);
    // The rest is there only after stop, pause and dock: what the robot showed then.
    return { ...r, code: r.ok ? "accepted" : r.unconfirmed ? "unconfirmed" : r.obeyed === false ? "not_obeyed" : "refused" };
  }
  if (path === "/api/reset") {
    const r = await resetPart(env.DB, deps, (body as z.infer<(typeof BODY)["/api/reset"]>).part);
    return { ok: r.ok, code: r.result, detail: r.detail };
  }
  await saveAutoDry(env.DB, deps, body as z.infer<(typeof BODY)["/api/auto"]>);
  return { ok: true, code: "saved" };
}

/** Which buttons make sense now. Only a hint for the page: the commands check the robot again themselves. */
function can(s: RobotState, p: Profile, waits: boolean) {
  const is = (list: readonly number[]) => isIn(s.status, list);
  const cleaning = is(CLEANING);
  // An idle robot, and one in error 15 with nothing but no-water faults, may be on its dock; the command finds out.
  const maybeDocked = s.status === 15 && s.faults.length > 0 && s.faults.every((f) => DEFAULT_WATER_CODES.includes(f));
  const docked = is(DOCKED_IDLE) || maybeDocked;
  // Also when the status did not read or is not known to this program: the robot may be driving.
  const resting = is([...DOCKED_IDLE, 11, 14]) || s.status === SLEEPING;
  return {
    start: s.status !== null && !is(BUSY) && (!isUnfamiliar(s.status) || s.status === SLEEPING),
    pause: cleaning && s.status !== 5,
    resume: s.status === 5,
    // Also cancels a start that is being checked or that the Worker would still repeat.
    stop: !resting || waits,
    // In an error the robot may stand on the floor, out of water.
    dock: s.status === 1 || (!resting && !is([6, 13, 21])),
    locate: true,
    wash_mop: docked && hasAction(p, A.washMop),
    dry_mop: docked && hasAction(p, A.dryMop),
    empty_dust: (docked || s.status === 14) && hasAction(p, A.emptyDust),
    stop_wash: is([7, 12]) && hasAction(p, A.stopWash),
    stop_dry: s.status === 14 && hasAction(p, A.stopDry),
  };
}

async function state(env: Env, deps: Deps) {
  const now = deps.now();
  const profile = deps.client ? profileOf(deps.client.model) : null;
  const way = wayOf(env);
  const relogin = (await sessionHealth(env)).relogin_required === true;
  const waits = await startWaits(env.DB, now);
  let robot: unknown = null;
  let problem: string | null = null;
  let detail: string | undefined;
  if (!deps.client) problem = "no_login";
  else if (!profile) problem = "unsupported";
  else {
    try {
      const s = await readState(await need(deps));
      robot = {
        status: isUnfamiliar(s.status) && s.status !== SLEEPING ? null : s.status,
        cleaning: isIn(s.status, CLEANING),
        battery: s.battery,
        mode: s.mode,
        suction: s.suction,
        water: s.water,
        areaM2: s.areaM2,
        minutes: s.cleaningMin,
        faults: s.faults,
        /** False: the list is the robot's last stored fault, which may be over. */
        faultsLive: !s.faultsFromLatched,
        can: can(s, profile, waits),
      };
    } catch (e) {
      problem = e instanceof OfflineError ? "offline" : e instanceof RobotSilent ? (e.key ? "robot_key" : "silent") : way !== "cloud" ? "program" : relogin ? "relogin" : "error";
      detail = (e as Error).message;
    }
  }
  const config = await getConfig(env.DB);
  const zone = homeZone(deps.tz);
  return {
    ok: true,
    version: APP_VERSION,
    now,
    /** Always a zone the browser takes. With a tzProblem it is UTC, and nothing starts by itself. */
    tz: zone.tz,
    tzProblem: zone.problem,
    tzName: zone.name,
    /** "home": the panel says that the program has to stay running. */
    place: env.RUNS_AT === "home" ? "home" : "cloud",
    /** How the program reaches the robot; with "direct_only" there is no map. */
    way,
    /** Nothing new comes from the cloud until the owner signs in again. With "direct" only the map stays away. */
    relogin,
    model: deps.client && {
      code: deps.client.model,
      name: profile?.name ?? null,
      verified: profile?.verified ?? false,
      modes: profile ? keys(MODES).filter((k) => profile.modes.includes(MODES[k]!)) : [],
      passes: profile?.passes ?? [],
      carpets: !!profile && hasCarpets(profile),
    },
    robot,
    problem,
    detail,
    waiting: {
      start: waits,
      restore: (await getSetting(env.DB, "pending_restore")) !== null,
    },
    auto: {
      enabled: config.enabled,
      times: config.times,
      days: config.days.map((d) => DAYS[d - 1]),
      trigger: config.trigger,
      waitMinutes: config.waitMinutes,
      nextCheckMs: profile && !zone.problem ? nextCheck(config, now, zone.tz) : null,
      /** The robot's own schedule changed after the times were confirmed: nothing starts by itself until times or days are saved again. */
      confirmTimes: (await unconfirmedChangeMs(env.DB, config)) !== null,
    },
    events: (await recentEvents(env.DB, 20)).map((e) => ({ atMs: e.at_ms, kind: e.kind, text: e.message })),
  };
}

async function rooms(env: Env, deps: Deps) {
  const list = await listRooms(env.DB, await need(deps), deps.now(), {});
  return { ok: true, mapUid: list.mapUid, rooms: list.rooms.map((r) => ({ id: r.id, name: r.name })) };
}

async function map(env: Env, deps: Deps) {
  const last = await lastRooms(env.DB);
  const view = await fetchMapView(env.DB, await need(deps), deps.now(), last.map((r) => r.id));
  /** Names for a page that was opened while the robot is offline: /api/rooms does not answer then. */
  return { ok: true, ...view, names: view.live ? [] : last };
}

async function parts(_env: Env, deps: Deps) {
  const left = await readConsumables(await need(deps));
  const p = profileOf(deps.client!.model)!;
  return {
    ok: true,
    parts: CONSUMABLE_IDS.filter((id) => left[id]).map((id) => ({
      id,
      percent: left[id]!.percent,
      hours: left[id]!.hours ?? null,
      reset: hasAction(p, { siid: CONSUMABLES[id].siid, aiid: 1 }),
    })),
  };
}
