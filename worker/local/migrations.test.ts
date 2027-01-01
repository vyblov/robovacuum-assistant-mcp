// The home version and Cloudflare must make the same tables. Run: npm run test:local
// Not in server.test.ts: with a file that is split wrongly the program does not start, and no test there gets to say why.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { statementsOf } from "./server.ts";

/** A statement in one line and without remarks. What stands in quotes stays, also if it looks like a remark. */
const plain = (sql: string) => sql.replace(/('[^']*'|"[^"]*")|--.*/g, "$1").replace(/\s+/g, " ").replace(/^ |[ ;]+$/g, "");

test("no migration file is split into other statements than by Cloudflare", async () => {
  const dir = path.resolve(import.meta.dirname, "../migrations");
  const files = await readD1Migrations(dir);
  assert.ok(files.length >= 2);
  for (const { name, queries } of files) assert.deepEqual({ name, statements: statementsOf(readFileSync(path.join(dir, name), "utf8")).map(plain) }, { name, statements: queries.map(plain) });
});
