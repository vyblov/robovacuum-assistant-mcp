// Which robots the Worker works with, and what each of them can do.
//
// The Xiaomi X20 Max (d109gl) is the robot this was written for. 37 more models have the same core ids in
// their public specifications (models.generated.ts, built by scripts/build-models.ts). On paper they take
// the same commands, but nobody has tried them. Any other model is refused: nothing is sent to it.
//
// forModel() puts the model's profile between the Worker and the cloud, so the rest of the code can use the
// numbers of the X20 Max:
//   - properties and actions the model does not have are never sent;
//   - the status (2.2) is translated by its name in the specification. One this program does not know
//     becomes a number outside the known ones (isUnfamiliar), which never counts as free or on the dock.
import { MODELS, STATUS_SETS } from "./models.generated.ts";
import type { ActionResult, Download, MiotClient, PropRef, PropSet, PropValue } from "./session.ts";
import type { CloudAnswer } from "./xiaomi.ts";

export type ModelRow = {
  /** Shop name, where the product page has one. */
  name: string | null;
  spec: string;
  /** Of the specification: released, preview or debug. */
  stage: string;
  /** Index in STATUS_SETS. */
  statusSet: number;
  modes: number[];
  passes: number[];
  /** Ids used by the Worker that the model does not have (or has with another meaning): "2.73", "action 2.18". */
  lacks: string[];
};

/** Models tried on a real robot. */
export const VERIFIED: readonly string[] = ["xiaomi.vacuum.d109gl"];

/**
 * In the specification, but not in the robot itself. The X20 Max answers "100% detergent", yet it has no
 * compartment for it: only clean water goes into the tank.
 */
const NOT_IN_ROBOT: Record<string, string[]> = { "xiaomi.vacuum.d109gl": ["18.1", "action 18.1"] };

export type Profile = ModelRow & {
  model: string;
  verified: boolean;
  /** Status number of the robot -> number used in this program. */
  statusOf: (raw: number) => number;
  hasStatus: (status: number) => boolean;
};

/** Status numbers of the X20 Max; the program knows what to do in each of them. */
const KNOWN_STATUS_MAX = 21;
/** Statuses of other models, by their name in the specification. The numbers are this program's own. */
export const OTHER_STATUS: Record<string, number> = {
  StationAssistingCleaning: 122,
  StationAssistingCleaned: 123,
  GoChargeInStationAssistingCleaning: 124,
  SelfChecking: 125,
  Summoning: 126,
  SweepSummoning: 127,
  Sleeping: 128,
  Relocation: 129,
};
export const SLEEPING = OTHER_STATUS.Sleeping!;
/** A number the model's specification does not have, or a name this program does not know: 1000 + the number. */
export const UNKNOWN_STATUS = 1000;

/** A status this program cannot judge: never free, never on the dock, never proof that a clean runs. */
export const isUnfamiliar = (status: number | null): boolean => status !== null && !(status >= 1 && status <= KNOWN_STATUS_MAX);

const REFERENCE_STATUS = new Map(Object.entries(STATUS_SETS[0]!).map(([n, name]) => [name, Number(n)]));

const profiles = new Map<string, Profile>();

/** Null for a model that is not supported. */
export function profileOf(model: string): Profile | null {
  if (!Object.hasOwn(MODELS, model)) return null;
  let p = profiles.get(model);
  if (!p) {
    const row = MODELS[model]!;
    const names = STATUS_SETS[row.statusSet]!;
    const statusOf = (raw: number) => {
      const name = names[raw];
      return (name === undefined ? undefined : (REFERENCE_STATUS.get(name) ?? OTHER_STATUS[name])) ?? UNKNOWN_STATUS + raw;
    };
    const statuses = new Set(Object.keys(names).map((n) => statusOf(Number(n))));
    p = { ...row, lacks: [...row.lacks, ...(NOT_IN_ROBOT[model] ?? [])], model, verified: VERIFIED.includes(model), statusOf, hasStatus: (s) => statuses.has(s) };
    profiles.set(model, p);
  }
  return p;
}

export const hasProp = (p: Pick<ModelRow, "lacks">, ref: PropRef) => !p.lacks.includes(`${ref.siid}.${ref.piid}`);
export const hasAction = (p: Pick<ModelRow, "lacks">, a: { siid: number; aiid: number }) => !p.lacks.includes(`action ${a.siid}.${a.aiid}`);

/** "Xiaomi Robot Vacuum X20 Max (xiaomi.vacuum.d109gl)" */
export const modelLabel = (p: Profile) => (p.name ? `${p.name} (${p.model})` : p.model);

/** Said when the robot is of a model this program does not know. */
export function unsupportedText(model: string): string {
  return `The model ${model || "without a name"} is not supported: this program works only with the Xiaomi Robot Vacuum X20 Max and models with the same commands. Nothing was sent to the robot.`;
}

/** Said to the user for a model nobody has tried; null for a verified one. */
export function untestedNote(p: Profile): string | null {
  if (p.verified) return null;
  return `Nobody has tried the model ${modelLabel(p)} with this program on a real robot yet: the commands come from its public specification. Something may not work or may work differently, and the fault codes may mean something else.`;
}

/** The profile of a supported model; throws for any other. */
export function needProfile(model: string): Profile {
  const p = profileOf(model);
  if (!p) throw new Error(unsupportedText(model));
  return p;
}

/** MIoT's own codes for "no such property" and "no such action", answered here without asking the robot. */
const NO_PROPERTY = -704040003;
const NO_ACTION = -704040005;

class ModelClient implements MiotClient {
  readonly did: string;
  readonly model: string;
  readonly direct: boolean;
  private readonly inner: MiotClient;
  private readonly profile: Profile;

  constructor(inner: MiotClient, profile: Profile) {
    this.inner = inner;
    this.profile = profile;
    this.did = inner.did;
    this.model = inner.model;
    this.direct = !!inner.direct;
  }

  async prepare(): Promise<void> {
    await this.inner.prepare?.();
  }

  private missing(props: PropRef[]): PropValue[] {
    return props.filter((x) => !hasProp(this.profile, x)).map(({ siid, piid }) => ({ siid, piid, code: NO_PROPERTY }));
  }

  async getProps(props: PropRef[]): Promise<PropValue[]> {
    const known = props.filter((x) => hasProp(this.profile, x));
    const got = known.length ? await this.inner.getProps(known) : [];
    const translated = got.map((r) => {
      if (Number(r.siid) !== 2 || Number(r.piid) !== 2 || r.value === undefined || r.value === null || r.value === "") return r;
      const raw = Number(r.value);
      return Number.isInteger(raw) ? { ...r, value: this.profile.statusOf(raw) } : { ...r, value: undefined };
    });
    return [...translated, ...this.missing(props)];
  }

  async setProps(props: PropSet[]): Promise<PropValue[]> {
    const known = props.filter((x) => hasProp(this.profile, x));
    return [...(known.length ? await this.inner.setProps(known) : []), ...this.missing(props)];
  }

  async action(siid: number, aiid: number, input: unknown[]): Promise<ActionResult> {
    return hasAction(this.profile, { siid, aiid }) ? this.inner.action(siid, aiid, input) : { code: NO_ACTION };
  }

  call(path: string, body: unknown): Promise<CloudAnswer> {
    return this.inner.call(path, body);
  }

  download(url: string): Promise<Download> {
    return this.inner.download(url);
  }
}

/** The client as the rest of the Worker uses it. Throws for a model that is not supported, before anything is sent. */
export function forModel(client: MiotClient): MiotClient {
  return client instanceof ModelClient ? client : new ModelClient(client, needProfile(client.model));
}
