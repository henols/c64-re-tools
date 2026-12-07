// Conflicts: current rows that break a current-row rule. One computer
// never writes them, but git joins the knowledge of two computers line by
// line, so after a merge two names can be current at one address, or two
// regions can overlap. Reads show them; writes are refused until a merge
// revision decides them.

import type { DatabaseSync } from "node:sqlite";

import type { HistoryEntry } from "./history.ts";
import { prepare } from "./database.ts";
import { FACTS, type Fact } from "./read.ts";
import type { Space } from "./schema.ts";
import { compareText, sqlName } from "./text.ts";

/** The current-row rules, each with what breaks it. */
export const CONFLICT_RULES = {
  "symbol-address": "two symbols at one address",
  "analyzer-name-address": "two names of one analyzer at one address",
  "analyzer-name-name": "one analyzer name at two addresses",
  "symbol-name": "one name at two addresses",
  region: "regions that overlap",
  comment: "two comments at one place",
  reference: "the same reference two times",
  operand: "two operand expressions at one address",
  "module-start": "two modules at one address",
  "module-file": "one module file at two addresses",
  "suppression-symbol": "the same symbol suppression two times",
  "suppression-reference": "the same reference suppression two times",
  "suppression-region": "region suppressions that overlap",
  patch: "patches that overlap and do not have the same range",
  "patch-switch": "two patches of one switch at one range",
  switch: "two switches with one name",
  release: "two releases with one label",
  "release-base": "two base releases",
  "start-screen": "two start screens",
  artifact: "two artifacts with one name",
  comparison: "two comparisons with one name",
  claim: "two claims with one name",
  macro: "two macros with one name",
  "macro-use": "macro uses that overlap",
} as const;
export type ConflictRule = keyof typeof CONFLICT_RULES;

/** One row of a conflict: the row with its revisions and its id. */
export type ConflictRow = HistoryEntry & { id: string };

/** Current rows that break one rule together, oldest first. */
export interface Conflict {
  rule: ConflictRule;
  space: Space;
  rows: ConflictRow[];
}

type Raw = Record<string, unknown>;

interface TableRule {
  rule: ConflictRule;
  fact: Fact;
  /**
   * The columns that must differ between current rows, "overlap" for address
   * ranges, or "partial" for ranges that may only overlap when they are equal.
   */
  key: readonly string[] | "overlap" | "partial";
  /** Rows of the table that the rule is about. */
  where?: string;
}

const RULES: readonly TableRule[] = [
  { rule: "symbol-address", fact: FACTS.symbols, key: ["address"] },
  { rule: "symbol-name", fact: FACTS.symbols, key: ["name"] },
  { rule: "analyzer-name-address", fact: FACTS.analyzer_names, key: ["address", "origin"] },
  { rule: "analyzer-name-name", fact: FACTS.analyzer_names, key: ["name", "origin"] },
  { rule: "region", fact: FACTS.regions, key: "overlap" },
  { rule: "comment", fact: FACTS.comments, key: ["address", "placement"] },
  { rule: "reference", fact: FACTS.references, key: ["from_address", "to_address", "kind"] },
  { rule: "operand", fact: FACTS.operands, key: ["address"] },
  { rule: "module-start", fact: FACTS.modules, key: ["start_address"] },
  { rule: "module-file", fact: FACTS.modules, key: ["file"] },
  { rule: "suppression-symbol", fact: FACTS.suppressions, key: ["start_address"], where: "entity = 'symbol'" },
  { rule: "suppression-reference", fact: FACTS.suppressions, key: ["start_address", "to_address", "kind"], where: "entity = 'reference'" },
  { rule: "suppression-region", fact: FACTS.suppressions, key: "overlap", where: "entity = 'region'" },
  // Patches of different switches at the same range are alternatives; any other overlap is a conflict.
  { rule: "patch", fact: FACTS.patches, key: "partial" },
  { rule: "patch-switch", fact: FACTS.patches, key: ["start_address", "end_address", "switch_name"] },
  { rule: "switch", fact: FACTS.switches, key: ["name"] },
  { rule: "release", fact: FACTS.releases, key: ["label"] },
  { rule: "release-base", fact: FACTS.releases, key: ["base"], where: "base = 1" },
  { rule: "start-screen", fact: FACTS.start_screens, key: [] },
  { rule: "artifact", fact: FACTS.artifacts, key: ["name"] },
  { rule: "comparison", fact: FACTS.comparisons, key: ["name"] },
  { rule: "claim", fact: FACTS.claims, key: ["name"] },
  { rule: "macro", fact: FACTS.macros, key: ["name"] },
  { rule: "macro-use", fact: FACTS.macro_uses, key: "overlap" },
];

function conflictRow(rule: TableRule, raw: Raw): ConflictRow {
  return { entity: rule.fact.entity, row: rule.fact.map(raw), from: raw.valid_from_revision as string, id: raw.id as string } as ConflictRow;
}

const byAge = (a: ConflictRow, b: ConflictRow) => compareText(a.from, b.from) || compareText(a.id, b.id);

/** The current rows of one rule that share a key, in groups. */
function sameKey(db: DatabaseSync, rule: TableRule, key: readonly string[]): Conflict[] {
  const where = `valid_to_revision IS NULL${rule.where === undefined ? "" : ` AND ${rule.where}`}`;
  const columns = ["space", ...key].join(", ");
  const table = sqlName(rule.fact.table);
  const rows = prepare(db, `SELECT ${rule.fact.columns}, id FROM ${table} WHERE ${where} AND (${columns}) IN (SELECT ${columns} FROM ${table} WHERE ${where} GROUP BY ${columns} HAVING count(*) > 1)`).all() as Raw[];
  const groups = new Map<string, Conflict>();
  for (const raw of rows) {
    const id = JSON.stringify(["space", ...key].map((column) => raw[column]));
    const group = groups.get(id) ?? { rule: rule.rule, space: raw.space as Space, rows: [] };
    group.rows.push(conflictRow(rule, raw));
    groups.set(id, group);
  }
  return [...groups.values()];
}

/**
 * The current rows of one rule whose address ranges overlap, in groups of rows
 * that overlap in a chain. With `sameRange`, a group whose rows all have one
 * range is no conflict.
 */
function overlapping(db: DatabaseSync, rule: TableRule, sameRange = false): Conflict[] {
  const rows = prepare(db, `SELECT ${rule.fact.columns}, id FROM ${sqlName(rule.fact.table)} WHERE valid_to_revision IS NULL${rule.where === undefined ? "" : ` AND ${rule.where}`} ORDER BY space, start_address, end_address`).all() as Raw[];
  const conflicts: Conflict[] = [];
  let group: Conflict | undefined;
  let end = -1;
  for (const raw of rows) {
    if (group !== undefined && raw.space === group.space && (raw.start_address as number) <= end) {
      group.rows.push(conflictRow(rule, raw));
      end = Math.max(end, raw.end_address as number);
      continue;
    }
    if (group !== undefined && group.rows.length > 1) conflicts.push(group);
    group = { rule: rule.rule, space: raw.space as Space, rows: [conflictRow(rule, raw)] };
    end = raw.end_address as number;
  }
  if (group !== undefined && group.rows.length > 1) conflicts.push(group);
  if (!sameRange) return conflicts;
  return conflicts.filter((conflict) => {
    const [first, ...rest] = conflict.rows.map((entry) => entry.row as { start: number; end: number });
    return rest.some((row) => row.start !== first!.start || row.end !== first!.end);
  });
}

/** Every conflict of the knowledge, rule by rule; the rows of each, oldest first. With `tables`, only the rules of those tables. */
export function conflicts(db: DatabaseSync | undefined, tables?: ReadonlySet<string>): Conflict[] {
  if (db === undefined) return [];
  return RULES.filter((rule) => tables === undefined || tables.has(rule.fact.table))
    .flatMap((rule) => (rule.key === "overlap" || rule.key === "partial" ? overlapping(db, rule, rule.key === "partial") : sameKey(db, rule, rule.key)))
    .map((conflict) => ({ ...conflict, rows: conflict.rows.sort(byAge) }));
}

/** The table of a conflict rule. */
export function conflictTable(rule: ConflictRule): string {
  return RULES.find((item) => item.rule === rule)!.fact.table;
}
