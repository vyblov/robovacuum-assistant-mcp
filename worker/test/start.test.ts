// What the looks at the robot after a start command mean, without a robot. Whole starts are in the other tests.
import { describe, expect, it } from "vitest";
import { type Check, judgeLook, type Look, NO_LOOK, type StartRequest } from "../src/start.ts";

const NO_WATER = 210030;
const STUCK = 210009;
const SLEEPING = 128;
/** On the dock, the last job was 45 m² in 45 minutes. */
const DOCK: Look = { status: 9, faults: [], mark: { area: 45, timeS: 2700 }, config: "{}" };
const room = (mode: number) => JSON.stringify({ rooms: [3], clean_mode: mode });

type Case = { req?: StartRequest; before?: Partial<Look>; looks: Partial<Look>[]; allowSleeping?: boolean };
/** Each look shows the robot as before the command, except for what is given. */
function see({ req = { mode: 3 }, before = {}, looks, allowSleeping = true }: Case): Check {
  const first = { ...DOCK, ...before };
  const baseline = { req, before: first, expected: { 1: [4], 2: [17], 3: [16], 4: [4, 16, 17] }[req.mode], allowSleeping };
  return looks.reduce<Check>((last, x) => judgeLook({ ...first, ...x }, last, baseline), NO_LOOK);
}
const dry: StartRequest = { mode: 1 };
const kitchen: StartRequest = { mode: 3, rooms: [3] };

describe("what the looks after a start command mean", () => {
  const rows: [what: string, seen: Case, expected: Partial<Check>][] = [
    ["it stands on the dock as before", { looks: [{}] }, { progress: "none", free: true }],
    ["it is on the floor", { looks: [{ status: 16 }] }, { progress: "running", wrongMode: null }],
    ["it vacuums, though a wet clean was asked for", { looks: [{ status: 4 }] }, { progress: "running", wrongMode: { text: "vacuuming", status: 4 } }],
    ["the dock begins to work: a wet start begins like that", { looks: [{ status: 7 }] }, { progress: "reacted", station: true, free: false }],
    ["the dock works after a dry start: that is something else, but it is busy", { req: dry, looks: [{ status: 7 }] }, { progress: "none", free: false }],
    ["the dock worked before the start too", { before: { status: 7 }, looks: [{}] }, { progress: "none" }],
    ["the dock worked, then there is no water", { looks: [{ status: 7 }, { faults: [NO_WATER] }] }, { progress: "reacted", faults: [NO_WATER] }],
    ["no water was listed before; the dock still works", { before: { faults: [NO_WATER] }, looks: [{ status: 7 }] }, { progress: "reacted", faults: [] }],
    ["no water was listed before, and the robot is back in error", { before: { faults: [NO_WATER] }, looks: [{ status: 7 }, { status: 15 }] }, { faults: [NO_WATER] }],
    ["a fault, but the list did not read before the start", { before: { faults: null }, looks: [{ status: 7, faults: [NO_WATER] }] }, { progress: "reacted", faults: [] }],
    ["a fault without any reaction", { looks: [{ faults: [STUCK] }] }, { progress: "none", faults: [] }],
    ["it drives home: it set off, and somebody sent it back", { looks: [{ status: 6 }] }, { progress: "set_off" }],
    ["it drives home while the robot's list has a new fault", { looks: [{ status: 6, faults: [STUCK] }] }, { progress: "set_off", faults: [STUCK] }],
    ["it was driving home before the start", { before: { status: 6 }, looks: [{}] }, { progress: "none" }],
    ["it was going to charge before the start, and drives home now", { before: { status: 13 }, looks: [{ status: 6 }] }, { progress: "none" }],
    ["it is on the dock with a new last job", { looks: [{ mark: { area: 1, timeS: 20 } }] }, { progress: "set_off" }],
    ["a new last job, and the status does not read", { looks: [{ status: null, mark: { area: 1, timeS: 20 } }] }, { progress: "reacted", free: false }],
    ["a new last job, and then nothing reads any more", { looks: [{ status: null, mark: { area: 1, timeS: 20 } }, { status: null, mark: { area: null, timeS: null } }] }, { progress: "reacted" }],
    ["nothing reads", { looks: [{ status: null, mark: { area: null, timeS: null } }] }, { progress: "none", free: false }],
    ["a state nobody knows, then the dock", { looks: [{ status: 1005 }, {}] }, { progress: "reacted", odd: true }],
    ["asleep, and the owner asked for the start", { looks: [{ status: SLEEPING }] }, { progress: "none", odd: false }],
    ["asleep, and the automation asked", { looks: [{ status: SLEEPING }], allowSleeping: false }, { progress: "reacted", odd: true }],
    ["a room clean: 2.40 lists the room, and the robot has left its status", { req: kitchen, looks: [{ status: 13, config: room(3) }] }, { progress: "running", wrongMode: null }],
    ["a room clean: 2.40 lists the room, and the robot stands", { req: kitchen, looks: [{ config: room(3) }] }, { progress: "none" }],
    ["a room clean: 2.40 is the old one", { req: kitchen, before: { config: room(3) }, looks: [{ status: 5, config: room(3) }] }, { progress: "none" }],
    ["a room clean while the dock works", { req: kitchen, looks: [{ status: 7, config: room(3) }] }, { progress: "reacted", station: true }],
    ["a dry room clean while the dock works", { req: { ...kitchen, mode: 1 }, looks: [{ status: 7, config: room(1) }] }, { progress: "reacted", station: true }],
    ["the dock works for a room clean in another mode, and then 2.40 does not read", { req: kitchen, looks: [{ status: 7, config: room(1) }, { status: 7, config: null }] }, { progress: "reacted", wrongMode: { text: "dry (vacuum only)", status: 4, mode: 1 } }],
    ["a room clean in another mode", { req: kitchen, looks: [{ status: 16, config: room(1) }] }, { progress: "running", wrongMode: { text: "dry (vacuum only)", status: 4, mode: 1 } }],
  ];
  for (const [what, seen, expected] of rows) it(what, () => expect(see(seen)).toMatchObject(expected));
});
