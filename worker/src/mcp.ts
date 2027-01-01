// MCP server for Claude and ChatGPT: robot status, start dry or wet cleaning of the whole home or chosen
// rooms, simple commands, room names, consumables, and the "dry clean instead" automation.
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  COMMANDS,
  defaultDeps,
  type Deps,
  describeRestore,
  need,
  NO_LOGIN,
  resetPart,
  runCommand,
  saveAutoDry,
  startCleaning,
  unsupported,
} from "./actions.ts";
import { isAllowed } from "./auth.ts";
import { modelLabel, profileOf, untestedNote, unsupportedText } from "./models.ts";
import { APP_ID, APP_VERSION } from "./name.ts";
import { listRooms, setAlias } from "./rooms.ts";
import { type AutoDryConfig, DAY_NAMES, getConfig, nextCheck, unconfirmedChangeMs } from "./schedule.ts";
import { type MiotClient, sessionHealth } from "./session.ts";
import { getSetting, recentEvents, recentSlots } from "./store.ts";
import { formatLocal, type HomeZone, homeZone, timeZoneText } from "./time.ts";
import { CONSUMABLE_IDS, CONSUMABLES, describeState, missingFunctions, readConsumables, readRooms, readState, SUCTION_TEXT } from "./vacuum.ts";
import type { PendingStart } from "./watchdog.ts";

export type { Deps };
type Env = Cloudflare.Env;

function ok(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function fail(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

async function answer<T>(fn: () => Promise<T>) {
  try {
    return ok(await fn());
  } catch (e) {
    return fail(`Error: ${(e as Error).message}`);
  }
}

/** The part of the server instructions that names the robot. */
function modelInstructions(client: MiotClient | null): string {
  if (!client) return "Controls the user's Xiaomi robot vacuum. ";
  const p = profileOf(client.model);
  if (!p) return `The user's robot vacuum (model ${client.model || "unknown"}) is NOT supported: nothing is sent to it. Say so plainly. `;
  const head = `Controls the user's robot vacuum, ${p.verified ? `a ${p.name}` : modelLabel(p)}, ${client.direct ? "directly in the home network" : "through the Xiaomi cloud"}. `;
  if (p.verified) return head;
  const no = missingFunctions(p);
  return `${head}Nobody has tried this model with this program yet: say so when the user starts using it. ${no.length ? `Not in this model: ${no.join(", ")}. ` : ""}`;
}

const daysText = (days: number[]) => (days.length === 7 ? "every day" : days.map((d) => DAY_NAMES[d]).join(", "));

function describeConfig(c: AutoDryConfig, now: number, zone: HomeZone) {
  const next = zone.problem ? null : nextCheck(c, now, zone.tz);
  return {
    enabled: c.enabled,
    wet_schedule_times: c.times,
    days: daysText(c.days),
    trigger:
      c.trigger === "missed"
        ? "a dry clean if the scheduled clean did not start, whatever the reason"
        : "a dry clean only if the robot reported that there is no water",
    check_after_minutes: c.waitMinutes,
    dry_suction: c.suction ? SUCTION_TEXT[c.suction] : "as set in the robot",
    next_check: next === null ? null : formatLocal(next, zone.tz),
    note: c.times.length === 0 ? "The time of the scheduled wet clean is not set yet: say at what time it is scheduled in Mi Home (set_auto_dry)." : undefined,
  };
}

/** Why the automation starts nothing although it is on, and what to do about it; undefined when nothing is in its way. */
async function automationWarning(env: Env, deps: Deps, c: AutoDryConfig, zone: HomeZone): Promise<string | undefined> {
  const changed = unsupported(deps) ? null : await unconfirmedChangeMs(env.DB, c);
  const parts = [
    unsupported(deps) ? "The automation does not work: the robot's model is not supported." : null,
    timeZoneText(zone),
    changed === null
      ? null
      : `The schedule in the robot itself changed (or another robot was connected) on ${formatLocal(changed, zone.tz)}, and the time of the wet clean has not been confirmed since then. ` +
        "Until it is confirmed, no dry clean starts instead of a scheduled clean. Ask the user whether the time here matches the schedule in Mi Home, and call set_auto_dry " +
        "with the right time (times), or, if it is the same, without any field. A change of other settings does not confirm the time.",
  ].filter(Boolean);
  return parts.length ? parts.join(" ") : undefined;
}

/** `keep` gets the work of every tool, see handleMcp. */
export function buildServer(env: Env, deps: Deps, keep: (work: Promise<unknown>) => void = () => {}): McpServer {
  const guarded = <T>(fn: () => Promise<T>) => {
    const work = answer(fn);
    keep(work);
    return work;
  };
  const zone = homeZone(deps.tz);
  const server = new McpServer(
    { name: APP_ID, version: APP_VERSION },
    {
      instructions:
        modelInstructions(deps.client) +
        "Answer in the language the user writes or speaks in; the texts that the tools return are in English, so say them in the user's " +
        "language. Examples: 'dry clean', 'just vacuum' = mode dry (vacuum only); 'wet clean' = mode wet (vacuum and mop) unless the user " +
        "says to only mop (mop_only); 'the whole home' = no rooms; 'only the hallway' = rooms: ['hallway']; 'leave the carpets alone' = " +
        "carpets: 'avoid'. " +
        "Pass room names in the language the rooms are named in, and in the nominative if that language has cases " +
        "(in Ukrainian: 'на кухні' -> 'кухня'); the server matches them to the " +
        "robot's rooms and reports unknown or ambiguous names instead of guessing (call list_rooms to see them: they may be in another " +
        "language than the user's). " +
        "Room ids (written 'id 5') are the robot's own numbers: they do NOT match the numbers in Mi Home's default room names (such as 'Room 3'). " +
        "Never guess an id; for an unknown room ask the user, or suggest naming the rooms in Mi Home (then list_rooms with refresh) " +
        "or with name_room. " +
        "start_cleaning checks that the robot really moved: tell the user the result plainly (started, accepted but not moving yet, failed). " +
        "stop, pause and dock go out at once, and then the program looks for up to 15 seconds whether the robot obeys: with obeyed: false or null " +
        "never say that the robot has stopped. Say what the detail says, also when it names a start that was on its way. " +
        (unsupported(deps)
          ? ""
          : "A Worker also runs every 5 minutes: if the scheduled wet clean did not start (usually the water tank is empty), it starts " +
            "a dry clean of the whole home instead and later puts the mode back. set_auto_dry configures this; vacuum_status shows it. ") +
        "Keep answers short: the user often listens to them by voice.",
    },
  );

  server.registerTool(
    "vacuum_status",
    {
      title: "Vacuum status",
      description:
        "Robot state (what it is doing, battery, cleaning mode, faults such as no water), the automation settings and next check, " +
        "the Xiaomi login state and the latest events (what the Worker did on its own). Call this first.",
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
        const now = deps.now();
        let robot: unknown;
        if (!deps.client) robot = { error: NO_LOGIN };
        else {
          try {
            robot = describeState(await readState(await need(deps)));
          } catch (e) {
            robot = { error: (e as Error).message };
          }
        }
        const profile = deps.client ? profileOf(deps.client.model) : null;
        const pendingStart = await getSetting<PendingStart>(env.DB, "pending_start");
        const events = await recentEvents(env.DB, 8);
        const config = await getConfig(env.DB);
        return {
          now: formatLocal(now, zone.tz),
          time_zone: zone.tz,
          model: !deps.client
            ? undefined
            : profile
              ? {
                  name: modelLabel(profile),
                  support: profile.verified ? "tried on a real robot" : "experimental: nobody has tried it on a real robot yet",
                  note: untestedNote(profile) ?? undefined,
                  not_in_this_model: missingFunctions(profile).length ? missingFunctions(profile) : undefined,
                }
              : { name: deps.client.model, support: "not supported", note: unsupportedText(deps.client.model) },
          robot,
          automation: {
            ...describeConfig(config, now, zone),
            ...(unsupported(deps) ? { next_check: null } : {}),
            warning: await automationWarning(env, deps, config, zone),
          },
          waiting: {
            restore_after_clean: await describeRestore(env.DB),
            start_not_confirmed_yet: pendingStart && !pendingStart.ran ? pendingStart.label : null,
          },
          login: await sessionHealth(env),
          recent_events: events.map((e) => ({ at: formatLocal(e.at_ms, zone.tz), what: e.message })),
        };
      }),
  );

  server.registerTool(
    "start_cleaning",
    {
      title: "Start cleaning",
      description:
        "Starts cleaning the whole home (no rooms) or only the named rooms. mode: dry = vacuum only, wet = vacuum and mop, " +
        "mop_only, dry_then_wet. Sets the robot's mode, sends the command, then waits up to about 25 s to see the robot start " +
        "(and retries once with an alternative command). The settings it changed are put back after the clean. " +
        "result: started = the robot moves; accepted = the command was sent, but the robot does not move yet (the Worker checks again and repeats it if needed); " +
        "failed = not started; busy = the robot is busy, or another start is being sent right now: this one was not sent; " +
        "cancelled = somebody stopped the robot while this start was being checked. That is not a fault: do not start it again unless the user asks. " +
        "If the robot does not take the carpet setting, the clean is not started: tell the user why, and start without it only if they say so.",
      inputSchema: z.object({
        mode: z.enum(["dry", "wet", "mop_only", "dry_then_wet"]).default("dry"),
        rooms: z
          .array(z.string().min(1).max(60))
          .min(1)
          .max(15)
          .optional()
          .describe(
            "Room names, in the language the rooms are named in (nominative). A robot room id only as 'id 5', and only when the user named that id: " +
              "a bare number is not an id, and a room that Mi Home calls 'Room 3' is not id 3. Omit for the whole home.",
          ),
        suction: z.enum(["quiet", "normal", "strong", "max"]).optional().describe("Omit to keep the robot's setting"),
        carpets: z
          .enum(["avoid"])
          .optional()
          .describe("avoid = leave the carpets alone in this clean ('avoid the carpets'), any mode; only when the user asks for it. Not tried on a real carpet. Omit to keep the robot's setting"),
        water: z
          .enum(["low", "medium", "high"])
          .optional()
          .describe("Water for the mop in this clean; not with mode dry. Omit to keep the robot's setting"),
        passes: z.number().int().min(1).max(3).optional().describe("How many times to go over the floor ('go over it twice' = 2). Omit to keep the robot's setting"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    ({ mode, rooms, suction, carpets, water, passes }) =>
      guarded(async () => {
        const { wrongMode: _w, stoppedByHand: _s, gone: _g, ...result } = await startCleaning(env.DB, deps, { mode, rooms, suction, carpets, water, passes });
        return result;
      }),
  );

  server.registerTool(
    "vacuum_command",
    {
      title: "Vacuum command",
      description:
        "stop = stop cleaning, pause, resume, dock = go back to the dock, locate = the robot says where it is, " +
        "empty_dust = the dock empties the robot's dust bin into its bag, wash_mop / dry_mop = the dock washes or dries the mop ('wash the mop', 'dry the mop') " +
        "(these three only while the robot is on the dock), stop_wash / stop_dry = stop that (only while the dock is working). " +
        "When the robot's state does not fit, nothing is sent and the answer says why. " +
        "After stop, pause and dock the answer has obeyed: true = the robot was seen to obey, false = it was not, null = it is not known, the detail says why. " +
        "The command itself goes out at once; the answer takes 5 to 15 seconds, up to 35 when the cloud is slow. " +
        "A stop or dock that the robot seems to have missed is sent once more by the program itself: do not repeat it unasked. " +
        "stop, pause, dock and stop_wash given at or after the time of a scheduled clean also cancel the dry clean that the automation would start instead of it.",
      inputSchema: z.object({
        command: z.enum(COMMANDS),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ command }) =>
      guarded(async () => {
        const { status: _s, starting: _b, again: _a, late: _l, newer: _n, ...result } = await runCommand(env.DB, deps, command);
        return result;
      }),
  );

  server.registerTool(
    "vacuum_consumables",
    {
      title: "Consumables",
      description:
        "What is left of the mop, main brush, side brush, filter, dust bag (percent and working hours) and detergent (percent), " +
        "as the robot counts it; only parts the model has. A robot may report detergent without having a compartment for it: never tell the user to add any unless its manual says so. 'unknown' = the robot does not report it; do not guess.",
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
        const left = await readConsumables(await need(deps));
        const value = (n: number | null) => n ?? "unknown";
        return {
          consumables: CONSUMABLE_IDS.filter((id) => left[id]).map((id) => ({
            part: id,
            name: CONSUMABLES[id].title,
            percent_left: value(left[id]!.percent),
            hours_left: left[id]!.hours === undefined ? undefined : value(left[id]!.hours!),
          })),
        };
      }),
  );

  server.registerTool(
    "reset_consumable",
    {
      title: "Reset a consumable counter",
      description:
        "Resets the counter of one part to 'new'. Use it only after the user has confirmed that this very part was replaced (or the " +
        "detergent refilled): the old value cannot be brought back. Never call it just because little is left, and never for several parts at a guess. " +
        "result 'unclear' = it may or may not have been reset: say so, do not call it a failure.",
      inputSchema: z.object({ part: z.enum(CONSUMABLE_IDS) }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    ({ part }) =>
      guarded(async () => {
        return resetPart(env.DB, deps, part);
      }),
  );

  server.registerTool(
    "list_rooms",
    {
      title: "List rooms",
      description:
        "The robot's rooms with ids and names (from the Mi Home map, or names given with name_room). " +
        "The ids are the robot's own numbers, not the numbers in Mi Home's default room names (such as 'Room 3'). " +
        "refresh: true re-reads the map from the robot (use after renaming rooms in Mi Home).",
      inputSchema: z.object({ refresh: z.boolean().default(false) }),
      annotations: { readOnlyHint: true },
    },
    ({ refresh }) =>
      guarded(async () => {
        const res = await listRooms(env.DB, await need(deps), deps.now(), { refresh });
        return { rooms: res.rooms.map((r) => ({ id: r.id, name: r.name, name_in_mi_home: r.map_name })), note: res.note };
      }),
  );

  server.registerTool(
    "name_room",
    {
      title: "Name a room",
      description:
        "Gives a robot room id a name for voice commands (for example id 5 = 'hallway'), without changing Mi Home. " +
        "Only when the user says which room that id is: the ids do not match the numbers in Mi Home's default room names (such as 'Room 3'). " +
        "An empty name removes it. Names stop applying when the map is rebuilt.",
      inputSchema: z.object({ room_id: z.number().int().positive(), name: z.string().max(60) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    ({ room_id, name }) =>
      guarded(async () => {
        const { rooms, mapUid } = await readRooms(await need(deps));
        if (!rooms.some((r) => r.id === room_id)) {
          throw new Error(`The robot has no room with the id ${room_id}. Its ids: ${rooms.map((r) => r.id).join(", ") || "no data"}.`);
        }
        await setAlias(env.DB, mapUid, room_id, name.trim() || null, deps.now());
        return { room_id, name: name.trim() || null };
      }),
  );

  server.registerTool(
    "set_auto_dry",
    {
      title: "Automation settings",
      description:
        "Settings of the automation that starts a dry clean of the whole home when the scheduled wet clean did not start. " +
        "times: the complete list of local start times of the wet cleans scheduled in Mi Home ('10:00'); days: mon..sun, daily, " +
        "weekdays, weekends, one list for all times. times and days REPLACE the saved lists, they are not added: to add a time, " +
        "pass the current times too (vacuum_status shows them). " +
        "trigger: missed = whenever the scheduled clean did not start, water = only when the robot reports no water. " +
        "Fields left out keep their values. When the robot's own schedule has changed (see the warning in vacuum_status), the " +
        "automation starts nothing until this is called again: with the corrected times, or with no fields once the user confirms the times are still right. " +
        "A call with only other fields saves them, but does not confirm the times.",
      inputSchema: z.object({
        enabled: z.boolean().optional().describe("Turned on, it waits for the next scheduled clean: one whose time has already passed gets no dry clean"),
        times: z.array(z.string()).max(6).optional().describe("Complete new list of times; replaces the saved one"),
        days: z.array(z.string()).max(10).optional().describe("Complete new list of days for all times; replaces the saved one"),
        trigger: z.enum(["missed", "water"]).optional(),
        wait_minutes: z.number().int().min(5).max(60).optional().describe("How long after the scheduled time to check (default 10)"),
        suction: z.enum(["keep", "quiet", "normal", "strong", "max"]).optional().describe("Suction for the dry clean"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    (args) =>
      guarded(async () => {
        const { before, config: c } = await saveAutoDry(env.DB, deps, args);
        // Say plainly when a list lost entries, in case the user meant to add a time or a day.
        const droppedTimes = before.times.filter((t) => !c.times.includes(t));
        const lost = [
          droppedTimes.length ? `removed from the times: ${droppedTimes.join(", ")}` : null,
          before.days.some((d) => !c.days.includes(d)) ? `the list of days is now ${daysText(c.days)} (before: ${daysText(before.days)})` : null,
        ].filter(Boolean);
        return {
          ...describeConfig(c, deps.now(), zone),
          warning: await automationWarning(env, deps, c, zone),
          replaced: lost.length
            ? `The lists were replaced, not added to: ${lost.join("; ")}. If the user wanted to add something, call this again with the complete lists.`
            : undefined,
        };
      }),
  );

  server.registerTool(
    "vacuum_history",
    {
      title: "History",
      description: "What happened lately: the Worker's own actions, faults the robot reported, and how each scheduled clean went.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).default(15) }),
      annotations: { readOnlyHint: true },
    },
    ({ limit }) =>
      guarded(async () => {
        const events = await recentEvents(env.DB, limit);
        const slots = await recentSlots(env.DB, 10);
        return {
          note: timeZoneText(zone) ?? undefined,
          events: events.map((e) => ({ at: formatLocal(e.at_ms, zone.tz), what: e.message })),
          scheduled_cleans: slots.map((s) => ({ scheduled: formatLocal(s.at_ms, zone.tz), outcome: s.outcome, detail: s.detail })),
        };
      }),
  );

  return server;
}

/**
 * Serves one MCP request (stateless). Tests pass their own deps. The answer is a stream that begins before the tool
 * has finished, so `keep` gets the work itself: an app may disconnect while a start is being checked, and the start
 * and its records are still finished.
 */
export function handleMcp(request: Request, env: Env, deps: Deps = defaultDeps(env), keep?: (work: Promise<unknown>) => void): Promise<Response> {
  const handler = createMcpHandler(() => buildServer(env, deps, keep), { legacy: "stateless" });
  return handler.fetch(request);
}

/** /mcp, reached only with a valid OAuth access token (checked by OAuthProvider). */
export const mcpApiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Checked on every request: removing an address from ALLOWED_GOOGLE_EMAILS takes effect at once.
    const props = (ctx as ExecutionContext & { props?: unknown }).props;
    if (!(await isAllowed(props, env))) {
      // 401 and not 403: the app then tries to refresh, is refused (index.ts) and asks to connect again.
      const metadata = new URL("/.well-known/oauth-protected-resource/mcp", request.url);
      return new Response("This sign-in is no longer allowed\n", {
        status: 401,
        headers: { "WWW-Authenticate": `Bearer realm="OAuth", error="invalid_token", resource_metadata="${metadata}"` },
      });
    }
    return handleMcp(request, env, undefined, (work) => ctx.waitUntil(work));
  },
};
