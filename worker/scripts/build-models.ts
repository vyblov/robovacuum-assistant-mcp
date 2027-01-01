// Builds src/models.generated.ts and the model table in ../docs/models.md from the public MIoT specifications.
//
//   npm run models        (needs the internet; talks only to miot-spec.org and home.miot-spec.com)
//
// A model belongs to the family when every id the Worker cannot do without (CORE) has the same meaning in
// its specification as in that of the X20 Max. Every other id the Worker uses is compared one by one, and
// the ones that are missing or differ are listed as `lacks`: the Worker then leaves that function out.
// This is a comparison on paper. It does not show that a robot of that model really behaves so.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModelRow } from "../src/models.ts";
import { OTHER_STATUS } from "../src/models.ts";
import { A, CONSUMABLES, missingFunctions, P, ROOM_IDS_PIID } from "../src/vacuum.ts";

const SPEC = "https://miot-spec.org/miot-spec-v2";
const PRODUCT = "https://home.miot-spec.com/spec/";
const REFERENCE = "xiaomi.vacuum.d109gl";
/** An entry of the catalogue that is not a product. */
const SKIP = ["xiaomi.vacuum.test1"];

type Prop = { iid: number; type: string; format: string; access: string[]; unit?: string; "value-list"?: { value: number; description: string }[] };
type Action = { iid: number; type: string; in: number[] };
type Spec = { services: { iid: number; type: string; properties?: Prop[]; actions?: Action[] }[] };
type Entry = { model: string; version: number; type: string; status: string };

const id = (siid: number, iid: number) => `${siid}.${iid}`;
const nameOf = (urn: string) => urn.split(":")[3];
const props = [...Object.values(P).map((p) => id(p.siid, p.piid)), id(2, ROOM_IDS_PIID)];
const actions = Object.values(A).map((a) => id(a.siid, a.aiid));
for (const c of Object.values(CONSUMABLES)) {
  props.push(id(c.siid, 1), ...(c.hours ? [id(c.siid, 2)] : []));
  actions.push(id(c.siid, 1));
}
const CORE_PROPS = [P.status, P.mode, P.suction, P.water, P.rooms, P.faultIds, P.battery].map((p) => id(p.siid, p.piid)).concat(id(2, ROOM_IDS_PIID));
const CORE_ACTIONS = [A.start, A.stop, A.dock, A.pause, A.resume, A.roomClean].map((a) => id(a.siid, a.aiid));

const find = <K extends "properties" | "actions">(s: Spec, key: string, kind: K) => {
  const [siid, iid] = key.split(".").map(Number);
  const list = s.services.find((v) => v.iid === siid)?.[kind] as (K extends "properties" ? Prop : Action)[] | undefined;
  return list?.find((x) => x.iid === iid);
};
const values = (s: Spec, key: string) => Object.fromEntries((find(s, key, "properties")?.["value-list"] ?? []).map((v) => [v.value, v.description]));

/** The same property: name, format, unit, and at least the same access. */
function sameProp(s: Spec, ref: Spec, key: string): boolean {
  const a = find(s, key, "properties");
  const b = find(ref, key, "properties");
  return !!a && !!b && nameOf(a.type) === nameOf(b.type) && a.format === b.format && (a.unit ?? "") === (b.unit ?? "") && b.access.every((x) => a.access.includes(x));
}
function sameAction(s: Spec, ref: Spec, key: string): boolean {
  const a = find(s, key, "actions");
  const b = find(ref, key, "actions");
  return !!a && !!b && nameOf(a.type) === nameOf(b.type) && a.in.join() === b.in.join();
}
/** The numbers of a value list that mean the same as in the reference. */
const sameValues = (s: Spec, ref: Spec, key: string) => {
  const own = values(s, key);
  return Object.entries(values(ref, key)).filter(([v, d]) => own[v] === d).map(([v]) => Number(v));
};

function row(s: Spec, ref: Spec, e: Entry, name: string | null, statusSets: Record<string, string>[]): ModelRow | null {
  if (!CORE_PROPS.every((k) => sameProp(s, ref, k)) || !CORE_ACTIONS.every((k) => sameAction(s, ref, k))) return null;
  const key = (p: { siid: number; piid: number }) => id(p.siid, p.piid);
  const modes = sameValues(s, ref, key(P.mode));
  const water = sameValues(s, ref, key(P.water));
  if (!modes.includes(1) || sameValues(s, ref, key(P.suction)).length !== 4 || ![1, 2, 3].every((n) => water.includes(n))) return null;
  const lacks = props.filter((k) => !sameProp(s, ref, k)).concat(actions.filter((k) => !sameAction(s, ref, k)).map((k) => `action ${k}`));
  // "Avoid" must be value 1, or the property is of no use here.
  if (!lacks.includes(key(P.carpetMethod)) && !sameValues(s, ref, key(P.carpetMethod)).includes(1)) lacks.push(key(P.carpetMethod));
  const statuses = values(s, key(P.status));
  let set = statusSets.findIndex((x) => JSON.stringify(x) === JSON.stringify(statuses));
  if (set < 0) set = statusSets.push(statuses) - 1;
  const passes = lacks.includes(key(P.passes)) ? [] : sameValues(s, ref, key(P.passes));
  return { name, spec: e.type, stage: e.status, statusSet: set, modes, passes, lacks };
}

async function json<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return (await r.json()) as T;
}
/** What the numbers written in src/vacuum.ts mean. A specification of the X20 Max that says otherwise needs a look at the code, not a new table. */
const MEANING: [{ siid: number; piid: number }, Record<number, string>][] = [
  [P.status, { 1: "Idle", 2: "Charging", 4: "Sweeping", 5: "Paused", 9: "Charged", 14: "StationWorking", 15: "Error" }],
  [P.mode, { 1: "Sweep", 2: "Mop", 3: "Sweep Mop", 4: "Sweep Before Mopping" }],
  [P.suction, { 1: "Silent", 2: "Basic", 3: "Strong", 4: "Full Speed" }],
  [P.water, { 1: "Level1", 2: "Level2", 3: "Level3" }],
  [P.carpetMethod, { 1: "Avoid" }],
];

/** The shop name from the product page, or null: some models have no name there. */
async function productName(model: string): Promise<string | null> {
  const r = await fetch(PRODUCT + model);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${PRODUCT}${model}: HTTP ${r.status}`);
  const names = [...(await r.text()).matchAll(/"name":\s*"([^"]{2,90})"/g)].map((m) => m[1]!);
  return names.find((n) => !n.includes("MIOT Home") && !n.includes("技术规格")) ?? null;
}
async function each<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => { for (let i = next++; i < items.length; i = next++) out[i] = await fn(items[i]!); }));
  return out;
}

const { instances } = await json<{ instances: Entry[] }>(`${SPEC}/instances?status=all`);
const latest = new Map<string, Entry>();
for (const e of instances) {
  if (!/^xiaomi\.vacuum\.[a-z0-9]+$/.test(e.model) || SKIP.includes(e.model)) continue;
  if ((latest.get(e.model)?.version ?? 0) < e.version) latest.set(e.model, e);
}
const entries = [...latest.values()].sort((a, b) => a.model.localeCompare(b.model, "en"));
const specs = await each(entries, 6, (e) => json<Spec>(`${SPEC}/instance?type=${e.type}`));
const ref = specs[entries.findIndex((e) => e.model === REFERENCE)]!;
for (const [p, names] of MEANING) {
  const own = values(ref, id(p.siid, p.piid));
  for (const [n, name] of Object.entries(names)) {
    if (own[n] !== name) throw new Error(`${REFERENCE} ${id(p.siid, p.piid)}: ${n} is "${own[n]}", expected "${name}". Nothing was written.`);
  }
}
// The reference status list comes first, so it is always set 0.
const statusSets: Record<string, string>[] = [values(ref, id(P.status.siid, P.status.piid))];
const family = entries.map((e, i) => ({ e, row: row(specs[i]!, ref, e, null, statusSets) })).filter((x): x is { e: Entry; row: ModelRow } => x.row !== null);
const names = await each(family, 4, ({ e }) => productName(e.model));
family.forEach((x, i) => { x.row.name = names[i]!; });

const here = path.dirname(fileURLToPath(import.meta.url));
writeFileSync(
  path.join(here, "../src/models.generated.ts"),
  `// Generated by scripts/build-models.ts from ${SPEC} (names: ${PRODUCT}<model>). Do not edit.
import type { ModelRow } from "./models.ts";

/** Status numbers (2.2) and their names in the specification. */
export const STATUS_SETS: readonly Readonly<Record<number, string>>[] = [
${statusSets.map((s) => `  ${JSON.stringify(s)},`).join("\n")}
];

export const MODELS: Readonly<Record<string, ModelRow>> = {
${family.map(({ e, row }) => `  ${JSON.stringify(e.model)}: ${JSON.stringify(row)},`).join("\n")}
};
`,
);

const tableFile = path.join(here, "../../docs/models.md");
const page = readFileSync(tableFile, "utf8");
const [START, END] = ["<!-- models:start (written by `npm run models`) -->", "<!-- models:end -->"];
const [a, b] = [page.indexOf(START), page.indexOf(END)];
if (a < 0 || b < a) throw new Error("docs/models.md has no model table markers.");
const table = family
  .filter(({ e }) => e.model !== REFERENCE)
  .map(({ e, row }) => `| \`${e.model.split(".")[2]}\` | ${row.name ?? ""} | ${row.stage} | ${missingFunctions(row).join(", ")} |`);
writeFileSync(
  tableFile,
  `${page.slice(0, a)}${START}\n| Code | Name | Specification | Left out: not in its specification |\n|---|---|---|---|\n${table.join("\n")}\n${page.slice(b)}`,
);
const known = new Set([...Object.values(statusSets[0]!), ...Object.keys(OTHER_STATUS)]);
const strange = [...new Set(statusSets.flatMap((s) => Object.values(s)))].filter((n) => !known.has(n));
if (strange.length) console.log(`Statuses src/models.ts does not know (they count as unknown): ${strange.join(", ")}`);
console.log(`${entries.length} models compared, ${family.length} in the family, ${statusSets.length} status lists.`);
