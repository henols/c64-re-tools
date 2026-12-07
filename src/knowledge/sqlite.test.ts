import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

import { isSqliteWarning } from "./sqlite.ts";

test("isSqliteWarning matches only the node:sqlite ExperimentalWarning", () => {
  assert.equal(isSqliteWarning("SQLite is an experimental feature and might change at any time", "ExperimentalWarning"), true);
  assert.equal(isSqliteWarning("SQLite is an experimental feature", { type: "ExperimentalWarning" }), true);
  assert.equal(isSqliteWarning("Type Stripping is an experimental feature", "ExperimentalWarning"), false);
  assert.equal(isSqliteWarning("SQLite is slow", "Warning"), false);
  assert.equal(isSqliteWarning("SQLite is slow"), false);
});

test("loading the database prints no SQLite warning and keeps other warnings", () => {
  const script = [
    'import { DatabaseSync } from "./src/knowledge/sqlite.ts";',
    'new DatabaseSync(":memory:").close();',
    'process.emitWarning("other warning");',
    'process.emitWarning("Another feature is experimental", "ExperimentalWarning");',
  ].join("\n");
  const run = spawnSync(process.execPath, [...process.execArgv, "--input-type=module", "-e", script], { cwd: new URL("../..", import.meta.url), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stderr, /SQLite/i);
  assert.match(run.stderr, /other warning/);
  assert.match(run.stderr, /Another feature is experimental/);
});
