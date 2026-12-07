// The c64-static-analysis script: analyzes the program in the knowledge
// with DXA (fast first pass) or the decompiler (deeper), which it runs itself, seeded
// from current knowledge and the coverage of the knowledge, and imports the
// structural findings into .c64-re-tools/knowledge/.

import type { DatabaseSync } from "node:sqlite";

import { COVERAGE, coverageEntries, coverageSeedKinds, dxaFallThrough, executedStarts, formatC64Address, formatC64Byte, formatC64RangeFields, inRanges, prgRange, rangesOverlap, romOnlyRanges } from "@henols/c64-core/c64.ts";
import { isRefusal, Refusal } from "@henols/c64-core/errors.ts";
import { WireFailure } from "@henols/vice-mcp/host-client/tools.ts";
import { writeReported } from "@henols/vice-mcp/host-client/transfer.ts";
import { knowledgeNames } from "#src/knowledge/names.ts";
import { analyze as analyzeWithDxa } from "#src/native/dxa.ts";
import { analyze as analyzeWithDecompiler } from "#src/native/decompiler/analyze.ts";
import { localToolContext } from "#src/native/local.ts";
import { DECOMPILER_LIMITS, DXA_LIMITS, type RefusedSeed, type SeedReport } from "#src/native/types.ts";
import { openForRead, withRead, withWrite } from "#src/knowledge/database.ts";
import { analyzedBytes, operandImages, programCoverage, requireProgram } from "#src/knowledge/program.ts";
import { applyBatch, type BatchOperation } from "#src/knowledge/write.ts";
import { importFindings, lastToolVersion, runProvenance, type ImportConflict, type ImportContext, type ImportResult, type NormalizedFindings } from "#src/knowledge/import.ts";
import { currentRevision, listMacros, listMacroUses, listPatches, listReferences, listRegions, listSymbols } from "#src/knowledge/read.ts";
import { CODE_REGION_TYPES, DEFAULT_SPACE, SEMANTIC_ORIGINS, type Analyzer } from "#src/knowledge/schema.ts";
import { platformAddresses, platformNames, platformNamesFor, romUseOfProgram, type RomUse } from "#src/platform.ts";
import { listed, OPTIONS, reply, runScript, UsageError, type Call } from "#src/script.ts";
import { codeEntries, coverageConflicts, imageReader, referenceTargets, withoutOverlaps, writtenNotExecuted, explainGaps, type GapReason, type ImageByte } from "./lib/coverage.ts";
import { decidedFromKnowledge, dxaFindings, decompilerFindings, seedsFromKnowledge } from "./lib/findings.ts";
import { findIdioms } from "./lib/idioms.ts";
import { instructionList } from "./lib/instructions.ts";
import { CATALOGUE, findMacroUses, type MacroCandidate } from "./lib/macros.ts";
import { findPitfalls, type Pitfall } from "./lib/pitfalls.ts";
import { findPointers, type PointerCandidate } from "./lib/pointers.ts";
import { flowFromExecuted, rangeFacts, type RangeFacts } from "./lib/triage.ts";

/** The rest of a cut label or function list: the knowledge has all of them as analyzer names. */
const ALL_NAMES = "a larger --max-listed. The project knowledge has all of them as analyzer names";
/** The rest of a cut region list: the knowledge has all of them. */
const ALL_REGIONS = "a larger --max-listed. The project knowledge has all of them as regions";

/**
 * The result with a hint for what the agent does next: conflicts to examine,
 * analyzer data over executed code to classify, and macro candidates to write.
 * The envelope adds the sentence for a cut list.
 */
function withHint(
  body: Record<string, unknown>,
  facts: {
    conflicts: number;
    coverageConflicts: number;
    macros: { candidates: number; applied: boolean; revision: string | null | undefined };
    version: { now: string | undefined; last: string | undefined; revision: string | null };
    retiredReferences: number;
    guards: { refused: number; writtenNotExecuted: number };
    cut: Cut;
  },
) {
  const { conflicts, coverageConflicts, macros, version, retiredReferences, guards, cut } = facts;
  const hints: string[] = [];
  if (cut.entryPoints.length + cut.codeStarts.length + cut.dataRanges.length > 0) hints.push(overLimitHint(cut));
  if (guards.refused > 0) hints.push(`The analysis did not decode ${guards.refused} seeds in the program or of --entry: seeds.refused gives each refused seed with its reason. A seed inside an instruction or in data is often a wrong routine or region in the project knowledge. Examine it in the listing, and correct the project knowledge.`);
  if (guards.writtenNotExecuted > 0) hints.push("Each range in writtenNotExecuted is code of the analyzer on bytes that the runs wrote and never executed. Its from gives the instructions that reach it. Examine the routine that holds them: a wrong entry point leads the analyzer into data. Correct the project knowledge, and run the analysis again.");
  if (version.revision !== null && version.now !== undefined && version.last !== undefined && version.now !== version.last) {
    hints.push(`The last analysis of this program used ${version.last}. Thus a change in revision ${version.revision} can come from the new analyzer version, and not from the program or the project knowledge.`);
  }
  // A leftover is data that no reference reads: a retired reference can make one.
  if (retiredReferences > 0) hints.push("The analysis retired references. A data range that only a retired reference used can be a leftover now. Generate the source again, and examine the leftovers that changed.");
  if (conflicts > 0) hints.push("The analysis and the project knowledge disagree at each place in conflicts. Use access, references and reachable of each conflict. Code that a run executed is code. A range that static flow reaches and that no run executed is usually code on a branch that no run took. A range that no flow reaches and that a run read or wrote is usually data. If these facts do not decide, find the answer in the emulator. Then correct the project knowledge.");
  if (coverageConflicts > 0) hints.push("The coverage shows executed code in each range of coverageConflicts. Classify each range as code, or as dual-use when its bytes are also data, in the project knowledge.");
  if (typeof macros.revision === "string") hints.push("The project knowledge has the macro candidates now. Generate the source again.");
  else if (!macros.applied && macros.candidates > 0) hints.push("Examine idioms.candidates.macros. To write them to the project knowledge, run the analysis again with --apply-macros.");
  if (hints.length === 0) return body;
  return reply(body, { hint: hints.join(" ") });
}

/** The seeds over the limits of the analyzer. */
interface Cut {
  analyzer: Analyzer;
  entryPoints: readonly number[];
  codeStarts: readonly number[];
  dataRanges: ReadonlyArray<{ start: number; end: number }>;
}

/**
 * What the analyzer did not get because of its limits, and why its findings
 * there are not facts about the program. A routine in the knowledge or an
 * --entry does not help: it is a seed too, and it puts another seed over the limit.
 */
function overLimitHint(cut: Cut): string {
  const span = (kind: string, ranges: ReadonlyArray<{ start: number; end: number }>) =>
    ranges.length === 0 ? [] : [`${ranges.length} ${kind} from ${formatC64Address(Math.min(...ranges.map((range) => range.start)))} to ${formatC64Address(Math.max(...ranges.map((range) => range.end)))}`];
  const at = (addresses: readonly number[]) => addresses.map((address) => ({ start: address, end: address }));
  const parts = [...span("entry points", at(cut.entryPoints)), ...span("code starts", at(cut.codeStarts)), ...span("data ranges", cut.dataRanges)];
  const decompiler = cut.analyzer === "dxa" && cut.entryPoints.length > 0 ? ` The decompiler takes the coverage starts as code starts, at most ${DECOMPILER_LIMITS.codeStarts}: use its findings at these addresses.` : "";
  return `The analyzer did not get all seeds: they are over its limits (seeds.overLimit). It did not get ${parts.join(", ")}. Thus a finding or a conflict at these addresses can come from this cut, and not from the program. Do not correct the project knowledge for such a finding.${decompiler}`;
}

/**
 * The refused seeds that can be a fault of the project knowledge: a routine
 * outside the program can be code that the program copies there when it
 * runs, so only an --entry outside the program counts.
 */
function toCorrect(refused: readonly RefusedSeed[], entries: readonly number[]): number {
  return refused.filter((seed) => seed.reason !== "outside-program" || entries.includes(seed.address)).length;
}

/** A refused seed with $ addresses. */
function showRefused(seed: RefusedSeed) {
  return { address: formatC64Address(seed.address), reason: seed.reason, ...(seed.at === undefined ? {} : { at: formatC64Address(seed.at) }) };
}

/** The seeds part of a result: the counts that the analyzer got, the counts over its limits, and the seeds and data ranges that it left out. */
function seedsResult(given: Record<string, number>, overLimit: Record<string, number>, report: SeedReport, max: number) {
  const over = Object.fromEntries(Object.entries(overLimit).filter(([, count]) => count > 0));
  const byReason: Record<string, number> = {};
  for (const seed of report.refused) byReason[seed.reason] = (byReason[seed.reason] ?? 0) + 1;
  return {
    ...given,
    ...(Object.keys(over).length === 0 ? {} : { overLimit: over }),
    ...(report.refused.length === 0 ? {} : { refused: { ...listed(report.refused, max, showRefused), byReason } }),
    ...(report.dataRangesLeftOut.length === 0 ? {} : { dataRangesLeftOut: listed(report.dataRangesLeftOut, max, (range) => ({ ...formatC64RangeFields(range), code: formatC64Address(range.code) })) }),
  };
}

/** A pitfall with $ addresses and what goes wrong. */
function showPitfall(pitfall: Pitfall) {
  return {
    kind: pitfall.kind,
    at: formatC64Address(pitfall.at),
    store: formatC64Address(pitfall.store),
    problem: "A read of $D011 gives raster bit 8 in bit 7; the write sets bit 8 of the raster compare. Clear bit 7 (AND #$7F) unless the code wants a compare at line 256 or later.",
  };
}

/** A pointer candidate with $ addresses, and the operand writes that would name it. */
function showPointer(candidate: PointerCandidate) {
  if (candidate.kind === "sprite pointer") {
    return { kind: candidate.kind, at: formatC64Address(candidate.at), to: formatC64Address(candidate.to), value: formatC64Byte(candidate.value), target: formatC64Address(candidate.target), assumes: "VIC bank 0 and the screen at $0400" };
  }
  return { kind: candidate.kind, to: formatC64Address(candidate.to), target: formatC64Address(candidate.target), low: formatC64Address(candidate.low), high: formatC64Address(candidate.high) };
}

/** A macro candidate with $ addresses and its source line. */
function showMacro(candidate: MacroCandidate) {
  return { macro: candidate.macro, start: formatC64Address(candidate.start), end: formatC64Address(candidate.end), args: candidate.args, text: `+${candidate.macro} ${candidate.args.join(", ")}` };
}

/**
 * The macro candidates in the current code regions of every origin,
 * with the names of the knowledge in their args, else the platform names of
 * the ROMs that the program uses, as c64-source names them. A candidate is left out when
 * a name or a reference target is inside it, or a patch or a use overlaps it:
 * c64-source would write its instructions. The same use in the knowledge is
 * known. The writes are the candidates with the macros they need, without the
 * candidates that start at an address of `skip`. A macro of the catalogue that
 * the knowledge has with another body leaves its candidates out of the writes.
 */
function macroCandidates(db: DatabaseSync | undefined, space: string, byteAt: ImageByte, romUse: RomUse, skip: ReadonlySet<number>) {
  // The platform names that c64-source uses: a name of a ROM that the program does not use is no arg.
  const platform = space === DEFAULT_SPACE ? new Map(platformNamesFor(romUse).map((entry) => [entry.address, entry.name])) : new Map<number, string>();
  const semantic = new Map(listSymbols(db, undefined, undefined, [...SEMANTIC_ORIGINS], space).map((symbol) => [symbol.address, symbol.name]));
  const code = listRegions(db, undefined, "code", undefined, space);
  const found = findMacroUses(byteAt, code, (address) => semantic.get(address) ?? platform.get(address));
  const named = new Set([...listSymbols(db, undefined, undefined, undefined, space).map((symbol) => symbol.address), ...listReferences(db, undefined, undefined, undefined, space).map((reference) => reference.to)]);
  const patches = listPatches(db, undefined, undefined, undefined, space);
  const uses = listMacroUses(db, undefined, undefined, undefined, space);
  const candidates: MacroCandidate[] = [];
  let known = 0;
  let leftOut = 0;
  for (const candidate of found) {
    const same = uses.find((use) => use.start === candidate.start && use.end === candidate.end && use.macro === candidate.macro && use.args.join(",") === candidate.args.join(","));
    if (same !== undefined) known++;
    else if ([...named].some((address) => address > candidate.start && address <= candidate.end) || patches.some((patch) => rangesOverlap(patch, candidate)) || uses.some((use) => rangesOverlap(use, candidate))) leftOut++;
    else candidates.push(candidate);
  }
  // A macro of the catalogue goes into the writes unless the knowledge has it; with another body, its uses stay out.
  const macros = new Map(listMacros(db, undefined, space).map((macro) => [macro.name, macro]));
  const writes: BatchOperation[] = [];
  const other = new Set<string>();
  const chosen = candidates.filter((candidate) => !skip.has(candidate.start));
  for (const idiom of CATALOGUE.filter((item) => chosen.some((candidate) => candidate.macro === item.name))) {
    const existing = macros.get(idiom.name);
    if (existing === undefined) writes.push({ op: "macro", space, name: idiom.name, params: [...idiom.params], body: idiom.body, comment: idiom.comment });
    else if (existing.params.join(",") !== idiom.params.join(",") || existing.body !== idiom.body) other.add(idiom.name);
  }
  for (const candidate of chosen) {
    if (other.has(candidate.macro)) continue;
    writes.push({ op: "use", space, start: candidate.start, end: candidate.end, macro: candidate.macro, args: candidate.args });
  }
  const notCandidates = [...skip].filter((address) => !candidates.some((candidate) => candidate.start === address)).sort((a, b) => a - b);
  return { candidates, known, leftOut, writes, skipped: candidates.length - chosen.length, notCandidates, otherMacros: [...other].map((name) => `The knowledge has another macro ${name}: its candidates are not written.`) };
}

/** The facts of a range with $ addresses; the references are a list that --max-listed cuts. */
function showFacts(facts: RangeFacts, max: number) {
  return {
    ...(facts.access === undefined ? {} : { access: facts.access }),
    references: listed(facts.references, max, (reference) => ({ from: formatC64Address(reference.from), kind: reference.kind })),
    ...(facts.reachable === undefined ? {} : { reachable: facts.reachable }),
  };
}

/** A conflict of code and data, with the facts of its range; a conflict that evidence decided, or of a name, has no facts. */
function showConflictFacts(conflict: ImportConflict, analyzer: Analyzer, factsOf: (range: { start: number; end: number }) => RangeFacts, max: number): Record<string, unknown> {
  const shown = showConflict(conflict, analyzer);
  if (conflict.category === "region") return { ...shown, ...showFacts(factsOf(conflict), max) };
  if (conflict.category === "symbol" && conflict.reason === "kind") return { ...shown, ...showFacts(factsOf({ start: conflict.address, end: conflict.address }), max) };
  return shown;
}

/**
 * The facts of the ranges of the conflicts, from the knowledge after both
 * imports: the coverage, the references, and the flow from executed code
 * through the program, which ends in data of the user or the LLM.
 */
function conflictFacts(db: DatabaseSync | undefined, space: string, memory: Uint8Array, inImage: (address: number) => boolean, coverage: Uint8Array | undefined): (range: { start: number; end: number }) => RangeFacts {
  const references = listReferences(db, undefined, undefined, undefined, space);
  const data = listRegions(db, undefined, undefined, [...SEMANTIC_ORIGINS], space).filter((region) => !CODE_REGION_TYPES.includes(region.type) && region.type !== "dual-use");
  const isData = (address: number) => data.some((region) => address >= region.start && address <= region.end);
  const { removedReference } = decidedFromKnowledge(db, space);
  // The flow is computed only when a conflict asks for it.
  let flow: Set<number> | undefined;
  return (range) => {
    if (coverage !== undefined) flow ??= flowFromExecuted({ memory, inImage, coverage, references, isData, removedReference });
    return rangeFacts(coverage, references, flow)(range);
  };
}

/** One conflict: what the knowledge has, and what the analyzer found, under the analyzer's name. */
function showConflict(conflict: ImportConflict, analyzer: Analyzer): Record<string, unknown> {
  if (conflict.category === "code-evidence") {
    return {
      range: formatC64RangeFields(conflict),
      [analyzer]: conflict.finding,
      ...(conflict.executed === undefined ? {} : { executed: formatC64Address(conflict.executed) }),
      ...(conflict.symbol === undefined ? {} : { knowledge: { ...conflict.symbol, address: formatC64Address(conflict.symbol.address) } }),
      problem: conflict.executed !== undefined ? "a run executed code here: the data finding is not imported" : "the knowledge has a code name here: the data finding is not imported",
    };
  }
  if (conflict.category === "symbol") {
    return {
      at: formatC64Address(conflict.address),
      knowledge: { name: conflict.current.name, kind: conflict.current.kind, origin: conflict.current.origin, at: formatC64Address(conflict.current.address) },
      [analyzer]: conflict.finding,
      problem: conflict.reason === "kind" ? "code and data disagree" : "another address has this name",
    };
  }
  return {
    range: formatC64RangeFields(conflict),
    knowledge: conflict.current,
    [analyzer]: conflict.finding,
    problem: "code and data disagree",
  };
}

/**
 * Imports one analyzer's findings as one revision, refused when knowledge
 * changed since the seeds were read. A refused import creates no knowledge.
 * The revision records the image hash and the analyzer version.
 */
function record(findings: NormalizedFindings, revision: string, description: string, provenance: Pick<ImportContext, "inputHash" | "toolVersion" | "evidence">) {
  let imported: ImportResult;
  try {
    imported = withWrite((db) => importFindings(db, findings, { expectedRevision: revision, description, ...provenance }));
  } catch (error) {
    if (error instanceof Refusal && error.code === "stale-revision") {
      throw new Refusal("stale-revision", "The knowledge changed during the analysis. Nothing was imported. Run the analysis again.");
    }
    throw error;
  }
  return {
    revision: imported.revision,
    changes: { names: imported.names, regions: imported.regions, references: imported.references },
    conflicts: imported.conflicts,
  };
}

async function analyze(call: Call): Promise<unknown> {
  const entries = call.addresses("entry");
  const decompile = call.addresses("decompile");
  if (decompile.length > 32) throw new UsageError("--decompile takes at most 32 routines");
  const max = call.count("max-listed")!;
  const analyzer = call.string("analyzer") as "dxa" | "decompiler";
  const listingPath = call.string("out-listing");
  const instructionsPath = call.string("out-instructions");
  const applyMacros = call.flag("apply-macros");
  const skip = new Set(call.addresses("skip"));
  if (skip.size > 0 && !applyMacros) throw new UsageError("--skip works only with --apply-macros: it names a macro candidate that the run does not write");
  if (analyzer === "dxa" && decompile.length > 0) throw new UsageError("--decompile works only with --analyzer decompiler");
  if (analyzer === "decompiler" && listingPath !== undefined) throw new UsageError("--out-listing works only with --analyzer dxa");
  if (analyzer === "dxa" && instructionsPath !== undefined) throw new UsageError("--out-instructions works only with --analyzer decompiler");
  const space = call.space;
  const reader = openForRead();
  const program = requireProgram(reader, space);
  // A coverage map is of the C64 CPU: VICE keeps none for the drive.
  const covered = space === DEFAULT_SPACE ? programCoverage(reader) : undefined;
  const coverage = covered?.map;
  const { bytes, kind: imageKind } = analyzedBytes(program);
  // The analyzer sees all bytes it gets; the coverage seeds only the program, as c64-source does.
  const byteAt = imageReader(bytes, imageKind);
  const inProgram: ImageByte = (address) => (inRanges(program.segments, address) ? program.byteAt(address) : undefined);
  // With coverage, a code finding over an executed instruction start replaces the data of the other analyzer.
  const executed = coverage === undefined ? {} : { executed: (address: number) => (coverage[address]! & COVERAGE.ramExecute) !== 0 };
  const loaded = imageKind === "flat64k" ? { start: 0x0000, end: 0xffff } : prgRange(bytes);
  // The idioms read only the program: a table that runs past a segment gets no targets from the 0 bytes of the 64 KiB.
  // The regions and the removals of the user and the LLM win over the idioms.
  const idioms = findIdioms(inProgram, { start: loaded.start, end: loaded.end }, covered, decidedFromKnowledge(reader, space));

  const revision = currentRevision(reader);
  const seeds = seedsFromKnowledge(reader, entries, space, executed.executed);
  const fromCoverage = coverage === undefined ? [] : coverageEntries(coverage, inProgram);
  const known = [...seeds.entryPoints, ...codeEntries(reader, byteAt, space)];
  // Idiom tables and the RAM under ROM that the runs never used are data for this run too; semantic data ranges come first.
  // A range with an entry point of the knowledge or --entry in it is left out: that code stays code.
  const fromRom = coverage === undefined ? [] : romOnlyRanges(coverage, byteAt).filter((range) => !known.some((entry) => entry >= range.start && entry <= range.end));
  const limits = analyzer === "dxa" ? DXA_LIMITS : DECOMPILER_LIMITS;
  const dataRanges = [...seeds.dataRanges];
  for (const range of [...idioms.dataRanges, ...fromRom]) if (!dataRanges.some((seed) => range.start <= seed.end && range.end >= seed.start)) dataRanges.push(range);
  seeds.dataRanges = dataRanges.slice(0, limits.dataRanges);
  // Knowledge routines and --entry first, then code regions and JMP tables, then idioms, then coverage, then for DXA the
  // jump and call targets of the knowledge, up to the seed bound of the analyzer: at most 1024 entry points for the decompiler
  // and 8192 for DXA, and for the decompiler at most DECOMPILER_LIMITS.codeStarts (8192) coverage flow starts that are code
  // in a routine. coverageSeeds gives what was used. The decompiler takes the coverage as code starts without a function.
  // DXA has one list, without the coverage starts that it reaches by fall-through from another seed, for example the
  // instruction after a JSR. Each target stays a seed: DXA drops routes that fall-through would show as reached.
  const targets = analyzer === "dxa" ? referenceTargets(reader, analyzer, inProgram, { data: seeds.dataRanges, dualUse: idioms.findings.regions.filter((region) => region.type === "dual-use") }, space) : [];
  const fallThrough = (from: readonly number[]) => (coverage === undefined ? new Set<number>() : dxaFallThrough(from, coverage, inProgram, seeds.dataRanges));
  const reached = analyzer === "dxa" ? fallThrough([...known, ...idioms.entryPoints, ...fromCoverage]) : new Set<number>();
  const kinds = analyzer === "dxa" || coverage === undefined ? { routines: fromCoverage.filter((entry) => !reached.has(entry)), codeStarts: [] } : coverageSeedKinds(coverage, inProgram);
  const ordered = [...new Set([...known, ...idioms.entryPoints, ...kinds.routines, ...targets])];
  seeds.entryPoints = ordered.slice(0, limits.entryPoints).sort((a, b) => a - b);
  const seeded = new Set(seeds.entryPoints);
  const allCodeStarts = kinds.codeStarts.filter((entry) => !seeded.has(entry));
  const codeStarts = allCodeStarts.slice(0, limits.codeStarts);
  // The seeds over the limits of the analyzer: it never sees them.
  const cut = { analyzer, entryPoints: ordered.slice(limits.entryPoints), codeStarts: allCodeStarts.slice(limits.codeStarts), dataRanges: dataRanges.slice(limits.dataRanges) };
  const overLimit = { entryPoints: cut.entryPoints.length, codeStarts: cut.codeStarts.length, dataRanges: cut.dataRanges.length };
  const usedRanges = new Set(seeds.dataRanges);
  const romUsed = fromRom.filter((range) => usedRanges.has(range)).length;
  // DXA also decodes a coverage start that it did not get, when a seed that it got reaches the start by fall-through.
  const followed = analyzer === "dxa" ? fallThrough(seeds.entryPoints) : new Set<number>();
  const started = new Set(codeStarts);
  const coverageUsed = fromCoverage.filter((entry) => seeded.has(entry) || started.has(entry) || followed.has(entry)).length;
  // Platform names are C64 names: drive code and banks get none.
  const platform = space === DEFAULT_SPACE ? platformNames() : [];
  /** The analyzer version of the last analysis of these bytes: a new version can change the findings by itself. */
  const lastVersion = reader === undefined ? undefined : lastToolVersion(reader, analyzer, bytes);
  reader?.close();
  /** Imports the idioms as their own revision, after the analyzer's. */
  const importIdioms = () => withWrite((db) => importFindings(db, { ...idioms.findings, space }, { description: "Idioms in the program" }));
  /** The idioms part of a result, from the knowledge after both imports. */
  const idiomsResult = (db: DatabaseSync | undefined, imported: ImportResult) => {
    // The macro candidates read the code regions after both imports.
    const macros = macroCandidates(db, space, byteAt, romUseOfProgram(coverage, program.state), skip);
    // With --apply-macros, the candidates and their macros are a third revision of the LLM. It writes only macros and their uses, which the reads below do not read.
    const written = applyMacros && macros.writes.length > 0 ? withWrite((write) => applyBatch(write, { origin: "llm", description: "Macro candidates in the program", image: operandImages(write, platformAddresses()) }, macros.writes)) : undefined;
    // Platform pitfalls are C64 facts: drive code and banks get none. Pitfalls and pointers read the code regions after both imports.
    const code = listRegions(db, undefined, "code", undefined, space);
    const pitfalls = space === DEFAULT_SPACE ? findPitfalls(byteAt, code) : [];
    const pointers = findPointers(byteAt, { start: loaded.start, end: loaded.end }, code, {
      platform: (address) => platform.some((entry) => address >= entry.address && address <= entry.end),
      sprites: listRegions(db, undefined, "sprite", undefined, space),
    });
    const factsOf = conflictFacts(db, space, program.memory, (address) => inProgram(address) !== undefined, coverage);
    return {
      factsOf,
      idioms: {
        ...idioms.counts,
        revision: imported.revision,
        changes: { regions: imported.regions, references: imported.references },
        conflicts: imported.conflicts.map((conflict) => showConflictFacts(conflict, "heuristic", factsOf, max)),
        ...(idioms.leftOut.length === 0 ? {} : { leftOut: listed(idioms.leftOut, max, (item) => ({ ...formatC64RangeFields(item), kind: item.kind, reason: item.reason })) }),
        // Candidates are not knowledge: a larger --max-listed gives more of them.
        candidates: {
          dop: listed(idioms.candidates.dop, max, formatC64Address, "a larger --max-listed"),
          selfModified: listed(idioms.candidates.selfModified, max, formatC64Address, "a larger --max-listed"),
          pointers: listed(pointers, max, showPointer, "a larger --max-listed"),
          pitfalls: listed(pitfalls, max, showPitfall, "a larger --max-listed"),
          macros: {
            ...listed(macros.candidates, max, showMacro, "a larger --max-listed"),
            ...(macros.known === 0 ? {} : { known: macros.known }),
            ...(macros.leftOut === 0 ? {} : { leftOut: macros.leftOut }),
            ...(written === undefined ? {} : { revision: written.revision, writes: macros.writes.length }),
            ...(macros.skipped === 0 ? {} : { skipped: macros.skipped }),
            ...(macros.notCandidates.length === 0 ? {} : { notCandidates: macros.notCandidates.map(formatC64Address) }),
            ...(macros.otherMacros.length === 0 ? {} : { otherMacros: macros.otherMacros }),
          },
        },
      },
    };
  };
  /** The coverage part of a result: its seeds, and the analyzer data that it shows to be code. */
  const coverageResult = (db: DatabaseSync | undefined) => {
    if (coverage === undefined) return {};
    const conflicts = coverageConflicts(db, coverage);
    return {
      coverageSeeds: { entryPoints: fromCoverage.length, used: coverageUsed, romOnlyRanges: fromRom.length, romOnlyUsed: romUsed },
      coverageConflicts: conflicts.map(({ region, executed }) => ({
        range: formatC64RangeFields(region),
        knowledge: { type: region.type, origin: region.origin },
        executed,
        problem: "coverage shows code",
      })),
    };
  };
  /**
   * The result from the knowledge after both imports: the fields of both
   * analyzers around the fields that only one gives (`gaps` after the
   * coverage, `tail` after the idioms), and the hint. A seed that the
   * analysis refused because of a known overlap is not a refused seed: it
   * is no fault of the knowledge. Read after the idioms, which write dual-use regions.
   */
  const resultOf = (
    db: DatabaseSync | undefined,
    run: { toolVersion: string | undefined; imported: ReturnType<typeof record>; report: SeedReport; given: Record<string, number>; overLimit: Record<string, number>; found: ReturnType<typeof idiomsResult>; gaps?: Record<string, unknown>; tail: Record<string, unknown> },
  ) => {
    const runOnWritten = coverage === undefined ? [] : writtenNotExecuted(db, analyzer, coverage, space);
    const { factsOf, ...found } = run.found;
    const refused = withoutOverlaps(run.report.refused, listRegions(db, undefined, "dual-use", undefined, space));
    const body = {
      analyzer,
      ...(run.toolVersion === undefined ? {} : { analyzerVersion: run.toolVersion }),
      ...(space === DEFAULT_SPACE ? {} : { space }),
      ...run.imported,
      conflicts: run.imported.conflicts.map((conflict) => showConflictFacts(conflict, analyzer, factsOf, max)),
      seeds: seedsResult(run.given, run.overLimit, { ...run.report, refused }, max),
      ...coverageResult(db),
      ...run.gaps,
      ...(runOnWritten.length === 0 ? {} : { writtenNotExecuted: listed(runOnWritten, max, showWritten) }),
      ...found,
      ...run.tail,
    };
    return withHint(body, {
      conflicts: run.imported.conflicts.length + found.idioms.conflicts.length,
      coverageConflicts: body.coverageConflicts?.length ?? 0,
      macros: { candidates: found.idioms.candidates.macros.count, applied: applyMacros, revision: found.idioms.candidates.macros.revision },
      version: { now: run.toolVersion, last: lastVersion, revision: run.imported.revision },
      retiredReferences: run.imported.changes.references.retired,
      guards: { refused: toCorrect(refused, entries), writtenNotExecuted: runOnWritten.length },
      cut,
    });
  };
  if (analyzer === "dxa") {
    const { result, attachments, seeds: report } = await analyzeWithDxa({ imageKind, ...seeds }, bytes, localToolContext());
    const listing = attachments[0]!.toString("utf8");
    // The listing is written only after the import: a refused import leaves no new file.
    const imported = record({ ...dxaFindings(result), space, ...executed }, revision, "DXA analysis of the program", runProvenance(bytes, result.toolVersion));
    let written: ReturnType<typeof writeReported> | undefined;
    if (listingPath !== undefined) {
      try {
        written = writeReported(listingPath, listing, { what: "--out-listing" });
      } catch (error) {
        const recorded = imported.revision === null ? "The knowledge did not change." : `The knowledge has the findings as revision ${imported.revision}.`;
        throw new WireFailure(isRefusal(error) ? error.code : "operation-failed", `The script did not write the listing to ${listingPath}: ${(error as Error).message.replace(/\.$/, "")}. ${recorded}`);
      }
    }
    const idiomsImported = importIdioms();
    return withRead((db) =>
      resultOf(db, {
        toolVersion: result.toolVersion,
        imported,
        report,
        given: { entryPoints: seeds.entryPoints.length, dataRanges: seeds.dataRanges.length },
        overLimit: { entryPoints: overLimit.entryPoints, dataRanges: overLimit.dataRanges },
        found: idiomsResult(db, idiomsImported),
        tail: {
          coverage: result.coverage.map(formatC64RangeFields),
          regions: listed(result.regions, max, (region) => ({ ...formatC64RangeFields(region), classification: region.classification }), ALL_REGIONS),
          labels: listed(result.labels, max, (label) => ({ address: formatC64Address(label.address), name: label.name }), ALL_NAMES),
          ...(written === undefined ? {} : { listing: written }),
        },
      }),
    );
  }

  const { result, seeds: report } = await analyzeWithDecompiler({ imageKind, ...seeds, codeStarts, decompile }, bytes, localToolContext());
  // Executed instruction starts that the decompiler did not decode: the instruction list and the source miss them.
  const decoded = new Set(result.instructions.map((instruction) => instruction.address));
  const imported = record({ ...decompilerFindings(result), space, ...executed }, revision, "Decompiler analysis of the program", runProvenance(bytes, result.toolVersion));
  const idiomsImported = importIdioms();
  return withRead((db) => {
    const found = idiomsResult(db, idiomsImported);
    // A start inside a dual-use region is a known overlap, for example the second instruction of a BIT skip: one list cannot hold both.
    // Read after the idioms, which write those regions.
    const overlaps = coverage === undefined ? [] : listRegions(db, undefined, "dual-use", undefined, space);
    const gaps = coverage === undefined ? [] : executedStarts(coverage, inProgram).filter((address) => address >= loaded.start && address <= loaded.end && !decoded.has(address) && !inRanges(overlaps, address));
    // The data ranges that the decompiler used: not the ranges that hold a seed, and only the part in the program.
    const explained = explainGaps(gaps, result.instructions, report.refused, report.dataRanges);
    let instructions: Record<string, unknown> | undefined;
    if (instructionsPath !== undefined) {
      const list = instructionList(result.instructions, coverage);
      instructions = { count: list.length, ...writeReported(instructionsPath, `${JSON.stringify(list, null, 1)}\n`, { what: "--out-instructions" }) };
    }
    return resultOf(db, {
      toolVersion: result.toolVersion,
      imported,
      report,
      given: { entryPoints: seeds.entryPoints.length, codeStarts: codeStarts.length, dataRanges: seeds.dataRanges.length },
      overLimit,
      found,
      gaps: coverage === undefined ? {} : { coverageGaps: listed(explained, max, showGap, "a larger --max-listed") },
      tail: {
        ...(instructions === undefined ? {} : { instructions }),
        coverage: result.coverage.map(formatC64RangeFields),
        functions: listed(result.functions, max, (fn) => ({ entry: formatC64Address(fn.entry), name: fn.name }), ALL_NAMES),
        decompilations: result.decompilations.map((item) => ({ entry: formatC64Address(item.entry), text: item.text, ...(item.truncated ? { truncated: true } : {}) })),
        ...((result.notDecompiled ?? []).length === 0
          ? {}
          : { notDecompiled: result.notDecompiled!.map((item) => ({ entry: formatC64Address(item.entry), reason: item.reason })) }),
      },
    });
  });
}

/** A coverage gap with $ addresses. */
function showGap(gap: GapReason) {
  return { address: formatC64Address(gap.address), reason: gap.reason, ...(gap.at === undefined ? {} : { at: formatC64Address(gap.at) }), ...(gap.range === undefined ? {} : { range: formatC64RangeFields(gap.range) }) };
}

/** A range of writtenNotExecuted with $ addresses. */
function showWritten(range: { start: number; end: number; from: number[] }) {
  return { ...formatC64RangeFields(range), from: range.from.map(formatC64Address) };
}

await runScript({
  name: "static-analysis",
  summary: "Analyzes the program in the knowledge with DXA or the decompiler, seeded from the knowledge and its coverage, and imports the structural findings into the knowledge.",
  names: knowledgeNames,
  commands: [
    {
      name: "analyze",
      summary: "Runs the analyzer over the program in the knowledge and imports what it finds as one revision, then the 6502 idioms as a second one.",
      options: {
        analyzer: { kind: "choice", value: "<dxa|decompiler>", choices: ["dxa", "decompiler"], default: "decompiler", help: "dxa (a fast first pass) or decompiler (deeper, the default)" },
        entry: { ...OPTIONS.entry, multiple: true, help: "an entry point of the program" },
        decompile: { kind: "address", value: "<address>", multiple: true, help: "decompiler: a routine to decompile, at most 32" },
        space: OPTIONS.space,
        "max-listed": { ...OPTIONS["max-listed"], help: "list at most n labels, functions or candidates (default 50, 0 for none). The counts are always given, and the knowledge has all labels and functions" },
        "out-listing": { kind: "path", output: "file", value: "<file>", help: "dxa: write the disassembly listing to this project file" },
        "out-instructions": { kind: "path", output: "file", value: "<file>", help: "decompiler: write every instruction (address, bytes, mnemonic, mode, operand, target, executed) to this project file as JSON" },
        "apply-macros": { kind: "flag", help: "write the macro candidates (the macros and their uses) to the project knowledge as one revision of the LLM" },
        skip: { kind: "address", value: "<address>", multiple: true, help: "with --apply-macros: the start of a macro candidate that is not correct. The run does not write it" },
      },
      notes: "The program and the coverage come from the project knowledge: put them into the project knowledge first. The executed code of the coverage gives entry points. Routine symbols in the knowledge are entry points too. The decompiler needs at least one entry point. DXA finds the SYS of a BASIC start by itself.",
      run: analyze,
    },
  ],
});
