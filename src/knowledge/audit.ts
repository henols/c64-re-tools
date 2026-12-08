// A deterministic check of the claims of the knowledge against the recorded
// artifacts and comparisons. It checks what a machine can check: names,
// SHA-256 values, files, outcomes and compared ranges. It does not decide
// whether a historical conclusion is true.

import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { resolveProjectFile } from "../project.ts";
import { DEFAULT_SPACE, type Space } from "./schema.ts";
import { listArtifacts, listClaims, listComparisons, type ComparisonRow } from "./read.ts";
import { sha256 } from "./text.ts";

export type AuditCode =
  | "unknown-evidence-id"
  | "artifact-file-missing"
  | "artifact-hash-mismatch"
  | "stale-comparison"
  | "range-not-covered"
  | "inconclusive-or-failed-support"
  | "authenticity-unsupported"
  | "class-upgrade";

/** One thing that the audit refuses. `name` is the artifact, comparison or claim that has the problem. */
export interface AuditFinding {
  code: AuditCode;
  entity: "artifact" | "comparison" | "claim";
  name: string;
  message: string;
}

const RANGE = /\$([0-9a-f]{4})-\$([0-9a-f]{4})/g;

function fileHash(root: string, path: string): string | undefined {
  try {
    return sha256(readFileSync(resolveProjectFile(path, root)));
  } catch {
    return undefined;
  }
}

const parseRanges = (text: string): Array<[number, number]> => [...text.matchAll(RANGE)].map((match) => [Number.parseInt(match[1]!, 16), Number.parseInt(match[2]!, 16)]);

/** The parts of `wanted` that no range of `covering` includes. */
function uncovered(wanted: Array<[number, number]>, covering: Array<[number, number]>): Array<[number, number]> {
  const merged = [...covering].sort((a, b) => a[0] - b[0]);
  const gaps: Array<[number, number]> = [];
  for (const [start, end] of wanted) {
    let from = start;
    for (const [cs, ce] of merged) {
      if (ce < from || cs > end) continue;
      if (cs > from) gaps.push([from, cs - 1]);
      from = Math.max(from, ce + 1);
      if (from > end) break;
    }
    if (from <= end) gaps.push([from, end]);
  }
  return gaps;
}

const hex = (value: number) => `$${value.toString(16).padStart(4, "0")}`;

/** Audits the artifacts, comparisons and claims of one space against the files of the project. */
export function auditClaims(db: DatabaseSync | undefined, root: string, space: Space = DEFAULT_SPACE): AuditFinding[] {
  const findings: AuditFinding[] = [];
  const add = (code: AuditCode, entity: AuditFinding["entity"], name: string, message: string) => findings.push({ code, entity, name, message });
  const artifacts = new Map(listArtifacts(db, space).map((row) => [row.name, row]));
  const comparisons = new Map(listComparisons(db, space).map((row) => [row.name, row]));
  const staleArtifacts = new Set<string>();

  for (const artifact of artifacts.values()) {
    const now = fileHash(root, artifact.file);
    if (now === undefined) {
      staleArtifacts.add(artifact.name);
      add("artifact-file-missing", "artifact", artifact.name, `The file ${artifact.file} is missing.`);
    } else if (now !== artifact.sha256) {
      staleArtifacts.add(artifact.name);
      add("artifact-hash-mismatch", "artifact", artifact.name, `The file ${artifact.file} has other bytes than the recorded SHA-256.`);
    }
  }

  const staleComparisons = new Set<string>();
  for (const comparison of comparisons.values()) {
    comparison.inputs.forEach((input, index) => {
      const artifact = artifacts.get(input);
      if (artifact === undefined) add("unknown-evidence-id", "comparison", comparison.name, `The input ${input} is not an artifact.`);
      else if (staleArtifacts.has(input)) {
        staleComparisons.add(comparison.name);
        add("stale-comparison", "comparison", comparison.name, `The input ${input} is missing or changed.`);
      } else if (comparison.inputSha256s !== undefined && comparison.inputSha256s[index] !== artifact.sha256) {
        staleComparisons.add(comparison.name);
        add("stale-comparison", "comparison", comparison.name, `The input ${input} is not the artifact that the comparison used. Run the comparison again with compare --record ${comparison.name}.`);
      }
    });
    if (comparison.inputSha256s === undefined) {
      staleComparisons.add(comparison.name);
      add("stale-comparison", "comparison", comparison.name, `The comparison has no input hashes: an earlier toolkit version recorded it. Run it again with compare --record ${comparison.name}.`);
    }
    if (comparison.file !== undefined && comparison.sha256 !== undefined) {
      const now = fileHash(root, comparison.file);
      if (now !== comparison.sha256) {
        staleComparisons.add(comparison.name);
        add("stale-comparison", "comparison", comparison.name, `The evidence file ${comparison.file} is ${now === undefined ? "missing" : "changed"}.`);
      }
    }
  }

  for (const claim of listClaims(db, space)) {
    const supporting: ComparisonRow[] = [];
    const supportingArtifacts = [];
    for (const id of claim.support) {
      const comparison = comparisons.get(id);
      const artifact = artifacts.get(id);
      if (comparison !== undefined) supporting.push(comparison);
      else if (artifact !== undefined) supportingArtifacts.push(artifact);
      else add("unknown-evidence-id", "claim", claim.name, `The support ${id} is not an artifact or a comparison.`);
    }
    for (const comparison of supporting) {
      if (comparison.outcome !== "PASS") add("inconclusive-or-failed-support", "claim", claim.name, `The comparison ${comparison.name} is ${comparison.outcome}.`);
      if (staleComparisons.has(comparison.name)) add("stale-comparison", "claim", claim.name, `The comparison ${comparison.name} is stale.`);
    }
    for (const artifact of supportingArtifacts) {
      if (staleArtifacts.has(artifact.name)) add("artifact-hash-mismatch", "claim", claim.name, `The artifact ${artifact.name} is missing or changed.`);
    }
    const passing = supporting.filter((comparison) => comparison.outcome === "PASS" && !staleComparisons.has(comparison.name));
    if (claim.classification === "observed" && passing.length === 0) add("class-upgrade", "claim", claim.name, "The class observed needs a passing comparison that is not stale. Lower the class, or record the comparison.");
    else if (claim.classification === "derived" && passing.length === 0 && supportingArtifacts.every((artifact) => staleArtifacts.has(artifact.name))) add("class-upgrade", "claim", claim.name, "The class derived needs support that is not missing or changed. Lower the class, or record the evidence again.");
    const wanted = parseRanges(claim.scope);
    if (wanted.length > 0 && (claim.classification === "observed" || claim.classification === "derived" || claim.asserts === "byte-identity")) {
      const gaps = uncovered(wanted, passing.flatMap((comparison) => parseRanges(comparison.ranges.join(" "))));
      if (gaps.length > 0) add("range-not-covered", "claim", claim.name, `No passing comparison covers ${gaps.map(([a, b]) => `${hex(a)}-${hex(b)}`).join(", ")}.`);
    }
    if (claim.asserts === "authentication" && !supportingArtifacts.some((artifact) => artifact.authenticity === "authenticated")) {
      add("authenticity-unsupported", "claim", claim.name, "The claim asserts authentication, and no supporting artifact is authenticated.");
    }
    if (claim.asserts === "byte-identity" && passing.length === 0) {
      add("authenticity-unsupported", "claim", claim.name, "The claim asserts byte identity, and no passing comparison supports it.");
    }
  }
  return findings;
}
