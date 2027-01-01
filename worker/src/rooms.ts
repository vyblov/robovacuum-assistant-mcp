// Room list with names, and turning spoken room names into robot room ids.
//
// Sources of a room's name, strongest first:
//   1. a name the owner gave through Claude (name_room tool), stored in D1;
//   2. the name in the robot's map (as shown in Mi Home);
//   3. the name in the room-information property (often empty).
// The ids always come from a fresh read of the robot (2.16); names are cached by id. Room ids
// change whenever the map is rebuilt, so the cache and the given names are keyed by the map uid.
import { fetchMapRoomNames } from "./map.ts";
import type { MiotClient } from "./session.ts";
import { changeSetting, deleteSetting, getSetting, putSetting } from "./store.ts";
import { readRooms } from "./vacuum.ts";

export type Room = { id: number; name: string | null; map_name: string | null; alias: string | null };

type RoomCache = {
  /** When names were last refreshed; set back after a failed read so the next try comes after RETRY_MS. */
  fetchedMs: number;
  /** When the map was last read successfully (0 = never). */
  okMs?: number;
  mapUid: string | null;
  /** `own`: the name in the robot's own list then. When it changes, the owner has renamed the room. */
  rooms: { id: number; name: string | null; own?: string }[];
  mapError: string | null;
};
type Aliases = { mapUid: string | null; names: Record<string, string> };
type MapAttempt = { atMs: number; mapUid: string | null };

const CACHE_MS = 24 * 3_600_000;
/** After a failed map read, try again this soon. */
const RETRY_MS = 15 * 60_000;
/** A map read that never finished (the request was cut off) blocks new automatic attempts this long. */
const INTERRUPTED_BACKOFF_MS = 3_600_000;

export async function getAliases(db: D1Database): Promise<Aliases> {
  return (await getSetting<Aliases>(db, "room_aliases")) ?? { mapUid: null, names: {} };
}

/** The rooms as they were last read, for showing where an offline robot stands. Never for starting a clean. */
export async function lastRooms(db: D1Database): Promise<{ id: number; name: string | null }[]> {
  const cache = await getSetting<RoomCache>(db, "rooms");
  const aliases = await getAliases(db);
  const own = aliases.mapUid === null || aliases.mapUid === cache?.mapUid ? aliases.names : {};
  return (cache?.rooms ?? []).map((r) => ({ id: r.id, name: own[String(r.id)] ?? r.name }));
}

export type ListOptions = {
  /** Re-read the map now (the owner renamed rooms in Mi Home). */
  refresh?: boolean;
  /** Use cached names even if older than a day, as long as the map and its rooms are the same. */
  preferCache?: boolean;
  /**
   * A spoken name was not found: re-read the map if the last good read is older than 10 minutes,
   * but still wait out the retry time after a failed read and the block after an interrupted one.
   */
  retryUnknown?: boolean;
};

export type RoomList = {
  rooms: Room[];
  mapUid: string | null;
  note: string | null;
  /** True when this call tried to refresh names from the map (or was held back by a recent interrupted read). */
  mapRead: boolean;
};

const UNKNOWN_NAME_REREAD_MS = 10 * 60_000;

/** Rooms with their names. Reads the room ids every time; refreshes names from the map when needed. */
export async function listRooms(db: D1Database, client: MiotClient, now: number, opts: ListOptions = {}): Promise<RoomList> {
  const robot = await readRooms(client); // throws when the robot cannot be read: the cache is never touched then
  let cache = await getSetting<RoomCache>(db, "rooms");
  if (robot.rooms.length === 0) {
    return { rooms: [], mapUid: robot.mapUid, note: "The robot reported no rooms (maybe the map is not saved in Mi Home yet).", mapRead: false };
  }
  const sameMap = !!cache && cache.mapUid === robot.mapUid;
  const sameIds = sameMap && robot.rooms.every((r) => cache!.rooms.some((c) => c.id === r.id)) && cache!.rooms.length === robot.rooms.length;
  const old = !!cache && now - cache.fetchedMs > CACHE_MS;
  const renamed = new Set(sameMap ? cache!.rooms.filter((c) => c.own !== undefined && robot.rooms.some((r) => r.id === c.id && !!r.name && r.name !== c.own)).map((c) => c.id) : []);
  let stale = !cache || opts.refresh || !sameIds || renamed.size > 0 || (old && !opts.preferCache);
  if (!stale && opts.retryUnknown && cache) {
    // After a failed read `old` turns true only once RETRY_MS has passed.
    stale = now - (cache.okMs ?? 0) > UNKNOWN_NAME_REREAD_MS && (!cache.mapError || old);
  }
  if (stale) {
    const attempt = await getSetting<MapAttempt>(db, "rooms_map_attempt");
    const interrupted = !!attempt && now - attempt.atMs < INTERRUPTED_BACKOFF_MS && attempt.mapUid === robot.mapUid && (!cache || cache.fetchedMs < attempt.atMs);
    let mapNames = new Map<number, string>();
    let mapError: string | null = null;
    if (interrupted && !opts.refresh) {
      mapError = "the previous reading of the map was cut off; the program will try again later.";
    } else {
      await putSetting(db, "rooms_map_attempt", { atMs: now, mapUid: robot.mapUid } satisfies MapAttempt, now);
      try {
        mapNames = await fetchMapRoomNames(client, robot.rooms.map((r) => r.id));
      } catch (e) {
        mapError = (e as Error).message;
      }
      await deleteSetting(db, "rooms_map_attempt");
    }
    // A failed read keeps the names read earlier for the same map, and retries soon.
    const own = new Map((sameMap ? cache!.rooms : []).map((r) => [r.id, r.own]));
    const previous = new Map((sameMap ? cache!.rooms : []).filter((r) => !renamed.has(r.id)).map((r) => [r.id, r.name]));
    cache = {
      fetchedMs: mapError ? now - CACHE_MS + RETRY_MS : now,
      okMs: mapError ? (sameMap ? (cache!.okMs ?? 0) : 0) : now,
      mapUid: robot.mapUid,
      rooms: robot.rooms.map((r) => ({ id: r.id, name: mapNames.get(r.id) ?? (mapError ? previous.get(r.id) : null) ?? (r.name || null), own: r.name || own.get(r.id) })),
      mapError,
    };
    await putSetting(db, "rooms", cache, now);
  }
  const cachedNames = new Map(cache!.rooms.map((r) => [r.id, r.name]));
  const aliases = await getAliases(db);
  // Names given for an older map no longer point at the same rooms.
  const aliasNames = aliases.mapUid === null || aliases.mapUid === robot.mapUid ? aliases.names : {};
  const rooms = robot.rooms.map((r) => {
    const mapName = cachedNames.get(r.id) ?? (r.name || null);
    const alias = aliasNames[String(r.id)] ?? null;
    return { id: r.id, name: alias ?? mapName, map_name: mapName, alias };
  });
  const unnamed = rooms.filter((r) => !r.name).length;
  let note: string | null = null;
  if (cache!.mapError) note = `The names on the map could not be read: ${cache!.mapError.replace(/\.?$/, ".")}`;
  if (aliases.mapUid !== null && aliases.mapUid !== robot.mapUid && Object.keys(aliases.names).length) {
    note = `${note ? `${note} ` : ""}The map was rebuilt, so the old room names that you gave no longer apply.`;
  }
  if (unnamed) note = `${note ? `${note} ` : ""}Rooms without a name: ${unnamed}. Give them names ${cache!.mapError ? "" : "in Mi Home or "}with name_room.`;
  return { rooms, mapUid: robot.mapUid, note, mapRead: !!stale };
}

export async function setAlias(db: D1Database, mapUid: string | null, id: number, name: string | null, now: number): Promise<void> {
  await changeSetting<Aliases>(db, "room_aliases", now, (row) => {
    const names = row?.value.mapUid === mapUid ? { ...row.value.names } : {};
    if (name) names[String(id)] = name;
    else delete names[String(id)];
    return { mapUid, names };
  });
}

/** Lower case, no apostrophes, single spaces, and no space between a word and a number ("room 3" = "room3"). */
export const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[’'`ʼ]/g, "")
    .replace(/\s+/g, " ")
    .replace(/(\p{L}) (\d)/gu, "$1$2")
    .trim();

export type Resolved = { ids: number[]; unknown: string[]; ambiguous: { name: string; candidates: Room[] }[] };

/** A robot room id written explicitly: "id 5", "ID5", "id: 5". */
const EXPLICIT_ID = /^id\s*:?\s*(\d+)$/i;

/**
 * Resolves spoken names or explicit ids to room ids. Passes, strongest first: an explicit id
 * ("id 5"), exact given name, exact map name, then the start of a name (at least 3 letters).
 * A bare number is never an id: the robot's ids differ from the numbers in Mi Home's default room names ("Room 3").
 * Within a pass, more than one matching room is reported as ambiguous; nothing is guessed.
 */
export function resolveRooms(wanted: string[], rooms: Room[]): Resolved {
  const out: Resolved = { ids: [], unknown: [], ambiguous: [] };
  for (const w of wanted) {
    const asText = w.trim();
    const key = norm(asText);
    const id = EXPLICIT_ID.exec(asText)?.[1];
    const passes: ((r: Room) => boolean)[] = [
      (r) => id !== undefined && r.id === Number(id),
      (r) => !!r.alias && norm(r.alias) === key,
      (r) => !!r.map_name && norm(r.map_name) === key,
      (r) => key.length >= 3 && [r.alias, r.map_name].some((n) => !!n && norm(n).startsWith(key)),
    ];
    let found: Room[] = [];
    for (const pass of passes) {
      found = rooms.filter(pass);
      if (found.length) break;
    }
    if (found.length === 1) {
      if (!out.ids.includes(found[0]!.id)) out.ids.push(found[0]!.id);
    } else if (found.length > 1) out.ambiguous.push({ name: asText, candidates: found });
    else out.unknown.push(asText);
  }
  return out;
}
