// Current-state knowledge queries. A project without knowledge
// reads as empty knowledge. Each query reads one address space; the
// default is the C64.

import type { DatabaseSync } from "node:sqlite";

import type { AddressRange, ReferenceKind } from "../c64.ts";
import { Refusal } from "../errors.ts";
import { prepare } from "./database.ts";
import type { OperandSelect } from "./expression.ts";
import type { HistoryEntry } from "./history.ts";
import { DEFAULT_SPACE, spaceOrder, type ArtifactType, type Authenticity, type ClaimAsserts, type ClaimClass, type ComparisonOutcome, type CommentPlacement, type Origin, type RegionType, type Space, type StartScreenMode, type SuppressionEntity, type SwitchKind, type SymbolKind } from "./schema.ts";
import { compareText, NO_REVISION, sqlName, TABLES, tableSpec } from "./text.ts";

export interface SymbolRow {
  space: Space;
  address: number;
  name: string;
  kind: SymbolKind;
  origin: Origin;
  revision: string;
}

export interface RegionRow {
  space: Space;
  start: number;
  end: number;
  type: RegionType;
  /** Bytes per element of a table; the length is a multiple of it. */
  element?: number;
  origin: Origin;
  revision: string;
}

export interface CommentRow {
  space: Space;
  address: number;
  placement: CommentPlacement;
  text: string;
  origin: Origin;
  revision: string;
}

export interface ReferenceRow {
  space: Space;
  from: number;
  to: number;
  kind: ReferenceKind;
  origin: Origin;
  revision: string;
}

/** A place that a user/LLM removal blocks for every analyzer. `to` and `kind` are set for a reference only. */
export interface SuppressionRow {
  space: Space;
  entity: SuppressionEntity;
  start: number;
  end: number;
  to?: number;
  kind?: ReferenceKind;
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/** Where a file of the generated source starts: it runs to the next module or the end of its segment. */
export interface ModuleRow {
  space: Space;
  start: number;
  file: string;
  title?: string;
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/**
 * How the operand of the instruction at `address` is written: a byte
 * (lo, hi) or the value of a symbol plus an offset, or expression text (expr).
 */
export interface OperandRow {
  space: Space;
  address: number;
  select: OperandSelect;
  symbol?: string;
  /** Added to the symbol before lo or hi takes its byte; 0 for expr. */
  offset: number;
  expression?: string;
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/**
 * Code that replaces [start, end] when its switch does not have its base value:
 * the program bytes are the base release, so the code is the other state. The
 * code fits the range; NOP fills the rest. Empty code is only NOP. Patches of
 * different switches can have the same range: they are alternatives.
 */
export interface PatchRow {
  space: Space;
  start: number;
  end: number;
  switch: string;
  code: string;
  comment?: string;
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/** A switch of the patches: what it changes, its value in the default build, and the releases that have it on. */
export interface SwitchRow {
  space: Space;
  name: string;
  kind: SwitchKind;
  default: 0 | 1;
  releases: string[];
  comment?: string;
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/** A source artifact: a file of the project with its SHA-256, what it is, and how far its commercial authenticity is established. */
export interface ArtifactRow {
  space: Space;
  name: string;
  file: string;
  sha256: string;
  type: ArtifactType;
  authenticity: Authenticity;
  stage?: string;
  lineage?: string;
  gaps?: string;
  comment?: string;
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/** The result of one comparison of artifacts: the ranges that it covered, and the evidence file that recorded it. */
export interface ComparisonRow {
  space: Space;
  name: string;
  operation: string;
  inputs: string[];
  /** The SHA-256 of each input when the comparison ran, in the order of inputs. A comparison of an earlier toolkit version has none. */
  inputSha256s?: string[];
  ranges: string[];
  outcome: ComparisonOutcome;
  file?: string;
  sha256?: string;
  comment?: string;
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/** A claim, what supports it and how far it reaches. */
export interface ClaimRow {
  space: Space;
  name: string;
  statement: string;
  scope: string;
  classification: ClaimClass;
  asserts: ClaimAsserts;
  support: string[];
  limitations?: string;
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/**
 * A release of the program, and whether its bytes are the program of the
 * knowledge. The bytes of another release are in release_memory. `file` and
 * `sha256` are the file that recorded the release and its SHA-256; a release
 * of an earlier toolkit version has neither.
 */
export interface ReleaseRow {
  space: Space;
  label: string;
  base: boolean;
  file?: string;
  sha256?: string;
  comment?: string;
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/**
 * The start screen of the program: a screen of the program itself, not of a
 * crack, that the loader of the generated source shows before the entry.
 * A text screen has a charset, a bitmap screen has a bitmap. The colour RAM
 * comes from 1000 bytes at `colours` or is one `colour`; a hires bitmap has none.
 * Without `stage`, the bytes are in the program at the entry. With `stage`,
 * they are in the memory of that space (a captured stage of the loading, for
 * example), and `call` is a routine of the stage that the start screen calls.
 * `colourRam` takes the colours from the colour RAM of the capture of the stage.
 */
export interface StartScreenRow {
  space: Space;
  mode: StartScreenMode;
  screen: number;
  bitmap?: number;
  charset?: number;
  colours?: number;
  colour?: number;
  border: number;
  background: number;
  stage?: Space;
  call?: number;
  colourRam?: true;
  comment?: string;
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/** The memory that a start screen shows: each part with its range. A ROM charset is not RAM, so it has no range. */
export function startScreenRanges(row: Pick<StartScreenRow, "screen" | "bitmap" | "charset" | "colours">): Array<{ what: string; range: AddressRange }> {
  const part = (what: string, start: number | undefined, size: number) => (start === undefined ? [] : [{ what, range: { start, end: start + size - 1 } }]);
  const romFont = row.charset !== undefined && isRomFont(row.charset);
  return [...part("screen", row.screen, 1000), ...part("bitmap", row.bitmap, 8000), ...(romFont ? [] : part("charset", row.charset, 2048)), ...part("colours", row.colours, 1000)];
}

/** True for a charset address where the VIC-II reads the character ROM: $1000 or $1800 in VIC bank 0 or 2. */
export const isRomFont = (address: number) => (address & 0x7fff) === 0x1000 || (address & 0x7fff) === 0x1800;

/** An ACME macro of the generated source. The body names a parameter with a dot in front: .dst. */
export interface MacroRow {
  space: Space;
  name: string;
  params: string[];
  body: string;
  comment?: string;
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/** The instructions in [start, end] written as one use of a macro, with one expression for each parameter. */
export interface MacroUseRow {
  space: Space;
  start: number;
  end: number;
  macro: string;
  args: string[];
  origin: Extract<Origin, "user" | "llm">;
  revision: string;
}

/** A list of params or args as the knowledge stores it: the items with ", " between them. */
export const listText = (items: readonly string[]) => items.join(", ");
const items = (text: string) => (text.trim() === "" ? [] : text.split(",").map((item) => item.trim()));

type Raw = Record<string, unknown>;

function toSymbol(row: Raw): SymbolRow {
  return { space: row.space as Space, address: row.address as number, name: row.name as string, kind: row.kind as SymbolKind, origin: row.origin as Origin, revision: row.valid_from_revision as string };
}

function toRegion(row: Raw): RegionRow {
  const region: RegionRow = {
    space: row.space as Space,
    start: row.start_address as number,
    end: row.end_address as number,
    type: row.type as RegionType,
    origin: row.origin as Origin,
    revision: row.valid_from_revision as string,
  };
  if (row.element !== null && row.element !== undefined) region.element = row.element as number;
  return region;
}

function toComment(row: Raw): CommentRow {
  return {
    space: row.space as Space,
    address: row.address as number,
    placement: row.placement as CommentPlacement,
    text: row.text as string,
    origin: row.origin as Origin,
    revision: row.valid_from_revision as string,
  };
}

function toReference(row: Raw): ReferenceRow {
  return { space: row.space as Space, from: row.from_address as number, to: row.to_address as number, kind: row.kind as ReferenceKind, origin: row.origin as Origin, revision: row.valid_from_revision as string };
}

function toSuppression(row: Raw): SuppressionRow {
  const suppression: SuppressionRow = {
    space: row.space as Space,
    entity: row.entity as SuppressionEntity,
    start: row.start_address as number,
    end: row.end_address as number,
    origin: row.origin as SuppressionRow["origin"],
    revision: row.valid_from_revision as string,
  };
  if (row.to_address !== null) suppression.to = row.to_address as number;
  if (row.kind !== null) suppression.kind = row.kind as ReferenceKind;
  return suppression;
}

function toModule(row: Raw): ModuleRow {
  const module: ModuleRow = { space: row.space as Space, start: row.start_address as number, file: row.file as string, origin: row.origin as ModuleRow["origin"], revision: row.valid_from_revision as string };
  if (row.title !== null && row.title !== undefined) module.title = row.title as string;
  return module;
}

function toOperand(row: Raw): OperandRow {
  const operand: OperandRow = {
    space: row.space as Space,
    address: row.address as number,
    select: row.selector as OperandSelect,
    offset: row.offset as number,
    origin: row.origin as OperandRow["origin"],
    revision: row.valid_from_revision as string,
  };
  if (row.symbol !== null && row.symbol !== undefined) operand.symbol = row.symbol as string;
  if (row.expression !== null && row.expression !== undefined) operand.expression = row.expression as string;
  return operand;
}

function toPatch(row: Raw): PatchRow {
  const patch: PatchRow = {
    space: row.space as Space,
    start: row.start_address as number,
    end: row.end_address as number,
    switch: row.switch_name as string,
    code: row.code as string,
    origin: row.origin as PatchRow["origin"],
    revision: row.valid_from_revision as string,
  };
  if (row.comment !== null && row.comment !== undefined) patch.comment = row.comment as string;
  return patch;
}

function toSwitch(row: Raw): SwitchRow {
  const value: SwitchRow = {
    space: row.space as Space,
    name: row.name as string,
    kind: row.kind as SwitchKind,
    default: row.default_value === 1 ? 1 : 0,
    releases: items(row.releases as string),
    origin: row.origin as SwitchRow["origin"],
    revision: row.valid_from_revision as string,
  };
  if (row.comment !== null && row.comment !== undefined) value.comment = row.comment as string;
  return value;
}

const optional = (row: Raw, ...keys: string[]) => Object.fromEntries(keys.filter((key) => row[key] !== null && row[key] !== undefined).map((key) => [key, row[key]]));

function toArtifact(row: Raw): ArtifactRow {
  return {
    space: row.space as Space,
    name: row.name as string,
    file: row.file as string,
    sha256: row.sha256 as string,
    type: row.type as ArtifactType,
    authenticity: row.authenticity as Authenticity,
    ...optional(row, "stage", "lineage", "gaps", "comment"),
    origin: row.origin as ArtifactRow["origin"],
    revision: row.valid_from_revision as string,
  };
}

function toComparison(row: Raw): ComparisonRow {
  return {
    space: row.space as Space,
    name: row.name as string,
    operation: row.operation as string,
    inputs: items(row.inputs as string),
    ...(row.inputSha256s === null ? {} : { inputSha256s: items(row.inputSha256s as string) }),
    ranges: items(row.ranges as string),
    outcome: row.outcome as ComparisonOutcome,
    ...optional(row, "file", "sha256", "comment"),
    origin: row.origin as ComparisonRow["origin"],
    revision: row.valid_from_revision as string,
  };
}

function toClaim(row: Raw): ClaimRow {
  return {
    space: row.space as Space,
    name: row.name as string,
    statement: row.statement as string,
    scope: row.scope as string,
    classification: row.classification as ClaimClass,
    asserts: row.asserts as ClaimAsserts,
    support: items(row.support as string),
    ...optional(row, "limitations"),
    origin: row.origin as ClaimRow["origin"],
    revision: row.valid_from_revision as string,
  };
}

function toRelease(row: Raw): ReleaseRow {
  const release: ReleaseRow = {
    space: row.space as Space,
    label: row.label as string,
    base: row.base === 1,
    origin: row.origin as ReleaseRow["origin"],
    revision: row.valid_from_revision as string,
  };
  if (row.file !== null && row.file !== undefined) release.file = row.file as string;
  if (row.sha256 !== null && row.sha256 !== undefined) release.sha256 = row.sha256 as string;
  if (row.comment !== null && row.comment !== undefined) release.comment = row.comment as string;
  return release;
}

function toStartScreen(row: Raw): StartScreenRow {
  const value: StartScreenRow = {
    space: row.space as Space,
    mode: row.mode as StartScreenMode,
    screen: row.screen as number,
    border: row.border as number,
    background: row.background as number,
    origin: row.origin as StartScreenRow["origin"],
    revision: row.valid_from_revision as string,
  };
  for (const key of ["bitmap", "charset", "colours", "colour"] as const) if (row[key] !== null && row[key] !== undefined) value[key] = row[key] as number;
  if (row.stage !== null && row.stage !== undefined) value.stage = row.stage as Space;
  if (row.call_address !== null && row.call_address !== undefined) value.call = row.call_address as number;
  if (row.colour_ram === 1) value.colourRam = true;
  if (row.comment !== null && row.comment !== undefined) value.comment = row.comment as string;
  return value;
}

function toMacro(row: Raw): MacroRow {
  const macro: MacroRow = { space: row.space as Space, name: row.name as string, params: items(row.params as string), body: row.body as string, origin: row.origin as MacroRow["origin"], revision: row.valid_from_revision as string };
  if (row.comment !== null && row.comment !== undefined) macro.comment = row.comment as string;
  return macro;
}

function toMacroUse(row: Raw): MacroUseRow {
  return {
    space: row.space as Space,
    start: row.start_address as number,
    end: row.end_address as number,
    macro: row.macro as string,
    args: items(row.args as string),
    origin: row.origin as MacroUseRow["origin"],
    revision: row.valid_from_revision as string,
  };
}

/** A fact table as the reads give it: the kind of its rows in the history, its columns as a query selects them, and the row of the selected columns. */
export interface Fact<R = HistoryEntry["row"]> {
  table: string;
  entity: HistoryEntry["entity"];
  columns: string;
  map: (raw: Raw) => R;
}

const fact = <R>(table: string, entity: HistoryEntry["entity"], map: (raw: Raw) => R): Fact<R> => ({
  table,
  entity,
  columns: [...tableSpec(table).fields.map((field) => field.column), "valid_from_revision"].join(", "),
  map,
});

/** The fact tables, in the order that the history of a revision lists them. */
export const FACTS = {
  symbols: fact("symbols", "symbol", toSymbol),
  analyzer_names: fact("analyzer_names", "analyzer-name", toSymbol),
  regions: fact("regions", "region", toRegion),
  comments: fact("comments", "comment", toComment),
  references: fact("references", "reference", toReference),
  suppressions: fact("suppressions", "suppression", toSuppression),
  modules: fact("modules", "module", toModule),
  operands: fact("operands", "operand", toOperand),
  patches: fact("patches", "patch", toPatch),
  switches: fact("switches", "switch", toSwitch),
  releases: fact("releases", "release", toRelease),
  start_screens: fact("start_screens", "start-screen", toStartScreen),
  artifacts: fact("artifacts", "artifact", toArtifact),
  comparisons: fact("comparisons", "comparison", toComparison),
  claims: fact("claims", "claim", toClaim),
  macros: fact("macros", "macro", toMacro),
  macro_uses: fact("macro_uses", "macro-use", toMacroUse),
};

/** The id of the newest revision, or "0" when the knowledge has none. */
export function currentRevision(db: DatabaseSync | undefined): string {
  if (db === undefined) return "0";
  return (prepare(db, "SELECT max(id) AS id FROM revisions").get() as { id: string | null }).id ?? "0";
}

/**
 * The newest revision that changed a row in one of `spaces`, or the revision
 * of no knowledge when none did. A change in another space does not change it.
 */
function spacesRevision(db: DatabaseSync | undefined, spaces: readonly Space[]): string {
  if (db === undefined || spaces.length === 0) return NO_REVISION;
  const marks = spaces.map(() => "?").join(", ");
  let newest = NO_REVISION;
  for (const spec of TABLES) {
    const row = prepare(db, `SELECT max(valid_from_revision) AS added, max(valid_to_revision) AS closed FROM ${sqlName(spec.table)} WHERE space IN (${marks})`).get(...spaces) as { added: string | null; closed: string | null };
    for (const id of [row.added, row.closed]) if (id !== null && compareText(id, newest) > 0) newest = id;
  }
  return newest;
}

/**
 * The revision of the source of a space: the newest revision of that space and
 * of the stage of its start screen. A change in another space does not change it.
 */
export function sourceRevision(db: DatabaseSync | undefined, space: Space = DEFAULT_SPACE): string {
  const stage = space === DEFAULT_SPACE ? currentStartScreen(db, space)?.stage : undefined;
  return spacesRevision(db, [space, ...(stage === undefined ? [] : [stage])]);
}

/** One import of a coverage map: its project path, its SHA-256, the space it went into and the revision. */
export interface CoverageRun {
  name: string;
  sha256: string;
  space: Space;
  revision: string;
}

/**
 * The imports of coverage maps that the knowledge has, by name and then oldest
 * first: the last import of a name is the latest. A revert gives back the maps
 * of the revision that it restores, so a map that a revert removed is not known.
 * A revert of one space gives back only the maps of that space.
 * With `at`, the maps of the knowledge at that revision.
 */
export function coverageRuns(db: DatabaseSync | undefined, at?: string): CoverageRun[] {
  if (db === undefined || at === NO_REVISION) return [];
  const rows = prepare(db,
      `SELECT r.id AS id, r.operation AS operation, r.restored_revision AS restored, r.restored_space AS restoredSpace, e.ref AS name, e.sha256 AS sha256, coalesce(e.space, '${DEFAULT_SPACE}') AS space
       FROM revisions r LEFT JOIN evidence e ON e.revision = r.id AND e.kind = 'coverage'
       WHERE (r.operation = 'coverage' AND e.id IS NOT NULL) OR (r.operation = 'revert' AND r.restored_revision IS NOT NULL)
       ORDER BY r.id, e.id`,
    )
    .all() as Array<{ id: string; operation: string; restored: string | null; restoredSpace: Space | null; name: string | null; sha256: string | null; space: Space }>;
  // The maps after each revision that changed them, oldest first.
  const after: Array<{ id: string; runs: CoverageRun[] }> = [];
  let runs: CoverageRun[] = [];
  for (const row of rows) {
    if (at !== undefined && row.id > at) break;
    if (row.operation === "revert") {
      const restored = row.restored!;
      let then: CoverageRun[] = [];
      for (const item of after) if (item.id <= restored) then = item.runs;
      const only = row.restoredSpace;
      runs = only === null ? then : [...runs.filter((run) => run.space !== only), ...then.filter((run) => run.space === only)];
    } else {
      const run: CoverageRun = { name: row.name!, sha256: row.sha256!, space: row.space, revision: row.id };
      if (!runs.some((item) => item.name === run.name && item.sha256 === run.sha256 && item.space === run.space && item.revision === run.revision)) runs = [...runs, run];
    }
    if (after.at(-1)?.id === row.id) after[after.length - 1]!.runs = runs;
    else after.push({ id: row.id, runs });
  }
  return [...runs].sort((a, b) => (a.name === b.name ? (a.revision < b.revision ? -1 : a.revision > b.revision ? 1 : 0) : a.name < b.name ? -1 : 1));
}

/** At most this many ids are named when a start of an id fits several revisions. */
const NAMED_REVISIONS = 5;

/**
 * The revision that `text` names: "0" (no revision), a full revision id,
 * or a start of an id that only one revision has.
 */
export function resolveRevision(db: DatabaseSync | undefined, text: string): string {
  if (text === NO_REVISION) return NO_REVISION;
  if (!/^[0-9a-zT.-]+$/.test(text)) throw new Refusal("invalid-input", `${JSON.stringify(text)} is not a revision id. A revision id looks like 20261015T214501.123-k3f9qz; its start is enough when only one revision has it.`);
  const found = (prepare(db, "SELECT id FROM revisions WHERE substr(id, 1, ?) = ? ORDER BY id LIMIT ?")?.all(text.length, text, NAMED_REVISIONS + 1) ?? []) as Array<{ id: string }>;
  if (found.length === 0) throw new Refusal("not-found", `There is no revision ${text}.`);
  if (found.length > 1) {
    const named = found.slice(0, NAMED_REVISIONS).map((row) => row.id).join(", ");
    throw new Refusal("invalid-input", `${text} is the start of more than one revision: ${named}${found.length > NAMED_REVISIONS ? ", ..." : ""}. Give more of the id.`);
  }
  return found[0]!.id;
}

export function symbolAt(db: DatabaseSync | undefined, address: number, space: Space = DEFAULT_SPACE): SymbolRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.symbols.columns} FROM current_symbols WHERE space = ? AND address = ?`)?.get(space, address) as Raw | undefined;
  return row === undefined ? undefined : toSymbol(row);
}

export function symbolNamed(db: DatabaseSync | undefined, name: string, space: Space = DEFAULT_SPACE): SymbolRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.symbols.columns} FROM current_symbols WHERE space = ? AND name = ?`)?.get(space, name) as Raw | undefined;
  return row === undefined ? undefined : toSymbol(row);
}

/** The analyzer names at an address: one for each analyzer, in the order heuristic, decompiler, DXA. */
export function analyzerNamesAt(db: DatabaseSync | undefined, address: number, space: Space = DEFAULT_SPACE): SymbolRow[] {
  if (db === undefined) return [];
  return (prepare(db, `SELECT ${FACTS.analyzer_names.columns} FROM current_analyzer_names WHERE space = ? AND address = ?`).all(space, address) as Raw[]).map(toSymbol).sort(byAnalyzer);
}

/** The analyzer names with this name: more than one when two analyzers gave it to different addresses. */
export function analyzerNamed(db: DatabaseSync | undefined, name: string, space: Space = DEFAULT_SPACE): SymbolRow[] {
  if (db === undefined) return [];
  return (prepare(db, `SELECT ${FACTS.analyzer_names.columns} FROM current_analyzer_names WHERE space = ? AND name = ?`).all(space, name) as Raw[]).map(toSymbol).sort(byAnalyzer);
}

/** The analyzers in the order that their names are used when no other name exists. */
export const ANALYZER_NAME_ORDER: readonly Origin[] = ["heuristic", "decompiler", "dxa"];
const byAnalyzer = (a: SymbolRow, b: SymbolRow) => a.address - b.address || ANALYZER_NAME_ORDER.indexOf(a.origin) - ANALYZER_NAME_ORDER.indexOf(b.origin);

/** Current analyzer names in a range, in address order and then heuristic, decompiler, DXA. */
export function listAnalyzerNames(db: DatabaseSync | undefined, range: AddressRange = ALL, kind?: SymbolKind, origins?: OriginFilter, space: Space = DEFAULT_SPACE): SymbolRow[] {
  if (db === undefined) return [];
  return (prepare(db, `SELECT ${FACTS.analyzer_names.columns} FROM current_analyzer_names WHERE space = ? AND address BETWEEN ? AND ?`).all(space, range.start, range.end) as Raw[])
    .map(toSymbol)
    .filter((row) => (kind === undefined || row.kind === kind) && kept(origins)(row))
    .sort(byAnalyzer);
}

/** Current regions that share at least one address with [start, end], in address order. */
export function regionsOverlapping(db: DatabaseSync | undefined, start: number, end: number, space: Space = DEFAULT_SPACE): RegionRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.regions.columns} FROM current_regions WHERE space = ? AND start_address <= ? AND end_address >= ? ORDER BY start_address`)
    .all(space, end, start)
    .map((row) => toRegion(row as Raw));
}

export function commentsAt(db: DatabaseSync | undefined, address: number, space: Space = DEFAULT_SPACE): CommentRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.comments.columns} FROM current_comments WHERE space = ? AND address = ? ORDER BY placement`)
    .all(space, address)
    .map((row) => toComment(row as Raw));
}

export function referencesFrom(db: DatabaseSync | undefined, address: number, space: Space = DEFAULT_SPACE): ReferenceRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.references.columns} FROM current_references WHERE space = ? AND from_address = ? ORDER BY to_address, kind`)
    .all(space, address)
    .map((row) => toReference(row as Raw));
}

export function referencesTo(db: DatabaseSync | undefined, address: number, space: Space = DEFAULT_SPACE): ReferenceRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.references.columns} FROM current_references WHERE space = ? AND to_address = ?`)
    .all(space, address)
    .map((row) => toReference(row as Raw))
    // Sorted here: with ORDER BY from_address, SQLite reads the whole space by the from_address index instead of the few rows of the to_address index.
    .sort((a, b) => a.from - b.from || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
}

/** Current suppressions of one entity that share at least one address with [start, end], in address order. */
export function suppressionsOverlapping(db: DatabaseSync | undefined, entity: SuppressionEntity, start: number, end: number, space: Space = DEFAULT_SPACE): SuppressionRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.suppressions.columns} FROM current_suppressions WHERE space = ? AND entity = ? AND start_address <= ? AND end_address >= ? ORDER BY start_address, to_address, kind`)
    .all(space, entity, end, start)
    .map((row) => toSuppression(row as Raw));
}

export function symbolSuppressed(db: DatabaseSync | undefined, address: number, space: Space = DEFAULT_SPACE): boolean {
  return suppressionsOverlapping(db, "symbol", address, address, space).length > 0;
}

export function referenceSuppressed(db: DatabaseSync | undefined, reference: { from: number; to: number; kind: ReferenceKind }, space: Space = DEFAULT_SPACE): boolean {
  return suppressionsOverlapping(db, "reference", reference.from, reference.from, space).some((row) => row.to === reference.to && row.kind === reference.kind);
}

/** Current suppressions at an address: its symbol, the region range that holds it, references from or to it. */
function suppressionsAt(db: DatabaseSync | undefined, address: number, space: Space = DEFAULT_SPACE): SuppressionRow[] {
  if (db === undefined) return [];
  return prepare(db,
      `SELECT ${FACTS.suppressions.columns} FROM current_suppressions WHERE space = ? AND ((start_address <= ? AND end_address >= ?) OR to_address = ?) ORDER BY entity, start_address, to_address, kind`,
    )
    .all(space, address, address, address)
    .map((row) => toSuppression(row as Raw));
}

export function moduleAt(db: DatabaseSync | undefined, start: number, space: Space = DEFAULT_SPACE): ModuleRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.modules.columns} FROM current_modules WHERE space = ? AND start_address = ?`)?.get(space, start) as Raw | undefined;
  return row === undefined ? undefined : toModule(row);
}

export function moduleWithFile(db: DatabaseSync | undefined, file: string, space: Space = DEFAULT_SPACE): ModuleRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.modules.columns} FROM current_modules WHERE space = ? AND file = ? COLLATE NOCASE`)?.get(space, file) as Raw | undefined;
  return row === undefined ? undefined : toModule(row);
}

export function operandAt(db: DatabaseSync | undefined, address: number, space: Space = DEFAULT_SPACE): OperandRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.operands.columns} FROM current_operands WHERE space = ? AND address = ?`)?.get(space, address) as Raw | undefined;
  return row === undefined ? undefined : toOperand(row);
}

/** Current patches that share at least one address with [start, end], in address order. */
export function patchesOverlapping(db: DatabaseSync | undefined, start: number, end: number, space: Space = DEFAULT_SPACE): PatchRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.patches.columns} FROM current_patches WHERE space = ? AND start_address <= ? AND end_address >= ? ORDER BY start_address`)
    .all(space, end, start)
    .map((row) => toPatch(row as Raw));
}

/** Current macro uses that share at least one address with [start, end], in address order. */
export function macroUsesOverlapping(db: DatabaseSync | undefined, start: number, end: number, space: Space = DEFAULT_SPACE): MacroUseRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.macro_uses.columns} FROM current_macro_uses WHERE space = ? AND start_address <= ? AND end_address >= ? ORDER BY start_address`)
    .all(space, end, start)
    .map((row) => toMacroUse(row as Raw));
}

export function switchNamed(db: DatabaseSync | undefined, name: string, space: Space = DEFAULT_SPACE): SwitchRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.switches.columns} FROM current_switches WHERE space = ? AND name = ?`)?.get(space, name) as Raw | undefined;
  return row === undefined ? undefined : toSwitch(row);
}

/** Current switches of a space, by name. */
export function listSwitches(db: DatabaseSync | undefined, origins?: OriginFilter, space: Space = DEFAULT_SPACE): SwitchRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.switches.columns} FROM current_switches WHERE space = ? ORDER BY name`)
    .all(space)
    .map((row) => toSwitch(row as Raw))
    .filter(kept(origins));
}

export function artifactNamed(db: DatabaseSync | undefined, name: string, space: Space = DEFAULT_SPACE): ArtifactRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.artifacts.columns} FROM current_artifacts WHERE space = ? AND name = ?`)?.get(space, name) as Raw | undefined;
  return row === undefined ? undefined : toArtifact(row);
}

export function listArtifacts(db: DatabaseSync | undefined, space: Space = DEFAULT_SPACE): ArtifactRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.artifacts.columns} FROM current_artifacts WHERE space = ? ORDER BY name`).all(space).map((row) => toArtifact(row as Raw));
}

export function comparisonNamed(db: DatabaseSync | undefined, name: string, space: Space = DEFAULT_SPACE): ComparisonRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.comparisons.columns} FROM current_comparisons WHERE space = ? AND name = ?`)?.get(space, name) as Raw | undefined;
  return row === undefined ? undefined : toComparison(row);
}

export function listComparisons(db: DatabaseSync | undefined, space: Space = DEFAULT_SPACE): ComparisonRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.comparisons.columns} FROM current_comparisons WHERE space = ? ORDER BY name`).all(space).map((row) => toComparison(row as Raw));
}

export function claimNamed(db: DatabaseSync | undefined, name: string, space: Space = DEFAULT_SPACE): ClaimRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.claims.columns} FROM current_claims WHERE space = ? AND name = ?`)?.get(space, name) as Raw | undefined;
  return row === undefined ? undefined : toClaim(row);
}

export function listClaims(db: DatabaseSync | undefined, space: Space = DEFAULT_SPACE): ClaimRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.claims.columns} FROM current_claims WHERE space = ? ORDER BY name`).all(space).map((row) => toClaim(row as Raw));
}

export function releaseLabeled(db: DatabaseSync | undefined, label: string, space: Space = DEFAULT_SPACE): ReleaseRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.releases.columns} FROM current_releases WHERE space = ? AND label = ?`)?.get(space, label) as Raw | undefined;
  return row === undefined ? undefined : toRelease(row);
}

/** Current releases of a space: the base release first, then by label. */
export function listReleases(db: DatabaseSync | undefined, origins?: OriginFilter, space: Space = DEFAULT_SPACE): ReleaseRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.releases.columns} FROM current_releases WHERE space = ? ORDER BY base DESC, label`)
    .all(space)
    .map((row) => toRelease(row as Raw))
    .filter(kept(origins));
}

/** The label of the base release of a space, whose bytes are the program of the knowledge; undefined without one. */
export function baseLabel(db: DatabaseSync | undefined, space: Space = DEFAULT_SPACE): string | undefined {
  return listReleases(db, undefined, space).find((release) => release.base)?.label;
}

/** The current start screen of a space, if the knowledge has one. */
export function currentStartScreen(db: DatabaseSync | undefined, space: Space = DEFAULT_SPACE): StartScreenRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.start_screens.columns} FROM current_start_screens WHERE space = ?`)?.get(space) as Raw | undefined;
  return row === undefined ? undefined : toStartScreen(row);
}

/**
 * The value of a switch in the program of the knowledge: 1 when the base
 * release has it on. A patch holds the code of the other value.
 */
export function baseValue(row: Pick<SwitchRow, "releases">, base: string | undefined): 0 | 1 {
  return base !== undefined && row.releases.includes(base) ? 1 : 0;
}

export function macroNamed(db: DatabaseSync | undefined, name: string, space: Space = DEFAULT_SPACE): MacroRow | undefined {
  const row = prepare(db, `SELECT ${FACTS.macros.columns} FROM current_macros WHERE space = ? AND name = ?`)?.get(space, name) as Raw | undefined;
  return row === undefined ? undefined : toMacro(row);
}

/** Everything currently known at one address: the main lookup for skills. */
export interface AddressKnowledge {
  space: Space;
  address: number;
  symbol?: SymbolRow;
  /** The second names that analyzers gave the address. */
  analyzerNames: SymbolRow[];
  /** The current region that contains the address. */
  region?: RegionRow;
  comments: CommentRow[];
  referencesFrom: ReferenceRow[];
  referencesTo: ReferenceRow[];
  /** How the operand of the instruction here is written. */
  operand?: OperandRow;
  /** The patch whose range holds the address. */
  patch?: PatchRow;
  /** The macro use whose range holds the address. */
  macroUse?: MacroUseRow;
  /** What user/LLM removals block here for the analyzers. */
  suppressions: SuppressionRow[];
  revision: string;
}

export function at(db: DatabaseSync | undefined, address: number, space: Space = DEFAULT_SPACE): AddressKnowledge {
  const result: AddressKnowledge = {
    space,
    address,
    comments: commentsAt(db, address, space),
    referencesFrom: referencesFrom(db, address, space),
    referencesTo: referencesTo(db, address, space),
    analyzerNames: analyzerNamesAt(db, address, space),
    suppressions: suppressionsAt(db, address, space),
    revision: currentRevision(db),
  };
  const symbol = symbolAt(db, address, space);
  if (symbol !== undefined) result.symbol = symbol;
  const [region] = regionsOverlapping(db, address, address, space);
  if (region !== undefined) result.region = region;
  const operand = operandAt(db, address, space);
  if (operand !== undefined) result.operand = operand;
  const [patch] = patchesOverlapping(db, address, address, space);
  if (patch !== undefined) result.patch = patch;
  const [macroUse] = macroUsesOverlapping(db, address, address, space);
  if (macroUse !== undefined) result.macroUse = macroUse;
  return result;
}

const ALL: AddressRange = { start: 0x0000, end: 0xffff };

/** Rows of these origins only; undefined keeps every origin. */
export type OriginFilter = readonly Origin[] | undefined;
const kept = (origins: OriginFilter) => (row: { origin: Origin }) => origins === undefined || origins.includes(row.origin);

export function listSymbols(db: DatabaseSync | undefined, range: AddressRange = ALL, kind?: SymbolKind, origins?: OriginFilter, space: Space = DEFAULT_SPACE): SymbolRow[] {
  if (db === undefined) return [];
  const rows =
    kind === undefined
      ? prepare(db, `SELECT ${FACTS.symbols.columns} FROM current_symbols WHERE space = ? AND address BETWEEN ? AND ? ORDER BY address`).all(space, range.start, range.end)
      : prepare(db, `SELECT ${FACTS.symbols.columns} FROM current_symbols WHERE space = ? AND address BETWEEN ? AND ? AND kind = ? ORDER BY address`).all(space, range.start, range.end, kind);
  return rows.map((row) => toSymbol(row as Raw)).filter(kept(origins));
}

export function listRegions(db: DatabaseSync | undefined, range: AddressRange = ALL, type?: RegionType, origins?: OriginFilter, space: Space = DEFAULT_SPACE): RegionRow[] {
  return regionsOverlapping(db, range.start, range.end, space).filter((region) => (type === undefined || region.type === type) && kept(origins)(region));
}

export function listComments(db: DatabaseSync | undefined, range: AddressRange = ALL, origins?: OriginFilter, space: Space = DEFAULT_SPACE): CommentRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.comments.columns} FROM current_comments WHERE space = ? AND address BETWEEN ? AND ? ORDER BY address, placement`)
    .all(space, range.start, range.end)
    .map((row) => toComment(row as Raw))
    .filter(kept(origins));
}

/** Current references whose source or target lies in the range. */
export function listReferences(db: DatabaseSync | undefined, range: AddressRange = ALL, kind?: ReferenceKind, origins?: OriginFilter, space: Space = DEFAULT_SPACE): ReferenceRow[] {
  if (db === undefined) return [];
  return prepare(db,
      `SELECT ${FACTS.references.columns} FROM current_references WHERE space = ? AND (from_address BETWEEN ? AND ? OR to_address BETWEEN ? AND ?) ORDER BY from_address, to_address, kind`,
    )
    .all(space, range.start, range.end, range.start, range.end)
    .map((row) => toReference(row as Raw))
    .filter((reference) => (kind === undefined || reference.kind === kind) && kept(origins)(reference));
}

/** Where a reference goes, seen from a range: into it from outside, out of it, or with both ends inside it. */
export const REFERENCE_DIRECTIONS = ["in", "out", "inside"] as const;
export type ReferenceDirection = (typeof REFERENCE_DIRECTIONS)[number];

/** True for a reference that goes in the direction, seen from the range. */
export function goes(range: AddressRange, direction: ReferenceDirection): (row: Pick<ReferenceRow, "from" | "to">) => boolean {
  const inside = (address: number) => address >= range.start && address <= range.end;
  if (direction === "in") return (row) => inside(row.to) && !inside(row.from);
  if (direction === "out") return (row) => inside(row.from) && !inside(row.to);
  return (row) => inside(row.from) && inside(row.to);
}

/** The references counted by kind, and by target with the target that most references go to first. */
export function referenceCounts(rows: readonly ReferenceRow[]): { byKind: Partial<Record<ReferenceKind, number>>; byTarget: Array<{ to: number; count: number }> } {
  const byKind: Partial<Record<ReferenceKind, number>> = {};
  const targets = new Map<number, number>();
  for (const row of rows) {
    byKind[row.kind] = (byKind[row.kind] ?? 0) + 1;
    targets.set(row.to, (targets.get(row.to) ?? 0) + 1);
  }
  const byTarget = [...targets].map(([to, count]) => ({ to, count })).sort((a, b) => b.count - a.count || a.to - b.to);
  return { byKind, byTarget };
}

/** The regions counted by type, with their bytes in the range. */
export function regionCounts(rows: readonly RegionRow[], range: AddressRange = ALL): Partial<Record<RegionType, { count: number; bytes: number }>> {
  const counts: Partial<Record<RegionType, { count: number; bytes: number }>> = {};
  for (const row of rows) {
    const item = (counts[row.type] ??= { count: 0, bytes: 0 });
    item.count++;
    item.bytes += Math.min(row.end, range.end) - Math.max(row.start, range.start) + 1;
  }
  return counts;
}

/** Current suppressions whose place lies in the range: a reference by its source or target. */
export function listSuppressions(db: DatabaseSync | undefined, range: AddressRange = ALL, space: Space = DEFAULT_SPACE): SuppressionRow[] {
  if (db === undefined) return [];
  return prepare(db,
      `SELECT ${FACTS.suppressions.columns} FROM current_suppressions WHERE space = ? AND ((start_address <= ? AND end_address >= ?) OR to_address BETWEEN ? AND ?) ORDER BY start_address, entity, to_address, kind`,
    )
    .all(space, range.end, range.start, range.start, range.end)
    .map((row) => toSuppression(row as Raw));
}

/** Current modules that start in the range, in address order. */
export function listModules(db: DatabaseSync | undefined, range: AddressRange = ALL, origins?: OriginFilter, space: Space = DEFAULT_SPACE): ModuleRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.modules.columns} FROM current_modules WHERE space = ? AND start_address BETWEEN ? AND ? ORDER BY start_address`)
    .all(space, range.start, range.end)
    .map((row) => toModule(row as Raw))
    .filter(kept(origins));
}

/** Current operand expressions of instructions in the range, in address order. */
export function listOperands(db: DatabaseSync | undefined, range: AddressRange = ALL, origins?: OriginFilter, space: Space = DEFAULT_SPACE): OperandRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.operands.columns} FROM current_operands WHERE space = ? AND address BETWEEN ? AND ? ORDER BY address`)
    .all(space, range.start, range.end)
    .map((row) => toOperand(row as Raw))
    .filter(kept(origins));
}

/** Current patches that share an address with the range, of one switch or of all, in address order. */
export function listPatches(db: DatabaseSync | undefined, range: AddressRange = ALL, switchName?: string, origins?: OriginFilter, space: Space = DEFAULT_SPACE): PatchRow[] {
  return patchesOverlapping(db, range.start, range.end, space).filter((patch) => (switchName === undefined || patch.switch === switchName) && kept(origins)(patch));
}

/** Current macros, by name. */
export function listMacros(db: DatabaseSync | undefined, origins?: OriginFilter, space: Space = DEFAULT_SPACE): MacroRow[] {
  if (db === undefined) return [];
  return prepare(db, `SELECT ${FACTS.macros.columns} FROM current_macros WHERE space = ? ORDER BY name`)
    .all(space)
    .map((row) => toMacro(row as Raw))
    .filter(kept(origins));
}

/** Current macro uses that share an address with the range, of one macro or of all, in address order. */
export function listMacroUses(db: DatabaseSync | undefined, range: AddressRange = ALL, macro?: string, origins?: OriginFilter, space: Space = DEFAULT_SPACE): MacroUseRow[] {
  return macroUsesOverlapping(db, range.start, range.end, space).filter((use) => (macro === undefined || use.macro === macro) && kept(origins)(use));
}

/** The spaces that hold current knowledge, the C64 first. */
export function listSpaces(db: DatabaseSync | undefined): Space[] {
  if (db === undefined) return [];
  const rows = prepare(db, TABLES.map((spec) => `SELECT space FROM current_${spec.table}`).join(" UNION ")).all() as Array<{ space: Space }>;
  return rows.map((row) => row.space).sort((a, b) => spaceOrder(a) - spaceOrder(b));
}

/** Case-insensitive text search in current symbol names and comment texts of one space. */
export function search(db: DatabaseSync | undefined, text: string, limit = 50, origins?: OriginFilter, space: Space = DEFAULT_SPACE): { symbols: SymbolRow[]; analyzerNames: SymbolRow[]; comments: CommentRow[] } {
  if (db === undefined || text.length === 0) return { symbols: [], analyzerNames: [], comments: [] };
  const pattern = `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
  const only = origins === undefined ? "" : ` AND origin IN (${origins.map(() => "?").join(", ")})`;
  const values = origins ?? [];
  const symbols = prepare(db, `SELECT ${FACTS.symbols.columns} FROM current_symbols WHERE space = ? AND name LIKE ? ESCAPE '\\'${only} ORDER BY address LIMIT ?`)
    .all(space, pattern, ...values, limit)
    .map((row) => toSymbol(row as Raw));
  const analyzerNames = prepare(db, `SELECT ${FACTS.analyzer_names.columns} FROM current_analyzer_names WHERE space = ? AND name LIKE ? ESCAPE '\\'${only} ORDER BY address LIMIT ?`)
    .all(space, pattern, ...values, limit)
    .map((row) => toSymbol(row as Raw));
  const comments = prepare(db, `SELECT ${FACTS.comments.columns} FROM current_comments WHERE space = ? AND text LIKE ? ESCAPE '\\'${only} ORDER BY address, placement LIMIT ?`)
    .all(space, pattern, ...values, limit)
    .map((row) => toComment(row as Raw));
  return { symbols, analyzerNames, comments };
}
