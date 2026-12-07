// Runtime evidence for static analysis: the coverage as entry points,
// user/LLM code regions, JMP tables and jump and call targets as entry
// points, and the check that shows analyzer data over executed code.

import type { DatabaseSync } from "node:sqlite";

import { type AddressRange, COVERAGE, inRanges } from "@henols/c64-core/c64.ts";
import type { RefusedSeed, RefusedSeedReason } from "#src/native/types.ts";
import { listReferences, listRegions, type RegionRow } from "#src/knowledge/read.ts";
import { CODE_REGION_TYPES, DEFAULT_SPACE, INSTRUCTION_REGION_TYPES, isAnalyzer, isSemantic, type Analyzer, type Space } from "#src/knowledge/schema.ts";

/** The byte at an address of the analyzed image, or undefined outside it. */
export type ImageByte = (address: number) => number | undefined;

export function imageReader(bytes: Uint8Array, kind: "prg" | "flat64k"): ImageByte {
  if (kind === "flat64k") return (address) => bytes[address];
  const load = bytes[0]! | (bytes[1]! << 8);
  return (address) => (address >= load && address - load + 2 < bytes.length ? bytes[address - load + 2] : undefined);
}

/** Entry points from semantic knowledge beyond routines: the start of each code region, and each entry of a JMP table with its target. */
export function codeEntries(db: DatabaseSync | undefined, image: ImageByte, space: Space = DEFAULT_SPACE): number[] {
  const entries: number[] = [];
  for (const region of listRegions(db, undefined, undefined, undefined, space).filter((row) => isSemantic(row.origin))) {
    if (region.type === "code") entries.push(region.start);
    if (region.type !== "jumps") continue;
    for (let at = region.start; at + 2 <= region.end; at += 3) {
      entries.push(at);
      const low = image(at + 1);
      const high = image(at + 2);
      if (image(at) === 0x4c && low !== undefined && high !== undefined) entries.push(low | (high << 8));
    }
  }
  return entries;
}

/** The classes of an address for referenceTargets, as bits of a 64 KiB map. */
const CODE = 1;
const SEMANTIC_DATA = 2;
const NO_TARGET = 4;

/**
 * The targets of the jump and call references from code in the knowledge,
 * inside the image: entry points for DXA. DXA drops code that it
 * reaches on one route only when another route runs into an instruction, for
 * example into the operand of a BIT skip; which code it drops changes with
 * the seeds. A target in a data range would make that range code, and DXA
 * cannot decode both instructions of a dual-use region: such targets are left out.
 * `dualUse` adds the dual-use regions that this run found and that the knowledge
 * does not have yet. The references of the analyzer that runs are left out: fed back, a wrong
 * decode would seed itself, and a re-analysis could not retire it. A
 * reference from a data region of the user or the LLM is left out too: their
 * regions win over the code region of an analyzer.
 */
export function referenceTargets(db: DatabaseSync | undefined, analyzer: Analyzer, image: ImageByte, ranges: { data: readonly AddressRange[]; dualUse: readonly AddressRange[] }, space: Space = DEFAULT_SPACE): number[] {
  const map = new Uint8Array(0x10000);
  const mark = (range: AddressRange, bit: number) => {
    for (let address = range.start; address <= range.end; address++) map[address]! |= bit;
  };
  for (const region of listRegions(db, undefined, undefined, undefined, space)) {
    if (INSTRUCTION_REGION_TYPES.includes(region.type)) mark(region, CODE);
    else if (isSemantic(region.origin)) mark(region, SEMANTIC_DATA);
    if (region.type === "dual-use") mark(region, NO_TARGET);
  }
  for (const range of [...ranges.data, ...ranges.dualUse]) mark(range, NO_TARGET);
  const targets = new Set<number>();
  for (const reference of listReferences(db, undefined, undefined, undefined, space)) {
    if (reference.kind !== "jump" && reference.kind !== "call") continue;
    if (reference.origin !== analyzer && (map[reference.from]! & (CODE | SEMANTIC_DATA)) === CODE) targets.add(reference.to);
  }
  return [...targets].filter((address) => image(address) !== undefined && (map[address]! & NO_TARGET) === 0).sort((a, b) => a - b);
}

/** Analyzer data regions that hold executed instruction starts: the coverage shows code there. */
export function coverageConflicts(db: DatabaseSync | undefined, map: Uint8Array): Array<{ region: RegionRow; executed: number }> {
  const conflicts: Array<{ region: RegionRow; executed: number }> = [];
  for (const region of listRegions(db)) {
    if (!isAnalyzer(region.origin) || CODE_REGION_TYPES.includes(region.type) || region.type === "dual-use") continue;
    let executed = 0;
    for (let address = region.start; address <= region.end; address++) if ((map[address]! & COVERAGE.ramExecute) !== 0) executed++;
    if (executed > 0) conflicts.push({ region, executed });
  }
  return conflicts;
}

/**
 * The code regions of an analyzer on bytes that a run wrote and that no run
 * executed, each with the call and jump instructions outside it that reach it:
 * a wrong entry point leads an analyzer from code into data.
 */
export function writtenNotExecuted(db: DatabaseSync | undefined, analyzer: Analyzer, coverage: Uint8Array, space: Space = DEFAULT_SPACE): Array<{ start: number; end: number; from: number[] }> {
  const found: Array<{ start: number; end: number; from: number[] }> = [];
  for (const region of listRegions(db, undefined, "code", [analyzer], space)) {
    let written = false;
    let executed = false;
    for (let address = region.start; address <= region.end && !executed; address++) {
      executed = (coverage[address]! & COVERAGE.ramExecute) !== 0;
      written ||= (coverage[address]! & COVERAGE.ramWrite) !== 0;
    }
    if (executed || !written) continue;
    const outside = (address: number) => address < region.start || address > region.end;
    const from = listReferences(db, region, undefined, undefined, space).filter((reference) => (reference.kind === "call" || reference.kind === "jump") && !outside(reference.to) && outside(reference.from));
    found.push({ start: region.start, end: region.end, from: [...new Set(from.map((reference) => reference.from))].sort((a, b) => a - b) });
  }
  return found;
}

/**
 * The refused seeds without the known overlaps. An instruction that starts
 * inside another instruction, in a dual-use region, is a known overlap, for
 * example the second instruction of a BIT skip: one list of instructions cannot
 * hold both, so the analysis refuses the seed of one of them. That seed is not
 * a fault of the knowledge.
 */
export function withoutOverlaps(refused: readonly RefusedSeed[], dualUse: readonly AddressRange[]): RefusedSeed[] {
  const inner = (seed: RefusedSeed) => (seed.reason === "inside-instruction" ? seed.address : seed.reason === "into-instruction" ? seed.at : undefined);
  return refused.filter((seed) => {
    const start = inner(seed);
    return start === undefined || !inRanges(dualUse, start);
  });
}

/** Why an executed instruction start has no decoded instruction. */
export interface GapReason {
  address: number;
  reason: RefusedSeedReason | "not-reached";
  /** The instruction that holds the start or that its instruction runs into. */
  at?: number;
  /** The data range of the analysis that holds the start. */
  range?: { start: number; end: number };
}

/**
 * The reason of each coverage gap: the reason of the analysis when the gap
 * was a seed that it refused; else inside a decoded instruction, in a data
 * range of the analysis, or not reached by any flow or seed.
 */
export function explainGaps(gaps: readonly number[], instructions: ReadonlyArray<{ address: number; bytes: string }>, refused: readonly RefusedSeed[], dataRanges: ReadonlyArray<{ start: number; end: number }>): GapReason[] {
  const holder = new Map<number, number>();
  for (const instruction of instructions) for (let offset = 1; offset < instruction.bytes.length / 2; offset++) holder.set(instruction.address + offset, instruction.address);
  const refusedAt = new Map(refused.map((seed) => [seed.address, seed]));
  return gaps.map((address): GapReason => {
    const seed = refusedAt.get(address);
    if (seed !== undefined) return { ...seed };
    const at = holder.get(address);
    if (at !== undefined) return { address, reason: "inside-instruction", at };
    const range = dataRanges.find((item) => address >= item.start && address <= item.end);
    if (range !== undefined) return { address, reason: "in-data", range: { start: range.start, end: range.end } };
    return { address, reason: "not-reached" };
  });
}
