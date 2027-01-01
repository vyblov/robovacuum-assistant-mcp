import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { decryptMap, extractJsonArray, fetchMapView, mapPicture, roomNamesFromMap } from "../src/map.ts";
import { listRooms, type Room, resolveRooms, setAlias } from "../src/rooms.ts";
import { putSetting } from "../src/store.ts";
import { utf8 } from "../src/xiaomi.ts";
import { encryptMap, fakeMap, place } from "./fake-map.ts";
import { FakeRobot, resetDb } from "./helpers.ts";

// Produced independently with Node's OpenSSL (createCipheriv aes-128-cbc, md5, zlib.deflateSync)
// for model xiaomi.vacuum.d109gl and did 123456789, following the vacuum-map-parser-xiaomi steps.
const KNOWN_BLOB =
  '{"version":2,"data":"aJ0Ve9W1SJ9veHED7makE593fadd3emqxGqfMEzk5sz/gT64S6Qtb7XD90ggTaik6JOiyP+X9tcnRf3tTQT+W0OLL1YsBJ6zsK5lMNpQ2Fq1LJtWxsrpoygKEpN5chV5Okjrf602EVe9F7iJVnJXUrwrMr+1KLPMVojBH/MHGG8="}';
// The names inside that blob are Ukrainian: they also show that names in another script survive the decryption.
const KNOWN_JSON =
  '{"room_attrs":[{"id":11,"room_name":"Вітальня"},{"id":12,"name":"Кухня"}],"map_room_info":[{"grid_id":11,"room_id":5},{"grid_id":12,"room_id":7}]}';

const MAP_JSON = JSON.stringify({
  map_data: "x".repeat(5000),
  room_attrs: [
    { id: 11, name: "Hallway [main]", type: 0 },
    { id: 12, name: "Kitchen" },
    { id: 13, name: "" },
  ],
  map_room_info: [
    { grid_id: 11, room_id: 5 },
    { grid_id: 12, room_id: 7 },
    { grid_id: 13, room_id: 3 },
  ],
});

describe("map", () => {
  it("extracts one array even with brackets inside strings", () => {
    expect(extractJsonArray('{"a":1,"room_attrs" : [{"name":"x]}["}],"b":[2]}', "room_attrs")).toEqual([{ name: "x]}[" }]);
    expect(extractJsonArray('{"a":1}', "room_attrs")).toBeNull();
  });

  it("maps names to robot room ids through map_room_info, reading name or room_name", () => {
    expect([...roomNamesFromMap(MAP_JSON, [3, 5, 7]).entries()]).toEqual([
      [5, "Hallway [main]"],
      [7, "Kitchen"],
    ]);
    expect([...roomNamesFromMap(KNOWN_JSON, [5, 7]).entries()]).toEqual([
      [5, "Вітальня"],
      [7, "Кухня"],
    ]);
  });

  it("translates grid ids through map_room_info even when they equal other robot room ids", () => {
    const overlap = JSON.stringify({
      room_attrs: [
        { id: 3, name: "Hallway" },
        { id: 5, name: "Kitchen" },
      ],
      map_room_info: [
        { grid_id: 3, room_id: 5 },
        { grid_id: 5, room_id: 7 },
      ],
    });
    expect([...roomNamesFromMap(overlap, [3, 5, 7]).entries()]).toEqual([
      [5, "Hallway"],
      [7, "Kitchen"],
    ]);
    // An explicit room_id is a robot room id; ids not listed in map_room_info are taken as they are.
    const explicit = JSON.stringify({
      room_attrs: [
        { room_id: 3, id: 5, name: "Bedroom" },
        { id: 7, name: "Bathroom" },
      ],
      map_room_info: [{ grid_id: 5, room_id: 7 }],
    });
    expect([...roomNamesFromMap(explicit, [3, 5, 7]).entries()]).toEqual([
      [3, "Bedroom"],
      [7, "Bathroom"],
    ]);
  });

  it("decrypts a blob made by an independent implementation, also in URL-safe base64", async () => {
    expect(await decryptMap(utf8(KNOWN_BLOB), "xiaomi.vacuum.d109gl", "123456789")).toBe(KNOWN_JSON);
    const urlSafe = KNOWN_BLOB.replace(/\+/g, "-").replace(/\//g, "_");
    expect(await decryptMap(utf8(urlSafe), "xiaomi.vacuum.d109gl", "123456789")).toBe(KNOWN_JSON);
  });

  it("round-trips its own blobs and refuses the wrong device", async () => {
    const blob = await encryptMap(MAP_JSON, "xiaomi.vacuum.d109gl", "123456789");
    expect(await decryptMap(blob, "xiaomi.vacuum.d109gl", "123456789")).toBe(MAP_JSON);
    await expect(decryptMap(blob, "xiaomi.vacuum.d109gl", "999")).rejects.toThrow();
  });
});

describe("map picture", () => {
  const IDS = [5, 7, 3, 9, 4];

  it("gives the rooms by the robot's ids, and places in cells from the top left corner", async () => {
    const m = await fakeMap(IDS, { position: place(30, 20) });
    const got = mapPicture(JSON.stringify(m), IDS);
    expect(got).toMatchObject({ width: 190, height: 130, cells: m.map_data, robot: [30, 110], dock: [24, 64], path: [] });
    expect(got.rooms).toEqual(IDS.map((id, i) => ({ cell: i + 3, id })));
  });

  it("offers no room that the map does not name plainly", async () => {
    const rooms = async (map_room_info: unknown, ids = IDS, strict = false) => mapPicture(JSON.stringify(await fakeMap([], { map_room_info })), ids, strict).rooms;
    expect(await rooms(undefined)).toEqual([]);
    expect(await rooms([null, { grid_id: 3 }, { grid_id: 1, room_id: 5 }, { grid_id: 64, room_id: 5 }, { grid_id: 4, room_id: 99 }])).toEqual([]);
    // The same cells for two rooms: neither.
    expect(await rooms([{ grid_id: 3, room_id: 5 }, { grid_id: 3, room_id: 7 }, { grid_id: 3, room_id: 5 }, { grid_id: 4, room_id: 3 }])).toEqual([{ cell: 4, id: 3 }]);
    // A model nobody has tried: every room of the robot, or nothing.
    const two = [{ grid_id: 3, room_id: 5 }, { grid_id: 4, room_id: 7 }];
    expect(await rooms(two, [5, 7], true)).toHaveLength(2);
    expect(await rooms(two, [5, 7, 3], true)).toEqual([]);
    expect(await rooms([...two, { grid_id: 5, room_id: 7 }], [5, 7, 3], true)).toEqual([]);
  });

  it("breaks the way where the robot drove without cleaning, also when the points come as text", async () => {
    const points = [
      { ...place(24, 66), type: 0 },
      { ...place(30, 60), type: 1 },
      { ...place(30.1, 60.1), type: 1 }, // too near to matter
      { ...place(40, 60), type: 1 },
      { ...place(50, 60), type: 0 },
      { ...place(60, 60), type: 1 }, // alone: no line
      { ...place(-500, 60), type: 1 }, // off the map
      { ...place(60, 50) },
      { ...place(60, 40) },
      null,
    ];
    const way = [[30, 70, 40, 70], [60, 80, 60, 90]];
    for (const paths of [{ points }, points, { points: JSON.stringify(points) }]) {
      expect(mapPicture(JSON.stringify(await fakeMap(IDS, { paths })), IDS).path).toEqual(way);
    }
  });

  it("says nothing about a robot or a dock whose place is unknown", async () => {
    for (const more of [{ position: undefined, have_pile: 0 }, { position: { x: "1", y: null }, pile_x: null }, { position: place(-1, 5), pile_y: 1e9 }]) {
      expect(mapPicture(JSON.stringify(await fakeMap(IDS, more)), IDS)).toMatchObject({ robot: null, dock: null });
    }
  });

  it("refuses a file without a picture", async () => {
    for (const more of [{ map_data: undefined }, { map_data: "" }, { width: 0 }, { height: "x" }, { width: 1e6, height: 1e6 }]) {
      expect(() => mapPicture(JSON.stringify({ width: 10, height: 10, map_data: "x", ...more }), IDS)).toThrow("There is no picture");
    }
    expect(() => mapPicture("null", IDS)).toThrow("There is no picture");
  });

  it("shows the last map while the robot is offline, without rooms to choose, and never stores the map", async () => {
    await resetDb();
    const robot = new FakeRobot();
    robot.mapBlob = await encryptMap(JSON.stringify(await fakeMap([3, 5, 7])), robot.model, robot.did);
    robot.mapModifiedMs = 1_000;
    robot.offline = true;
    await expect(fetchMapView(env.DB, robot, 1)).rejects.toThrow("is offline");
    robot.offline = false;
    expect(await fetchMapView(env.DB, robot, 2)).toMatchObject({ live: true, mapUid: "77", atMs: 1_000, robot: [24, 64], rooms: [{ id: 3 }, { id: 5 }, { id: 7 }] });
    robot.offline = true;
    expect(await fetchMapView(env.DB, robot, 3)).toMatchObject({ live: false, mapUid: null, robot: [24, 64], rooms: [] });
    const stored = await env.DB.prepare("SELECT key, value FROM settings").all<{ key: string; value: string }>();
    expect(stored.results.map((r) => r.key)).toEqual(["map_file"]);
    expect(stored.results[0]!.value.length).toBeLessThan(200);
    // Another robot after a new login: the old one's map is not its map.
    robot.did = "987654321";
    await expect(fetchMapView(env.DB, robot, 4)).rejects.toThrow("is offline");
  });
});

describe("rooms", () => {
  let robot: FakeRobot;
  beforeEach(async () => {
    await resetDb();
    robot = new FakeRobot();
    robot.mapBlob = await encryptMap(MAP_JSON, robot.model, robot.did);
  });

  it("takes the names from the map", async () => {
    const res = await listRooms(env.DB, robot, 1, { refresh: true });
    expect(res.rooms.map((r) => [r.id, r.name])).toEqual([
      [3, null],
      [5, "Hallway [main]"],
      [7, "Kitchen"],
    ]);
  });

  it("keeps the names read earlier when a later map read fails, and retries soon", async () => {
    await listRooms(env.DB, robot, 1, { refresh: true });
    robot.mapBlob = utf8("broken");
    const day = 25 * 3_600_000;
    const res = await listRooms(env.DB, robot, day, {});
    expect(res.rooms.find((r) => r.id === 5)!.name).toBe("Hallway [main]");
    expect(res.note).toContain("names on the map could not be read");
    expect(res.mapRead).toBe(true);
    const soon = await listRooms(env.DB, robot, day + 5 * 60_000, { retryUnknown: true });
    expect(soon.mapRead).toBe(false); // waits out the 15-minute retry time
    const later = await listRooms(env.DB, robot, day + 16 * 60_000, {});
    expect(later.mapRead).toBe(true);
  });

  it("keeps the cached names when the robot cannot be read", async () => {
    await listRooms(env.DB, robot, 1, { refresh: true });
    robot.offline = true;
    await expect(listRooms(env.DB, robot, 2, { preferCache: true })).rejects.toThrow("is offline");
    robot.offline = false;
    const res = await listRooms(env.DB, robot, 3, { preferCache: true });
    expect(res.rooms.find((r) => r.id === 5)!.name).toBe("Hallway [main]");
    expect(res.mapRead).toBe(false);
  });

  it("uses fresh room ids from the robot even when the cached list is older", async () => {
    await listRooms(env.DB, robot, 1, { refresh: true });
    robot.rooms = [...robot.rooms, { id: 9, name: "" }];
    const res = await listRooms(env.DB, robot, 2, { preferCache: true });
    expect(res.rooms.map((r) => r.id)).toEqual([3, 5, 7, 9]);
    expect(res.rooms.find((r) => r.id === 5)!.name).toBe("Hallway [main]");
  });

  it("does not repeat a map read that was cut off, unless asked", async () => {
    await putSetting(env.DB, "rooms_map_attempt", { atMs: 1000, mapUid: "77" }, 1000);
    const res = await listRooms(env.DB, robot, 2000, {});
    expect(res.note).toContain("was cut off");
    expect(robot.log.some((l) => l.includes("get_interim_file_url"))).toBe(false);
    const asked = await listRooms(env.DB, robot, 3000, { refresh: true });
    expect(asked.rooms.find((r) => r.id === 7)!.name).toBe("Kitchen");
  });

  it("names given by the owner win over map names", async () => {
    await listRooms(env.DB, robot, 1, { refresh: true });
    await setAlias(env.DB, "77", 3, "kitchen", 2); // the map puts "Kitchen" on room 7, the owner says room 3 is the kitchen
    const res = await listRooms(env.DB, robot, 3, {});
    expect(resolveRooms(["kitchen"], res.rooms).ids).toEqual([3]);
  });
});

describe("resolveRooms", () => {
  const room = (id: number, alias: string | null, map: string | null): Room => ({ id, alias, map_name: map, name: alias ?? map });
  // Ukrainian names on purpose: upper and lower case, spacing and the start of a name must work in other scripts too.
  const rooms = [room(3, null, "Спальня батьків"), room(5, null, "Спальня дітей"), room(7, null, "Приміщення7"), room(8, "коридор", null)];

  it("matches explicit ids, exact names, word-number spacing and unique prefixes", () => {
    expect(resolveRooms(["id 8", "Коридор", "приміщення 7", "спальня д"], rooms)).toEqual({ ids: [8, 7, 5], unknown: [], ambiguous: [] });
    expect(resolveRooms(["ID3", "id: 5"], rooms).ids).toEqual([3, 5]);
  });

  it("never takes a bare number as a robot room id (the numbers in Mi Home's default room names differ)", () => {
    expect(resolveRooms(["3", "8"], rooms)).toEqual({ ids: [], unknown: ["3", "8"], ambiguous: [] });
  });

  it("reports unknown and ambiguous names instead of guessing", () => {
    const r = resolveRooms(["спальня", "гараж"], rooms);
    expect(r.ids).toEqual([]);
    expect(r.unknown).toEqual(["гараж"]);
    expect(r.ambiguous[0]!.candidates.map((c) => c.id)).toEqual([3, 5]);
  });
});
