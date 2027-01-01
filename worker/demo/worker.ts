// `npm run demo`: the panel with a simulated robot, on this computer only. Nothing is sent to Xiaomi.
// The password is in demo/wrangler.jsonc. To show another state, open for example
//   /demo?status=15&faults=210030     no clean water
//   /demo?status=4                    the robot is cleaning and drives over the map
//   /demo?status=4&ignoreHalts=9      it does not obey Stop, Pause and To the dock; with 1 it obeys the second Stop
//   /demo?offline=1                   the robot is offline
//   /demo?model=xiaomi.vacuum.pv81gl  an untested model
import worker from "../src/index.ts";
import { usePanelDeps } from "../src/panel.ts";
import { addEvent, putSetting } from "../src/store.ts";
import { encryptMap, fakeMap, place } from "../test/fake-map.ts";
import { FakeRobot } from "../test/fake-robot.ts";

let robot = newRobot();
let seeded = false;

function newRobot(): FakeRobot {
  const r = new FakeRobot();
  r.area = 5200;
  r.cleanS = 2460;
  r.consumables[14] = [9, 13];
  r.rooms = [
    { id: 1, name: "Living room" },
    { id: 2, name: "Kitchen" },
    { id: 3, name: "Hall" },
    { id: 4, name: "Bedroom" },
    { id: 5, name: "" },
  ];
  return r;
}

/** Corners of the way the cleaning robot takes: back and forth through the living room, then the hall. */
const CORNERS = [[24, 66], [24, 62], [86, 62], [86, 56], [24, 56], [24, 50], [86, 50], [86, 44], [24, 44], [24, 38], [86, 38], [86, 32], [24, 32], [24, 26], [86, 26], [45, 68], [45, 78], [30, 78], [84, 78], [84, 105]] as const;
const STEPS = 6;
const WAY = CORNERS.flatMap(([x, y], i) => {
  const [fromX, fromY] = CORNERS[Math.max(0, i - 1)]!;
  return Array.from({ length: STEPS }, (_, k) => place(fromX + ((x - fromX) * (k + 1)) / STEPS, fromY + ((y - fromY) * (k + 1)) / STEPS));
});
let leftDockMs = 0;

/** The map as the robot would send it now: one more point of the way every two seconds. */
async function sendMap(): Promise<void> {
  if (robot.offline) return;
  const away = ![2, 7, 9, 12, 14].includes(robot.status);
  leftDockMs = away ? leftDockMs || Date.now() - 60_000 : 0;
  const points = away ? WAY.slice(0, 1 + Math.floor((Date.now() - leftDockMs) / 2000)) : [];
  robot.mapModifiedMs = Date.now();
  robot.mapBlob = await encryptMap(JSON.stringify(await fakeMap(robot.rooms.map((r) => r.id), away ? { paths: { points }, position: points.at(-1) } : {})), robot.model, robot.did);
}

usePanelDeps((env) => ({
  client: robot,
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  tz: env.TIMEZONE,
  startTimeoutMs: 10_000,
  pollMs: 1_000,
}));

export default {
  async fetch(request, env, ctx) {
    if (!seeded) {
      seeded = true;
      const now = Date.now();
      await env.DB.prepare("DELETE FROM events").run();
      await putSetting(env.DB, "config", { enabled: true, times: ["10:00"] }, now);
      await addEvent(env.DB, now - 6 * 3600_000, "demo", "The scheduled clean at 10:00 did not start: there is no water in the tank. Started a dry clean of the whole home.");
    }
    const url = new URL(request.url);
    if (url.pathname === "/demo") {
      robot = newRobot();
      for (const [k, v] of url.searchParams) {
        if (k === "status" || k === "battery") robot[k] = Number(v);
        if (k === "faults") robot.faults = v.split(",").map(Number);
        if (k === "offline") robot.offline = v === "1";
        if (k === "model") robot.model = v;
        if (k === "ignoreStarts" || k === "ignoreHalts") robot[k] = Number(v);
      }
      return Response.json({ status: robot.status, faults: robot.faults, offline: robot.offline, model: robot.model });
    }
    if (url.pathname === "/demo/log") return Response.json(robot.log);
    if (url.pathname === "/api/map" || url.pathname === "/api/rooms") await sendMap();
    return worker.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Cloudflare.Env>;
