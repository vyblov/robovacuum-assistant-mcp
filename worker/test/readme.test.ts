// The README and docs/ are what a stranger follows: their commands, names and numbers must be the ones in the files they work on.
import { describe, expect, it } from "vitest";
import changelogRaw from "../../CHANGELOG.md?raw";
import composeRaw from "../../compose.yaml?raw";
import dockerfileRaw from "../../Dockerfile?raw";
import readmeRaw from "../../README.md?raw";
import securityRaw from "../../SECURITY.md?raw";
import demoConfigRaw from "../demo/wrangler.jsonc?raw";
import serverRaw from "../local/server.ts?raw";
import panelRaw from "../public/panel.js?raw";
import buildModelsRaw from "../scripts/build-models.ts?raw";
import connectionRaw from "../scripts/connection.ts?raw";
import pkgText from "../package.json?raw";
import lockText from "../package-lock.json?raw";
import { defaultDeps } from "../src/actions.ts";
import { MODELS, STATUS_SETS } from "../src/models.generated.ts";
import { APP_VERSION } from "../src/name.ts";
import { DEFAULT_CONFIG } from "../src/schedule.ts";
import configRaw from "../wrangler.jsonc?raw";

// Git for Windows gives the files Windows line endings.
const unix = (s: string) => s.replaceAll("\r\n", "\n");
const unixAll = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([f, s]) => [f.replace("../../", ""), unix(s)]));
const [compose, dockerfile, readme, demoConfig, config] = [composeRaw, dockerfileRaw, readmeRaw, demoConfigRaw, configRaw].map(unix) as [string, string, string, string, string];
const pkg = JSON.parse(pkgText) as { version: string; engines: { node: string }; dependencies: Record<string, string>; scripts: Record<string, string> };
/** Every page by its path from the main folder of the project. */
const pages: Record<string, string> = {
  "README.md": readme,
  "SECURITY.md": unix(securityRaw),
  "CHANGELOG.md": unix(changelogRaw),
  ...unixAll(import.meta.glob<string>("../../docs/*.md", { query: "?raw", import: "default", eager: true })),
};
const src = Object.values(unixAll(import.meta.glob<string>("../src/*.ts", { query: "?raw", import: "default", eager: true }))).join("\n");
const page = (name: string) => pages[`docs/${name}.md`]!;
const everything = Object.values(pages).join("\n");
const part = (text: string, title: string) => text.split(`\n## ${title}\n`)[1]!.split("\n## ")[0]!;
/** As GitHub makes them from the headings. */
const anchorsOf = (text: string) => new Set([...text.matchAll(/^#+ (.+)$/gm)].map((m) => m[1]!.toLowerCase().replace(/[^\w\- ]/g, "").replaceAll(" ", "-")));

describe("the setup in the README and in docs/", () => {
  it("creates the database and the namespace so that wrangler fills in the ids itself", () => {
    const creates = page("cloudflare").split("\n").filter((l) => /wrangler (d1|kv namespace) create/.test(l)).map((l) => l.trim());
    expect(creates).toEqual([
      "npx wrangler d1 create robovacuum-assistant-db --binding DB",
      "npx wrangler kv namespace create robovacuum-assistant-oauth --binding OAUTH_KV",
    ]);
    for (const c of creates) expect(config).toContain(`// SET by \`${c}\``);
    expect(config).toContain('"binding": "DB"');
    expect(config).toContain('"binding": "OAUTH_KV"');
    expect(config).toContain('"database_name": "robovacuum-assistant-db"');
  });

  it("asks for the time zone, which is empty until the owner sets it; the demo has a neutral one", () => {
    // In a copy that is already set up both have the owner's values, and the tests must pass there too.
    if (config.includes('"database_id": "00000000-0000-0000-0000-000000000000"')) expect(config).toContain('"TIMEZONE": ""');
    expect(page("cloudflare")).toContain("Set `TIMEZONE`");
    expect(demoConfig).toContain('"TIMEZONE": "Etc/UTC"');
  });

  it("names only scripts that exist, and the Node.js version of package.json", () => {
    const used = [...everything.matchAll(/npm(?:\.cmd)? run ([a-z:]+)/g)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(15);
    for (const name of used) expect(pkg.scripts, name).toHaveProperty(name);
    const versions = [...everything.matchAll(/\[Node\.js\]\([^)]+\) ([\d.]+) or newer/g)].map((m) => `>=${m[1]}`);
    expect(new Set(versions)).toEqual(new Set([pkg.engines.node]));
    expect(JSON.parse(lockText).packages[""].engines).toEqual(pkg.engines);
  });

  it("starts the demo without a question; only the local database is changed without one", () => {
    expect(pkg.scripts.demo).toContain("migrations apply robovacuum-assistant-demo --local --force");
    expect(pkg.scripts["db:migrate:remote"]).not.toContain("--force");
    expect(demoConfig).toContain('"send_metrics": false');
  });

  it("names the settings of the local program as it reads them, and what its build sends to Cloudflare", () => {
    const local = part(page("home"), "With Node.js only");
    for (const name of ["TIMEZONE", "PORT", "PUBLIC_URL"]) {
      expect(local).toContain(`\`${name}\``);
      expect(serverRaw).toContain(`env.${name}`);
    }
    expect(pkg.scripts.local).toContain("npm run build");
    expect(local).toContain("WRANGLER_SEND_METRICS=false");
    expect(dockerfile).toMatch(/\nENV WRANGLER_SEND_METRICS=false\nRUN npm run build\n/);
  });

  it("names the settings of the other sign-ins and of the alerts as all three ways to run the program take them", () => {
    const names = (name: string, pattern: RegExp) => [...page(name).matchAll(pattern)].map(([n]) => n);
    const named = new Set([...names("sign-in", /\b(?:ALLOWED|GITHUB|GOOGLE)_[A-Z_]+/g), ...names("alerts", /\bALERT_[A-Z_]+/g)]);
    const taken = /const PASSED_ON = \[([^\]]*)\]/.exec(serverRaw)![1]!.match(/[A-Z_]+/g)!;
    expect([...named].sort()).toEqual([...taken].sort());
    for (const name of named) {
      expect(config).toContain(name);
      expect(compose).toContain(`\n      ${name}: \${${name}:-`);
    }
  });

  it("tells how to choose the way to the robot, with the flags that the script knows", () => {
    const ways = part(page("home"), "Directly or through the cloud");
    const flags = [.../const WAY_FLAG[^{]*\{([^}]*)\}/.exec(connectionRaw)![1]!.matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]!);
    expect(flags).toHaveLength(3);
    for (const f of flags) expect(ways).toContain(`| \`npm run connection -- ${f}\` |`);
    expect(ways).toContain("`npm run connection -- --ip 192.168.1.50`");
    expect(connectionRaw).toContain('ip: { type: "string" }');
    expect(pkg.scripts.connection).toContain("scripts/connection.ts");
  });

  it("gives the numbers of a start and of the automation as the program has them", () => {
    const { startTimeoutMs, pollMs } = defaultDeps({ TIMEZONE: "" } as Cloudflare.Env);
    expect(part(page("architecture"), "How a start works")).toContain(`every ${pollMs / 1000} seconds, for up to ${startTimeoutMs / 1000} seconds`);

    const text = part(page("architecture"), "How the automation decides");
    expect(/"\*\/(\d+) \* \* \* \*"/.exec(config)![1]).toBe(/Every (\d+) minutes/.exec(text)![1]);
    expect(text).toContain(`${DEFAULT_CONFIG.waitMinutes} minutes ago or more`);
    const hours = [...text.matchAll(/(\d+) hours/g)].map((m) => Number(m[1]));
    expect(hours.length).toBeGreaterThan(2);
    expect(new Set(hours)).toEqual(new Set([DEFAULT_CONFIG.windowMinutes / 60]));
    expect(text).toContain(`a battery below ${/const LOW_BATTERY = (\d+);/.exec(src)![1]} %`);
  });

  it("keeps the data in the same volume with docker run and with Compose, and builds with the newest Node.js in both", () => {
    const volume = /-v ([\w-]+):\/data/.exec(page("home"))![1]!;
    expect(volume).toBe("robovacuum-assistant-data");
    expect(compose).toContain(`\n    name: ${volume}\n`);
    expect(page("update")).toContain(`docker volume rm ${volume}`);
    const builds = [...everything.matchAll(/docker build( [^\n`]+)/g)].map((m) => m[1]!);
    expect(builds.length).toBeGreaterThan(1);
    for (const b of builds) expect(b).toMatch(/^ --pull /);
    expect(compose).toMatch(/\n {4}build:\n {6}context: \.\n(?: {6}#.*\n)* {6}pull: true\n/);
  });

  it("has a target for every link between the pages, and a link to every page on the first one", () => {
    const others = ["LICENSE", "docs", ".github/workflows/tests.yml", "docs/panel-light.png", "docs/panel-dark.png"];
    let links = 0;
    for (const [from, text] of Object.entries(pages)) {
      for (const [, to] of text.matchAll(/\]\((?!https?:)([^)\s]+)\)/g)) {
        links++;
        const [file, anchor] = to!.split("#") as [string, string?];
        const target = file ? new URL(file, `file:///${from}`).pathname.slice(1) : from;
        if (others.includes(target)) continue;
        expect(Object.keys(pages), `${from}: ${to}`).toContain(target);
        if (anchor) expect(anchorsOf(pages[target]!), `${from}: ${to}`).toContain(anchor);
      }
    }
    expect(links).toBeGreaterThan(30);
    for (const name of Object.keys(pages).filter((f) => f !== "README.md")) expect(readme).toContain(`](${name}`);
  });

  it("has the pages, the parts and the steps that other files and pages name", () => {
    const code = [compose, dockerfile, config, serverRaw, buildModelsRaw, src].join("\n");
    const named = [...code.matchAll(/docs\/[\w-]+\.md/g)].map(([f]) => f);
    expect(new Set(named).size).toBeGreaterThan(3);
    for (const f of named) expect(Object.keys(pages)).toContain(f);
    const parts = [...code.matchAll(/"([^"\n]+)" in (docs\/[\w-]+\.md)/g)];
    expect(parts.length).toBeGreaterThan(0);
    for (const [, title, f] of parts) expect(pages[f!]).toContain(`\n## ${title}\n`);

    // What each step is pointed to for.
    const about: Record<string, string> = { 2: "wrangler d1 create", 3: "`TIMEZONE`", 5: "npm run password", 6: "npm run login -- --upload", 8: "Add the connector" };
    const steps = page("cloudflare").split(/\n(?=\d\. )/).slice(1);
    const pointed = [...everything.matchAll(/\[step (\d)[^\]]*\]\((?:docs\/)?cloudflare\.md\)/g)].map((m) => m[1]!);
    expect(new Set(pointed)).toEqual(new Set(Object.keys(about)));
    for (const n of pointed) expect(steps.find((s) => s.startsWith(`${n}. `))).toContain(about[n]);
  });

  it("has a row in the README for each message of the panel that sends people there, with what to run or set", () => {
    const sent = panelRaw.split("\n").filter((l) => l.includes("as the README says"));
    expect(sent.length).toBeGreaterThan(5);
    const rows = readme.split("\n| The panel says |")[1]!.split("\n\n")[0]!.split("\n").filter((l) => l.startsWith("| "));
    const answers: [RegExp, string, string[]][] = [
      [/login is not set up yet|login has expired/, "The Xiaomi login is not set up yet, or has expired", ["npm run login -- --upload", "npm run login"]],
      [/does not answer to the saved key/, "The robot does not answer to the saved key", ["npm run login"]],
      [/time zone of the home is not set|there is no time zone called/, "The time zone is not set, or does not exist", ["TIMEZONE", "npm run deploy"]],
      [/There is no password yet/, "There is no password yet", ["npm run password"]],
    ];
    for (const l of sent) expect(answers.filter(([about]) => about.test(l)), l).toHaveLength(1);
    for (const [about, says, needed] of answers) {
      expect(sent.some((l) => about.test(l)), says).toBe(true);
      for (const n of needed) expect(rows.find((r) => r.startsWith(`| ${says} |`)) ?? "no such row", says).toContain(`\`${n}\``);
    }
    expect(rows).toHaveLength(answers.length);
  });

  it("has one version: in package.json, in the program and in the changelog", () => {
    expect(pkg.version).toBe(APP_VERSION);
    expect(JSON.parse(lockText).version).toBe(APP_VERSION);
    expect(JSON.parse(lockText).packages[""].version).toBe(APP_VERSION);
    // "Unreleased" may stand above it.
    expect(/^## (\d\S*)/m.exec(pages["CHANGELOG.md"]!)![1]).toBe(APP_VERSION);
  });

  it("has a fixed version of Miniflare, as docs/architecture.md says", () => {
    expect(page("architecture")).toContain("its version is fixed in `worker/package.json`");
    expect(pkg.dependencies.miniflare).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("counts the untested models as the table does, and names those whose statuses say less", () => {
    // `npm run models` writes the table between these two lines.
    const [, start, end] = /const \[START, END\] = \["([^"]+)", "([^"]+)"\]/.exec(buildModelsRaw)!;
    for (const marker of [start, end]) expect(page("models")).toContain(`\n${marker}\n`);
    const table = page("models").split(start!)[1]!.split(end!)[0]!;
    const rows = table.split("\n").filter((l) => l.startsWith("| `")).length;
    expect(Object.keys(MODELS)).toHaveLength(rows + 1);
    expect(readme).toContain(`${rows} related Xiaomi models`);
    expect(page("limits")).toContain(`the ${rows} untested models`);
    expect(page("architecture")).toContain(`of the ${rows} other models`);
    const blind = Object.entries(MODELS).filter(([, m]) => !("15" in STATUS_SETS[m.statusSet]!) && !("16" in STATUS_SETS[m.statusSet]!)).map(([code]) => `\`${code.split(".")[2]}\``);
    expect(blind).toHaveLength(5);
    expect(page("models")).toContain(`Five models (${blind.join(", ")}) have no error or mopping status`);
  });
});
