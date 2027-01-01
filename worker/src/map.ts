// The robot's map file: room names for the room list, and the picture for the panel.
//
// The X20 Max keeps room names in its map, not in the room-information property (2.16 often has
// empty names). The map is fetched through the cloud and decrypted the way the Mi Home plugin does
// it (vacuum-map-parser-xiaomi, PR "add Xiaomi Robot Vacuum X20 Max"):
//   modelKey   = last 16 characters of the model ("mi.vacuum.d109gl")
//   encKey     = AES-128-CBC-PKCS7(modelKey + did, key = modelKey, iv = "ABCDEF1234123412")
//   decryptKey = MD5(encKey)
//   plain      = zlib-inflate(AES-128-CBC(decryptKey, same iv).decrypt(base64 data))
// The plain text is JSON with "room_attrs" (names) and "map_room_info" (grid id -> room id).
// For the names only those two arrays are parsed: the rest of the map (pixel data) is large.
//
// The picture (fetchMapView) also needs, as two open parsers read them (vacuum-map-parser-xiaomi and
// xiaomi-vacuum-sdk, both tried on an X20 Max):
//   width, height, resolution, origin_x, origin_y    the grid; positions are in the units of `resolution`
//   map_data    base64 of zlib of one byte per cell, the bottom row first: 0 = outside, 1-2 = floor,
//               3-63 = the grid id of a room, more = wall
//   position, have_pile + pile_x + pile_y            the robot and its dock
//   paths.points    the way driven in this job; type 0 = driving without cleaning
import { profileOf } from "./models.ts";
import type { MiotClient } from "./session.ts";
import { getSetting, putSetting } from "./store.ts";
import { OfflineError, readMapObjectName, readRooms } from "./vacuum.ts";
import { unb64, utf8 } from "./xiaomi.ts";

const IV = utf8("ABCDEF1234123412");

async function inflate(data: Uint8Array, format: "deflate" | "gzip" = "deflate"): Promise<Uint8Array> {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function mapKey(model: string, did: string): Promise<CryptoKey> {
  const modelKey = utf8(model.slice(-16));
  const k1 = await crypto.subtle.importKey("raw", modelKey, "AES-CBC", false, ["encrypt"]);
  const encKey = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: IV }, k1, utf8(model.slice(-16) + did)));
  const decryptKey = await crypto.subtle.digest("MD5", encKey);
  return crypto.subtle.importKey("raw", decryptKey, "AES-CBC", false, ["encrypt", "decrypt"]);
}

/** Decrypts a downloaded map blob ({"version":2,"data":"<base64>"}) to its JSON text. */
export async function decryptMap(raw: Uint8Array, model: string, did: string): Promise<string> {
  const text = new TextDecoder().decode(raw).trim();
  let envelope: { version?: number; data?: string } | null;
  try {
    envelope = JSON.parse(text) as { version?: number; data?: string };
  } catch {
    // Older format: plain base64 of zlib data.
    return new TextDecoder().decode(await inflate(unb64(text)));
  }
  if (envelope?.version !== 2 || typeof envelope.data !== "string") {
    throw new Error(`Unknown map format (version ${envelope?.version}).`);
  }
  const key = await mapKey(model, did);
  // Standard base64 on the X20 Max; URL-safe characters are accepted too (seen on a sibling model).
  const data = envelope.data.replace(/-/g, "+").replace(/_/g, "/");
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: IV }, key, unb64(data)));
  return new TextDecoder().decode(await inflate(plain));
}

/** The JSON array that follows `"key":` in `text`, parsed on its own. */
export function extractJsonArray(text: string, key: string): unknown[] | null {
  const at = text.indexOf(`"${key}"`);
  if (at < 0) return null;
  const open = text.indexOf("[", at + key.length + 2);
  if (open < 0 || text.slice(at + key.length + 2, open).trim() !== ":") return null;
  let depth = 0;
  let inString = false;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") {
      depth--;
      if (depth === 0) {
        try {
          const v: unknown = JSON.parse(text.slice(open, i + 1));
          return Array.isArray(v) ? v : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const UNKNOWN_MAP = "the map of this model has an unknown format, so no names were taken from it.";

const int = (v: unknown): number | null => {
  const n = Number(v);
  return v !== null && v !== undefined && v !== "" && Number.isInteger(n) ? n : null;
};

/**
 * Room names keyed by the ids the robot uses for room cleaning. The map's room entries name
 * their room by room_id, id or grid_id depending on the firmware; map_room_info translates
 * grid ids to room ids. Both kinds of id are small numbers and can overlap, so an explicit
 * room_id is taken first, then the translation of an id listed in map_room_info, and only then
 * a raw id that equals a robot room id.
 *
 * `strict`, for models nobody has tried: a wrong name would send the robot to the wrong room, so there
 * is no order of guesses. Every reading of an entry must give the same room, else the map is refused.
 */
export function roomNamesFromMap(json: string, robotIds: number[], strict = false): Map<number, string> {
  const gridToRoom = new Map<number, number>();
  for (const e of extractJsonArray(json, "map_room_info") ?? []) {
    const grid = int((e as { grid_id?: unknown } | null)?.grid_id);
    const room = int((e as { room_id?: unknown } | null)?.room_id);
    if (grid !== null && room !== null) gridToRoom.set(grid, room);
  }
  const known = new Set(robotIds);
  const names = new Map<number, string>();
  for (const e of extractJsonArray(json, "room_attrs") ?? []) {
    if (!e || typeof e !== "object") {
      if (strict) throw new Error(UNKNOWN_MAP);
      continue;
    }
    const r = e as { room_id?: unknown; id?: unknown; grid_id?: unknown; name?: unknown; room_name?: unknown };
    // Firmware writes "name" or "room_name" (the reference parser reads both).
    const raw = typeof r.name === "string" && r.name.trim() ? r.name : r.room_name;
    const name = typeof raw === "string" ? raw.trim() : "";
    if (!name) continue;
    const fits = (c: number | null | undefined): c is number => c !== null && c !== undefined && (known.size === 0 || known.has(c));
    const roomId = int(r.room_id);
    if (strict) {
      const id = int(r.id);
      const grid = int(r.grid_id);
      const readings = [roomId, grid === null ? undefined : gridToRoom.get(grid)];
      if (roomId === null && id !== null) readings.push(gridToRoom.get(id), known.has(id) ? id : undefined);
      const rooms = new Set(readings.filter((x): x is number => x !== null && x !== undefined));
      const [room] = rooms;
      // A bare id may be a grid id (as on the X20 Max): alone it proves nothing, it can only contradict.
      const certain = roomId !== null || (grid !== null && gridToRoom.has(grid)) || (id !== null && gridToRoom.has(id));
      if (room === undefined || !certain || rooms.size > 1 || (names.has(room) && names.get(room) !== name)) throw new Error(UNKNOWN_MAP);
      if (known.has(room)) names.set(room, name);
      continue;
    }
    const others = [int(r.id), int(r.grid_id)].filter((x): x is number => x !== null);
    const gridIds = others.filter((c) => gridToRoom.has(c));
    let target: number | undefined = fits(roomId) ? roomId : undefined;
    if (target === undefined && gridIds.length) {
      // A grid id from map_room_info: only its translation counts, never the raw number.
      target = gridIds.map((c) => gridToRoom.get(c)).find(fits);
    } else if (target === undefined) {
      target = others.find((c) => known.has(c));
      if (target === undefined && known.size === 0) target = roomId ?? others[0];
    }
    if (target !== undefined && !names.has(target)) names.set(target, name);
  }
  return names;
}

async function downloadMap(client: MiotClient, objName: string): Promise<{ text: string; modifiedMs: number | null }> {
  let url: string | undefined;
  for (const path of ["/v2/home/get_interim_file_url_pro", "/v2/home/get_interim_file_url"]) {
    const json = await client.call(path, { obj_name: objName });
    const found = (json.result as { url?: unknown } | null | undefined)?.url;
    if (json.code === 0 && typeof found === "string") {
      url = found;
      break;
    }
  }
  if (!url) throw new Error("The cloud gave no link to the map file.");
  const file = await client.download(url);
  return { text: await decryptMap(file.bytes, client.model, client.did), modifiedMs: file.modifiedMs };
}

const NO_OBJECT = "The robot did not report the name of the map file.";

/** Downloads and decrypts the current map, returning room names by robot room id. */
export async function fetchMapRoomNames(client: MiotClient, robotIds: number[]): Promise<Map<number, string>> {
  const objName = await readMapObjectName(client);
  if (!objName) throw new Error(NO_OBJECT);
  const { text } = await downloadMap(client, objName);
  const strict = !profileOf(client.model)?.verified;
  if (strict && !extractJsonArray(text, "room_attrs")) throw new Error(UNKNOWN_MAP);
  return roomNamesFromMap(text, robotIds, strict);
}

type Point = [x: number, y: number];

/** Positions are in cells from the top left corner of the grid. */
export type MapPicture = {
  width: number;
  height: number;
  /** `map_data` as it is in the file; the page unpacks it. */
  cells: string;
  /** Which cells are which room of the robot. Only what the map says plainly: a tap on them sends the robot there. */
  rooms: { cell: number; id: number }[];
  robot: Point | null;
  dock: Point | null;
  /** One line per stretch cleaned without a break: x, y, x, y... */
  path: number[][];
};

/** What the page needs to draw a decrypted map. Throws when there is no picture in it. */
export function mapPicture(json: string, robotIds: number[], strict = false): MapPicture {
  const m = JSON.parse(json) as Record<string, unknown> | null;
  const width = int(m?.width) ?? 0;
  const height = int(m?.height) ?? 0;
  if (!m || width < 1 || height < 1 || width * height > 4_000_000 || typeof m.map_data !== "string" || !m.map_data) {
    throw new Error("There is no picture in the map file.");
  }
  const resolution = Number(m.resolution) || 50;
  const [originX, originY] = [Number(m.origin_x) || 0, Number(m.origin_y) || 0];
  const round = (n: number) => Math.round(n * 10) / 10;
  const point = (x: unknown, y: unknown): Point | null => {
    if (typeof x !== "number" || typeof y !== "number") return null;
    const p: Point = [round((x - originX) / resolution), round(height - (y - originY) / resolution)];
    return p[0] >= 0 && p[1] >= 0 && p[0] <= width && p[1] <= height ? p : null;
  };

  const known = new Set(robotIds);
  const roomOf = new Map<number, number | null>();
  for (const e of Array.isArray(m.map_room_info) ? m.map_room_info : []) {
    const cell = int((e as { grid_id?: unknown } | null)?.grid_id);
    const id = int((e as { room_id?: unknown } | null)?.room_id);
    if (cell === null || cell < 3 || cell > 63 || id === null) continue;
    // Two rooms for the same cells: neither can be trusted.
    roomOf.set(cell, roomOf.has(cell) && roomOf.get(cell) !== id ? null : id);
  }
  let rooms = [...roomOf].flatMap(([cell, id]) => (id !== null && known.has(id) ? [{ cell, id }] : []));
  // On a model nobody has tried the numbers may mean something else: all rooms fit exactly, or none is offered.
  if (strict && (rooms.length !== known.size || new Set(rooms.map((r) => r.id)).size !== known.size)) rooms = [];

  const at = m.position as { x?: unknown; y?: unknown } | null | undefined;
  let points = (m.paths as { points?: unknown } | null | undefined)?.points ?? m.paths;
  if (typeof points === "string") points = JSON.parse(points);
  const path: number[][] = [];
  let line: number[] = [];
  for (const e of (Array.isArray(points) ? points : []) as ({ x?: unknown; y?: unknown; type?: unknown } | null)[]) {
    const p = point(e?.x, e?.y);
    if (!p || e?.type === 0) {
      if (line.length > 2) path.push(line);
      line = [];
    } else if (Math.abs(p[0] - (line.at(-2) ?? -9)) + Math.abs(p[1] - (line.at(-1) ?? -9)) >= 0.5) line.push(...p);
  }
  if (line.length > 2) path.push(line);
  return {
    width,
    height,
    cells: m.map_data,
    rooms,
    robot: at && typeof at === "object" ? point(at.x, at.y) : null,
    dock: m.have_pile ? point(m.pile_x, m.pile_y) : null,
    path,
  };
}

/** Where the file was when the robot last answered. The map itself is never stored by the Worker. */
type MapFile = { did: string; objName: string };

/**
 * The current map for the panel. `live` false: the robot is offline, this is the last map it sent, with the
 * rooms `lastIds`; no clean may be started from it.
 */
export async function fetchMapView(db: D1Database, client: MiotClient, now: number, lastIds: number[] = []): Promise<MapPicture & { live: boolean; mapUid: string | null; atMs: number | null }> {
  const saved = await getSetting<MapFile>(db, "map_file");
  let objName: string | null;
  let live = true;
  let list: Awaited<ReturnType<typeof readRooms>> = { rooms: [], mapUid: null };
  try {
    list = await readRooms(client);
    objName = await readMapObjectName(client);
    if (!objName) throw new Error(NO_OBJECT);
    if (saved?.did !== client.did || saved.objName !== objName) await putSetting(db, "map_file", { did: client.did, objName } satisfies MapFile, now);
  } catch (e) {
    if (!(e instanceof OfflineError) || saved?.did !== client.did) throw e;
    objName = saved.objName;
    live = false;
  }
  const { text, modifiedMs } = await downloadMap(client, objName);
  return { live, mapUid: list.mapUid, atMs: modifiedMs, ...mapPicture(text, live ? list.rooms.map((r) => r.id) : lastIds, !profileOf(client.model)?.verified) };
}
