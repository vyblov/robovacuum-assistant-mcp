// The README is what a stranger follows: its commands and names must be the ones in the files they work on.
import { describe, expect, it } from "vitest";
import composeRaw from "../../compose.yaml?raw";
import dockerfileRaw from "../../Dockerfile?raw";
import readmeRaw from "../../README.md?raw";
import demoConfigRaw from "../demo/wrangler.jsonc?raw";
import connectionRaw from "../scripts/connection.ts?raw";
import pkgText from "../package.json?raw";
import lockText from "../package-lock.json?raw";
import { MODELS, STATUS_SETS } from "../src/models.generated.ts";
import configRaw from "../wrangler.jsonc?raw";

// Git for Windows gives the files Windows line endings.
const [compose, dockerfile, readme, demoConfig, config] = [composeRaw, dockerfileRaw, readmeRaw, demoConfigRaw, configRaw].map((s) => s.replaceAll("\r\n", "\n")) as [string, string, string, string, string];
const pkg = JSON.parse(pkgText) as { engines: { node: string }; scripts: Record<string, string> };
const section = (title: string) => readme.split(`\n## ${title}\n`)[1]!.split("\n## ")[0]!;

describe("the setup in the README", () => {
  it("creates the database and the namespace so that wrangler fills in the ids itself", () => {
    const creates = readme.split("\n").filter((l) => /wrangler (d1|kv namespace) create/.test(l)).map((l) => l.trim());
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
    expect(section("Setup from zero")).toMatch(/Set `TIMEZONE` to the time zone of your home/);
    expect(demoConfig).toContain('"TIMEZONE": "Etc/UTC"');
  });

  it("names only scripts that exist, and the Node.js version of package.json", () => {
    const used = [...readme.matchAll(/npm(?:\.cmd)? run ([a-z:]+)/g)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(15);
    for (const name of used) expect(pkg.scripts, name).toHaveProperty(name);
    const versions = [...readme.matchAll(/\[Node\.js\]\([^)]+\) ([\d.]+) or newer/g)].map((m) => `>=${m[1]}`);
    expect(new Set(versions)).toEqual(new Set([pkg.engines.node]));
    expect(JSON.parse(lockText).packages[""].engines).toEqual(pkg.engines);
  });

  it("starts the demo without a question; only the local database is changed without one", () => {
    expect(pkg.scripts.demo).toContain("migrations apply robovacuum-assistant-demo --local --force");
    expect(pkg.scripts["db:migrate:remote"]).not.toContain("--force");
    expect(demoConfig).toContain('"send_metrics": false');
  });

  it("says which settings of the local program last, and what its build sends to Cloudflare", () => {
    const local = readme.split("\n### With Node.js only\n")[1]!.split("\n### ")[0]!;
    expect(local).toMatch(/The program remembers this time zone/);
    expect(local).toMatch(/remembers only `TIMEZONE`: set the others, such as `PORT` and `PUBLIC_URL`, before every start/);
    expect(readme).toMatch(/\*\*Update with Node\.js only:\*\*.*`PORT`, `PUBLIC_URL` or another variable, set it again/);
    expect(pkg.scripts.local).toContain("npm run build");
    expect(local).toContain("WRANGLER_SEND_METRICS=false");
    expect(dockerfile).toMatch(/\nENV WRANGLER_SEND_METRICS=false\nRUN npm run build\n/);
  });

  it("tells how to choose the way to the robot, with the flags that the script knows", () => {
    const ways = readme.split("\n### Directly or through the cloud\n")[1]!.split("\n### ")[0]!;
    const flags = [.../const WAY_FLAG[^{]*\{([^}]*)\}/.exec(connectionRaw)![1]!.matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]!);
    expect(flags).toHaveLength(3);
    for (const f of flags) expect(ways).toContain(`| \`npm run connection -- ${f}\` |`);
    expect(ways).toContain("`npm run connection -- --ip 192.168.1.50`");
    expect(connectionRaw).toContain('ip: { type: "string" }');
    expect(pkg.scripts.connection).toContain("scripts/connection.ts");
  });

  it("keeps the new half of wrangler.jsonc after a conflict, with the owner's values in it", () => {
    expect(section("Update and removal")).toMatch(/Put your two ids, `TIMEZONE` and the `ALLOWED_` values into the new part\. Then delete your old part/);
    for (const name of ["ALLOWED_GITHUB_ID", "ALLOWED_GITHUB_LOGIN"]) expect(config).toContain(`"${name}"`);
  });

  it("tells of the automation what the program does with a low battery, a stop or another clean, and when it writes nothing", () => {
    const text = readme.split("\n### How the automation decides\n")[1]!.split("\n### ")[0]!;
    const [before, diagram, after] = text.split(/```(?:mermaid)?\n/) as [string, string, string];
    expect(before).toMatch(/the history may say nothing about that clean/);
    expect(diagram).not.toMatch(/battery/i); // it does not end in "do nothing"
    expect(after).toMatch(/battery below 20 %.*at the last check of the 3 hours it starts anyway/);
    // Whose clean it was is not known (handleSlot), so the diagram does not call it the scheduled one.
    expect(diagram).toContain('fine["Write: the robot was cleaning<br/>at about that time,<br/>so no dry clean"]');
    expect(after).toMatch(/stop or pause the robot, or send it to the dock, through the program at or after the time of a scheduled clean, no dry clean starts.*even if your command was meant for another clean/);
  });

  it("keeps the data in the same volume with docker run and with Compose", () => {
    const volume = /-v ([\w-]+):\/data/.exec(readme)![1]!;
    expect(volume).toBe("robovacuum-assistant-data");
    expect(compose).toContain(`\n    name: ${volume}\n`);
    expect(readme).toContain(`docker volume rm ${volume}`);
  });

  it("has a target for every link inside the page, and the parts that other files point to", () => {
    const anchors = new Set([...readme.matchAll(/^#+ (.+)$/gm)].map((m) => m[1]!.toLowerCase().replace(/[^\w\- ]/g, "").replaceAll(" ", "-")));
    const links = [...readme.matchAll(/\]\(#([^)]+)\)/g)].map((m) => m[1]!);
    expect(links.length).toBeGreaterThan(5);
    for (const l of links) expect(anchors).toContain(l);
    expect(dockerfile).toContain('"Without Cloudflare"');
    expect(anchors).toContain("without-cloudflare");
    expect(anchors).toContain("from-a-phone-and-from-claude"); // compose.yaml
    expect(readme).toContain("(step 6; without Cloudflare: `npm run login`)");
    expect(section("Setup from zero")).toMatch(/\n6\. Sign in to Xiaomi[^]*\n8\. Add the connector/);
  });

  it("counts the untested models as the table does, and names those whose statuses say less", () => {
    const table = readme.split("<!-- models:start")[1]!.split("<!-- models:end -->")[0]!;
    const rows = table.split("\n").filter((l) => l.startsWith("| `")).length;
    expect(Object.keys(MODELS)).toHaveLength(rows + 1);
    expect(readme).toContain(`${rows} related Xiaomi models`);
    expect(readme).toContain(`the ${rows} untested models`);
    const blind = Object.entries(MODELS).filter(([, m]) => !("15" in STATUS_SETS[m.statusSet]!) && !("16" in STATUS_SETS[m.statusSet]!)).map(([code]) => `\`${code.split(".")[2]}\``);
    expect(blind).toHaveLength(5);
    expect(readme).toContain(`Five models (${blind.join(", ")}) have no error or mopping status`);
  });
});
