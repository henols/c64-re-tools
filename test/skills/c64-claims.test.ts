// Artifact provenance and evidence-scoped claims, run through the
// c64-knowledge script. The artifacts are synthetic: they stand for two
// cracked releases of one game and, later, an authenticated original.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { readEnvelope } from "../kit.ts";

const script = resolve(import.meta.dirname, "../../skills/c64-knowledge/scripts/knowledge.ts");
const projects: string[] = [];
after(() => {
  for (const project of projects) rmSync(project, { recursive: true, force: true });
});

function knowledge(root: string, ...args: string[]): { status: number | null; json: Record<string, unknown> } {
  const run = spawnSync(process.execPath, [...process.execArgv, script, ...args], { cwd: root, encoding: "utf8" });
  assert.equal(run.stderr, "", run.stderr);
  const { json } = readEnvelope(run.stdout, run.status);
  return { status: run.status, json: json as Record<string, unknown> };
}

const refusal = (result: { json: Record<string, unknown> }) => String((result.json.error as { message: string }).message);

function bruceLee(): string {
  const root = mkdtempSync(join(tmpdir(), "c64-re-tools-claims-"));
  projects.push(root);
  writeFileSync(join(root, "crack_a.prg"), Buffer.from([0x00, 0x08, 1, 2, 3, 4]));
  writeFileSync(join(root, "crack_b.prg"), Buffer.from([0x00, 0x08, 1, 2, 3, 4]));
  writeFileSync(join(root, "compare.json"), '{"outcome":"PASS"}');
  assert.equal(knowledge(root, "artifact", "CRACK_A", "--file", "crack_a.prg", "--type", "cracked-release").status, 0);
  assert.equal(knowledge(root, "artifact", "CRACK_B", "--file", "crack_b.prg", "--type", "cracked-release", "--lineage", "Possibly the same cracker as CRACK_A.").status, 0);
  assert.equal(knowledge(root, "comparison", "CMP_A_B", "--operation", "compare-prg", "--inputs", "CRACK_A,CRACK_B", "--ranges", "$0800-$0fff", "--outcome", "PASS", "--file", "compare.json").status, 0);
  return root;
}

test("authenticity is unknown by default and does not block reverse engineering", () => {
  const root = bruceLee();
  const artifacts = (knowledge(root, "artifacts").json.artifacts as { listed: Array<{ authenticity: string }> }).listed;
  assert.deepEqual(artifacts.map((row) => row.authenticity), ["unknown", "unknown"]);
  assert.equal(knowledge(root, "rename", "$0810", "main_loop", "--kind", "routine").status, 0);
  assert.equal(knowledge(root, "audit").status, 0);
});

test("a shared lineage supports an inferred claim and cannot support an authenticity claim", () => {
  const root = bruceLee();
  const lineage = ["claim", "SHARED_LINEAGE", "--statement", "Both cracks share a lineage.", "--scope", "$0800-$0fff of CRACK_A and CRACK_B", "--class", "inferred", "--support", "CMP_A_B", "--limitations", "No commercial original was examined."];
  assert.equal(knowledge(root, ...lineage).status, 0);
  assert.equal(knowledge(root, "audit").status, 0);
  const original = ["claim", "IS_ORIGINAL", "--statement", "CRACK_A is the commercial original.", "--scope", "CRACK_A", "--class", "inferred", "--asserts", "authentication", "--support", "CRACK_A,CMP_A_B"];
  assert.equal(knowledge(root, ...original).status, 0);
  assert.match(refusal(knowledge(root, "audit")), /authenticity-unsupported: claim IS_ORIGINAL/);
});

test("an authenticated original supports the stronger claim", () => {
  const root = bruceLee();
  writeFileSync(join(root, "original.prg"), Buffer.from([0x00, 0x08, 1, 2, 3, 4]));
  assert.equal(knowledge(root, "artifact", "ORIGINAL", "--file", "original.prg", "--type", "commercial-disk", "--authenticity", "authenticated").status, 0);
  const claim = ["claim", "IS_ORIGINAL", "--statement", "ORIGINAL is the commercial original.", "--scope", "ORIGINAL", "--class", "derived", "--asserts", "authentication", "--support", "ORIGINAL"];
  assert.equal(knowledge(root, ...claim).status, 0);
  assert.equal(knowledge(root, "audit").status, 0);
});

test("a changed or missing evidence file cannot give a passing audit", () => {
  const root = bruceLee();
  const claim = ["claim", "SAME_BYTES", "--statement", "The load areas are equal.", "--scope", "$0800-$0fff", "--class", "observed", "--asserts", "byte-identity", "--support", "CMP_A_B"];
  assert.equal(knowledge(root, ...claim).status, 0);
  assert.equal(knowledge(root, "audit").status, 0);
  writeFileSync(join(root, "compare.json"), '{"outcome":"FAIL"}');
  assert.match(refusal(knowledge(root, "audit")), /stale-comparison: comparison CMP_A_B/);
  writeFileSync(join(root, "compare.json"), '{"outcome":"PASS"}');
  assert.equal(knowledge(root, "audit").status, 0);
  writeFileSync(join(root, "crack_a.prg"), Buffer.from([0x00, 0x08, 9]));
  assert.match(refusal(knowledge(root, "audit")), /artifact-hash-mismatch: artifact CRACK_A/);
  rmSync(join(root, "crack_b.prg"));
  assert.match(refusal(knowledge(root, "audit")), /artifact-file-missing: artifact CRACK_B/);
});

test("a comparison that an input change makes stale, or that has no input hashes, is stale until it runs again", () => {
  const root = bruceLee();
  const claim = ["claim", "SAME_BYTES", "--statement", "The load areas are equal.", "--scope", "$0800-$0fff", "--class", "observed", "--asserts", "byte-identity", "--support", "CMP_A_B"];
  assert.equal(knowledge(root, ...claim).status, 0);
  assert.equal(knowledge(root, "audit").status, 0);
  writeFileSync(join(root, "crack_a.prg"), Buffer.from([0x00, 0x08, 9]));
  assert.equal(knowledge(root, "artifact", "CRACK_A", "--file", "crack_a.prg", "--type", "cracked-release").status, 0);
  assert.match(refusal(knowledge(root, "audit")), /stale-comparison: comparison CMP_A_B: The input CRACK_A is not the artifact that the comparison used\. Run the comparison again with compare --record CMP_A_B/);
  assert.equal(knowledge(root, "comparison", "CMP_A_B", "--operation", "compare-prg", "--inputs", "CRACK_A,CRACK_B", "--ranges", "$0800-$0fff", "--outcome", "PASS", "--file", "compare.json").status, 0);
  assert.equal(knowledge(root, "audit").status, 0);

  const file = join(root, ".c64-re-tools", "knowledge", "comparisons.jsonl");
  const legacy = readFileSync(file, "utf8").trim().split("\n").map((line) => {
    const row = JSON.parse(line) as Record<string, unknown>;
    delete row.inputSha256s;
    return JSON.stringify(row);
  });
  writeFileSync(file, legacy.join("\n") + "\n");
  const message = refusal(knowledge(root, "audit"));
  assert.match(message, /stale-comparison: comparison CMP_A_B: The comparison has no input hashes/);
  assert.match(message, /compare --record CMP_A_B/);
  assert.match(message, /stale-comparison: claim SAME_BYTES: The comparison CMP_A_B is stale/);
});

test("a claim needs a passing comparison that covers its range, and known evidence", () => {
  const root = bruceLee();
  const wide = ["claim", "WIDE", "--statement", "The areas are equal.", "--scope", "$0800-$17ff", "--class", "observed", "--support", "CMP_A_B"];
  assert.equal(knowledge(root, ...wide).status, 0);
  assert.match(refusal(knowledge(root, "audit")), /range-not-covered: claim WIDE: No passing comparison covers \$1000-\$17ff/);
  assert.equal(knowledge(root, "unclaim", "WIDE").status, 0);
  assert.equal(knowledge(root, "comparison", "CMP_PART", "--operation", "compare-prg", "--inputs", "CRACK_A", "--ranges", "$0800-$0fff", "--outcome", "INCONCLUSIVE").status, 0);
  const weak = ["claim", "WEAK", "--statement", "Equal.", "--scope", "$0800-$0fff", "--class", "observed", "--support", "CMP_PART"];
  assert.equal(knowledge(root, ...weak).status, 0);
  assert.match(refusal(knowledge(root, "audit")), /inconclusive-or-failed-support: claim WEAK/);
  assert.match(refusal(knowledge(root, ...weak.slice(0, -1), "NOPE")), /There is no artifact or comparison NOPE/);
});

test("an artifact that a comparison names cannot be removed", () => {
  const root = bruceLee();
  assert.equal(knowledge(root, "unartifact", "CRACK_A").status, 2);
  assert.equal(knowledge(root, "uncomparison", "CMP_A_B").status, 0);
  assert.equal(knowledge(root, "unartifact", "CRACK_A").status, 0);
});

test("an observed claim with no passing comparison is a class upgrade", () => {
  const root = bruceLee();
  const claim = ["claim", "BOLD", "--statement", "CRACK_A was observed.", "--scope", "CRACK_A", "--class", "observed", "--support", "CRACK_A"];
  assert.equal(knowledge(root, ...claim).status, 0);
  assert.match(refusal(knowledge(root, "audit")), /class-upgrade: claim BOLD/);
});

test("compare --record stores the outcome of the run", () => {
  const root = bruceLee();
  const provenance = resolve(import.meta.dirname, "../../skills/c64-provenance/scripts/provenance.ts");
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [...process.execArgv, provenance, ...args], { cwd: root, encoding: "utf8" });
    assert.equal(result.stderr, "", result.stderr);
    return result;
  };
  const same = run("compare", "CRACK_A", "CRACK_B", "--record", "RUN_SAME");
  assert.equal(same.status, 0, same.stdout);
  assert.match(same.stdout, /"outcome": ?"PASS"/);
  writeFileSync(join(root, "crack_b.prg"), Buffer.from([0x00, 0x08, 1, 2, 3, 9]));
  assert.notEqual(run("compare", "CRACK_A", "CRACK_B", "--record", "RUN_BAD").status, 0, "a changed file is refused");
  assert.notEqual(run("compare", "crack_a.prg", "crack_b.prg", "--record", "RUN_FILES").status, 0, "only artifact names are accepted");
  const listed = (knowledge(root, "comparisons").json.comparisons as { listed: Array<{ name: string }> }).listed.map((row) => row.name);
  assert.ok(listed.includes("RUN_SAME") && !listed.includes("RUN_BAD"));
});
