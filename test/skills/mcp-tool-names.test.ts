import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..", "..");
const toolSources = join(root, "packages", "vice-mcp", "src", "mcp", "tools");

test("every MCP tool that a skill names is a public tool", () => {
  const tools = new Set<string>();
  for (const file of readdirSync(toolSources).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))) {
    for (const [, name] of readFileSync(join(toolSources, file), "utf8").matchAll(/"(c64_[a-z][a-z_]*)"/g)) tools.add(name!);
  }
  assert.ok(tools.size > 20, "the tool sources name the tools");
  const skills = join(root, "skills");
  const docs = readdirSync(skills, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".md"));
  for (const doc of docs) {
    for (const [name] of readFileSync(join(skills, doc), "utf8").matchAll(/\bc64_[a-z][a-z_]*/g)) {
      assert.ok(tools.has(name), `${doc} names ${name}, which is not a tool`);
    }
  }
});
