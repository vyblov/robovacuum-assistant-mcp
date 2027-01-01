// The home version and Cloudflare must make the same tables. Run: npm run test:local
// Not in server.test.ts: with a file that is split wrongly the program does not start, and no test there gets to say why.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readD1Migrations } from "@cloudflare/vitest-plugin";
import { statementsOf } from "./server.ts";

/** A statement in one line and without remarks. What stands in quotes stays, also if it looks like a remark. */
const plain = (sql: string) => sql.replace(/('[^']*'|"[^"]*")|--.*/g, "$1").replace(/\s+/g, " ").replace(/^ |[ ;]+$/g, "");

const dir = path.resolve(import.meta.dirname, "../migrations");

test("no migration file is split into other statements than by Cloudflare", async () => {
  const files = await readD1Migrations(dir);
  assert.ok(files.length >= 2);
  for (const { name, queries } of files) assert.deepEqual({ name, statements: statementsOf(readFileSync(path.join(dir, name), "utf8")).map(plain) }, { name, statements: queries.map(plain) });
});

test("the number of tries that an older version kept among the words gets its own column", () => {
  const db = new DatabaseSync(":memory:");
  const apply = (name: string) => statementsOf(readFileSync(path.join(dir, name), "utf8")).forEach((x) => db.exec(x));
  /** As version 0.1.0 writes a slot. */
  const add = (key: string, outcome: string, detail: string | null) => db.prepare("INSERT OR IGNORE INTO slots (key, at_ms, outcome, detail, decided_ms) VALUES (?, 1, ?, ?, 1)").run(key, outcome, detail);
  apply("0001_init.sql");
  add("a", "retry", "2");
  add("b", "starting", "1");
  add("c", "starting", null);
  add("d", "not_started", "210030");
  add("e", "skipped", "no data");
  apply("0003_slot_tries.sql");
  add("f", "retry", "1"); // somebody went back to the older version
  assert.deepEqual(
    db.prepare("SELECT key, detail, tries FROM slots ORDER BY key").all().map((r) => Object.values(r)),
    [["a", null, 2], ["b", null, 1], ["c", null, 0], ["d", "210030", 0], ["e", "no data", 0], ["f", "1", 0]],
  );
  db.close();
});
