// The map file of the simulated robot, made the way the real one makes it: see src/map.ts for the format.
import { mapKey } from "../src/map.ts";
import { b64, utf8 } from "../src/xiaomi.ts";

const IV = utf8("ABCDEF1234123412");

async function deflate(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
}

/** Builds a map blob the way the robot does (inverse of decryptMap, using map.ts's own key). */
export async function encryptMap(json: string, model: string, did: string): Promise<Uint8Array> {
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: IV }, await mapKey(model, did), await deflate(utf8(json))));
  return utf8(JSON.stringify({ version: 2, data: b64(ct) }));
}

const WIDTH = 190;
const HEIGHT = 130;
const RESOLUTION = 50;
const ORIGIN = [-3000, -2500] as const;
/** Rooms as rectangles of cells (from the bottom left), by grid id. The hall is an L. */
const ROOMS: Record<number, [x1: number, y1: number, x2: number, y2: number][]> = {
  3: [[20, 20, 90, 70]],
  4: [[92, 20, 130, 58]],
  5: [[20, 72, 90, 84], [78, 72, 90, 112]],
  6: [[92, 72, 170, 112]],
  7: [[132, 20, 170, 58]],
};
const DOORS: [number, number, number, number][] = [[40, 70, 50, 72], [90, 74, 92, 82], [100, 58, 110, 72], [140, 58, 150, 72]];

/** A point of the grid in the robot's own units. */
export const place = (x: number, y: number) => ({ x: ORIGIN[0] + x * RESOLUTION, y: ORIGIN[1] + y * RESOLUTION });

/** A flat of five rooms; `ids` are the robot's ids of the rooms with the grid ids 3 to 7. */
export async function fakeMap(ids: number[], more: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const cells = new Uint8Array(WIDTH * HEIGHT);
  const fill = ([x1, y1, x2, y2]: [number, number, number, number], v: number) => {
    for (let y = y1; y < y2; y++) cells.fill(v, y * WIDTH + x1, y * WIDTH + x2);
  };
  fill([18, 18, 172, 114], 128);
  for (const [grid, parts] of Object.entries(ROOMS)) for (const p of parts) fill(p, Number(grid));
  fill([20, 86, 76, 112], 0);
  for (const d of DOORS) fill(d, 1);
  return {
    map_id: 7,
    width: WIDTH,
    height: HEIGHT,
    resolution: RESOLUTION,
    origin_x: ORIGIN[0],
    origin_y: ORIGIN[1],
    map_data: b64(await deflate(cells)),
    map_room_info: ids.map((room_id, i) => ({ grid_id: i + 3, room_id })),
    room_attrs: [],
    have_pile: 1,
    pile_x: place(24, 66).x,
    pile_y: place(24, 66).y,
    position: place(24, 66),
    paths: { points: [] },
    ...more,
  };
}
