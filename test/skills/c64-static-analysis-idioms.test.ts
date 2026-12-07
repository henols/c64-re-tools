// 6502 idioms that hide code: found by pattern, written as heuristic
// findings, and their targets seeded into the same analysis run.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { COVERAGE } from "@henols/c64-core/c64.ts";
import { openForRead, withWrite } from "../../src/knowledge/database.ts";
import { listReferences, listRegions } from "../../src/knowledge/read.ts";
import { classifyRegion } from "../../src/knowledge/write.ts";
import { DXA, findTool } from "../../src/native/discover.ts";
import { imageReader } from "../../skills/c64-static-analysis/scripts/lib/coverage.ts";
import { findIdioms } from "../../skills/c64-static-analysis/scripts/lib/idioms.ts";
import { findPointers } from "../../skills/c64-static-analysis/scripts/lib/pointers.ts";
import { findPitfalls } from "../../skills/c64-static-analysis/scripts/lib/pitfalls.ts";
import { readEnvelope } from "../kit.ts";
import { importImage, importPrg } from "../fixtures/program.ts";

const project = mkdtempSync(join(tmpdir(), "c64-re-tools-idioms-"));
after(() => rmSync(project, { recursive: true, force: true }));

/** A flat image with code placed at addresses, and the range that the tests analyze. */
function image(parts: Record<number, number[]>): { byteAt: ReturnType<typeof imageReader>; memory: Uint8Array } {
  const memory = new Uint8Array(0x10000).fill(0xea);
  for (const [address, bytes] of Object.entries(parts)) memory.set(bytes, Number(address));
  return { byteAt: imageReader(memory, "flat64k"), memory };
}
const RANGE = { start: 0x1000, end: 0x1fff };

test("an RTS dispatch with separate low and high tables gives both tables, the targets and jump references", () => {
  // $1000: LDA $1100,X / PHA / LDA $1200,X / PHA / RTS ; high bytes at $1100, low bytes at $1200, targets $1500 and $1600.
  const { byteAt } = image({ 0x1000: [0xbd, 0x00, 0x11, 0x48, 0xbd, 0x00, 0x12, 0x48, 0x60], 0x1100: [0x14, 0x15, 0x00], 0x1200: [0xff, 0xff, 0x00] });
  const found = findIdioms(byteAt, RANGE);
  assert.equal(found.counts.rtsTables, 1);
  assert.deepEqual(found.findings.regions, [
    { start: 0x1100, end: 0x1101, type: "bytes" },
    { start: 0x1200, end: 0x1201, type: "bytes" },
  ]);
  assert.deepEqual(found.findings.references, [
    { from: 0x1008, to: 0x1500, kind: "jump" },
    { from: 0x1008, to: 0x1600, kind: "jump" },
  ]);
  assert.ok(found.entryPoints.includes(0x1500) && found.entryPoints.includes(0x1600));
  assert.deepEqual(found.dataRanges, [{ start: 0x1100, end: 0x1101 }, { start: 0x1200, end: 0x1201 }], "the tables are data for the same run");
});

test("an RTS dispatch on a word table is one rts-addresses region, and on adjacent tables one split region", () => {
  // Word table at $1300: LDA $1301,X / PHA / LDA $1300,X / PHA / RTS with X stepping by 2.
  const word = findIdioms(image({ 0x1000: [0xbd, 0x01, 0x13, 0x48, 0xbd, 0x00, 0x13, 0x48, 0x60], 0x1300: [0xff, 0x14, 0xff, 0x15, 0x00, 0x00] }).byteAt, RANGE);
  assert.deepEqual(word.findings.regions, [{ start: 0x1300, end: 0x1303, type: "rts-addresses" }]);
  // Low bytes at $1300, high bytes right after at $1302.
  const split = findIdioms(image({ 0x1000: [0xbd, 0x02, 0x13, 0x48, 0xbd, 0x00, 0x13, 0x48, 0x60], 0x1300: [0xff, 0xff, 0x14, 0x15, 0x00] }).byteAt, RANGE);
  assert.deepEqual(split.findings.regions, [{ start: 0x1300, end: 0x1303, type: "rts-addresses-split" }]);
});

test("an idiom whose bytes another idiom already holds is left out with its reason", () => {
  // Two RTS dispatches on the low bytes at $1200: the first with the high bytes at $1100, the second with the high bytes at $1300.
  const found = findIdioms(image({ 0x1000: [0xbd, 0x00, 0x11, 0x48, 0xbd, 0x00, 0x12, 0x48, 0x60], 0x1010: [0xbd, 0x00, 0x13, 0x48, 0xbd, 0x00, 0x12, 0x48, 0x60], 0x1100: [0x14, 0x15, 0x00], 0x1200: [0xff, 0xff, 0x00], 0x1300: [0x16, 0x17, 0x00] }).byteAt, RANGE);
  assert.equal(found.counts.rtsTables, 1);
  assert.deepEqual(found.leftOut, [{ start: 0x1200, end: 0x1301, kind: "rts-table", reason: "overlaps-idiom" }]);
});

test("an RTS table ends before the table of another RTS dispatch, but not one entry in", () => {
  // Two RTS dispatches on word tables: $1300 for the first, $1304 for the second.
  const two = findIdioms(image({ 0x1000: [0xbd, 0x01, 0x13, 0x48, 0xbd, 0x00, 0x13, 0x48, 0x60], 0x1010: [0xbd, 0x05, 0x13, 0x48, 0xbd, 0x04, 0x13, 0x48, 0x60], 0x1300: [0xff, 0x14, 0xff, 0x15, 0xff, 0x16, 0xff, 0x17, 0x00, 0x00] }).byteAt, RANGE);
  assert.deepEqual(two.findings.regions, [{ start: 0x1300, end: 0x1303, type: "rts-addresses" }, { start: 0x1304, end: 0x1307, type: "rts-addresses" }]);
  assert.deepEqual(two.findings.references.map((reference) => [reference.from, reference.to]), [[0x1008, 0x1500], [0x1008, 0x1600], [0x1018, 0x1700], [0x1018, 0x1800]]);
  // A dispatch on the separate tables at $1100 and $1200, and one that reads them from the second entry (LDA $1101,X / LDA $1201,X): one table, both RTS go to its targets.
  const view = findIdioms(image({ 0x1000: [0xbd, 0x00, 0x11, 0x48, 0xbd, 0x00, 0x12, 0x48, 0x60], 0x1010: [0xbd, 0x01, 0x11, 0x48, 0xbd, 0x01, 0x12, 0x48, 0x60], 0x1100: [0x14, 0x15, 0x16, 0x00], 0x1200: [0xff, 0xff, 0xff, 0x00] }).byteAt, RANGE);
  assert.deepEqual(view.findings.regions, [{ start: 0x1100, end: 0x1102, type: "bytes" }, { start: 0x1200, end: 0x1202, type: "bytes" }]);
  assert.deepEqual(view.findings.references.map((reference) => [reference.from, reference.to]), [[0x1008, 0x1500], [0x1008, 0x1600], [0x1008, 0x1700], [0x1018, 0x1600], [0x1018, 0x1700]]);
  // A pattern on the bytes at $1202 and $1203 gives no plausible target ($ffff + 1): it does not end the table at $1200.
  const noTarget = findIdioms(image({ 0x1000: [0xbd, 0x00, 0x11, 0x48, 0xbd, 0x00, 0x12, 0x48, 0x60], 0x1010: [0xbd, 0x03, 0x12, 0x48, 0xbd, 0x02, 0x12, 0x48, 0x60], 0x1100: [0x14, 0x15, 0x16, 0x17, 0x00], 0x1200: [0xff, 0xff, 0xff, 0xff, 0x00] }).byteAt, RANGE);
  assert.deepEqual(noTarget.findings.regions, [{ start: 0x1100, end: 0x1103, type: "bytes" }, { start: 0x1200, end: 0x1203, type: "bytes" }]);
});

test("an RTS table ends before an entry that a run wrote, unless a run wrote its first entry too", () => {
  // One word table of three entries at $1300.
  const { byteAt } = image({ 0x1000: [0xbd, 0x01, 0x13, 0x48, 0xbd, 0x00, 0x13, 0x48, 0x60], 0x1300: [0xff, 0x14, 0xff, 0x15, 0xff, 0x16, 0x00, 0x00] });
  assert.deepEqual(findIdioms(byteAt, RANGE).findings.regions, [{ start: 0x1300, end: 0x1305, type: "rts-addresses" }]);
  // A run wrote the low byte of the third entry.
  const run = new Uint8Array(0x10000);
  run[0x1304] = COVERAGE.ramRead | COVERAGE.ramWrite;
  assert.deepEqual(findIdioms(byteAt, RANGE, covered(run)).findings.regions, [{ start: 0x1300, end: 0x1303, type: "rts-addresses" }]);
  // An unpacker wrote the whole table before the dispatch.
  const unpacked = new Uint8Array(0x10000).fill(COVERAGE.ramWrite, 0x1000, 0x1400);
  assert.deepEqual(findIdioms(byteAt, RANGE, covered(unpacked)).findings.regions, [{ start: 0x1300, end: 0x1305, type: "rts-addresses" }]);
});

test("a second RTS dispatch through the same table adds its jump references, and a JMP run inside a table is left out once", () => {
  const dispatch = [0xbd, 0x00, 0x11, 0x48, 0xbd, 0x00, 0x12, 0x48, 0x60];
  const both = findIdioms(image({ 0x1000: dispatch, 0x1010: dispatch, 0x1100: [0x14, 0x15, 0x00], 0x1200: [0xff, 0xff, 0x00] }).byteAt, RANGE);
  assert.equal(both.counts.rtsTables, 1);
  assert.deepEqual(both.leftOut, []);
  assert.deepEqual(both.findings.references.map((reference) => [reference.from, reference.to]), [[0x1008, 0x1500], [0x1008, 0x1600], [0x1018, 0x1500], [0x1018, 0x1600]]);
  // The low bytes are five JMP abs: the JMP run overlaps the table of the RTS dispatch.
  const jumps = findIdioms(image({ 0x1000: dispatch, 0x1100: [...Array<number>(15).fill(0x14), 0x00], 0x1200: Array.from({ length: 5 }, () => [0x4c, 0x00, 0x15]).flat() }).byteAt, RANGE);
  assert.deepEqual(jumps.leftOut, [{ start: 0x1200, end: 0x120e, kind: "jump-table", reason: "overlaps-idiom" }]);
});

test("three JMP abs in a row are a JMP table; a BIT skip is dual-use bytes with the reference to its inner entry", () => {
  const jumps = findIdioms(image({ 0x1400: [0x4c, 0x00, 0x15, 0x4c, 0x00, 0x16, 0x4c, 0x00, 0x17] }).byteAt, RANGE);
  assert.deepEqual(jumps.findings.regions, [{ start: 0x1400, end: 0x1408, type: "jumps" }]);
  assert.deepEqual(jumps.entryPoints.filter((entry) => entry >= 0x1400), [0x1400, 0x1403, 0x1406, 0x1500, 0x1600, 0x1700]);
  // $1800: BIT $01a9 skips LDA #$01 ; $1810: JMP $1801 enters it.
  const skip = findIdioms(image({ 0x1800: [0x2c, 0xa9, 0x01], 0x1810: [0x4c, 0x01, 0x18] }).byteAt, RANGE);
  assert.deepEqual(skip.findings.regions, [{ start: 0x1801, end: 0x1802, type: "dual-use" }]);
  assert.deepEqual(skip.findings.references, [{ from: 0x1810, to: 0x1801, kind: "jump" }]);
});

/** The coverage of the knowledge from runs: the joined map, and wx where one run wrote and executed. */
function covered(...runs: Uint8Array[]): { map: Uint8Array; selfModified: Uint8Array } {
  const both = COVERAGE.ramWrite | COVERAGE.ramExecute;
  const map = new Uint8Array(0x10000);
  const selfModified = new Uint8Array(0x10000);
  for (const run of runs) {
    for (let address = 0; address < 0x10000; address++) {
      map[address]! |= run[address]!;
      if ((run[address]! & both) === both) selfModified[address] = 1;
    }
  }
  return { map, selfModified };
}

test("a $2c in an instruction that a run executed is its operand, not a BIT skip", () => {
  // $1800: LDA #$2c / LDA #$01: the coverage enters $1802 after the LDA, not through the $2c.
  const { byteAt } = image({ 0x1800: [0xa9, 0x2c, 0xa9, 0x01] });
  const operand = new Uint8Array(0x10000);
  operand[0x1800] = operand[0x1802] = COVERAGE.ramExecute;
  assert.equal(findIdioms(byteAt, RANGE, covered(operand)).counts.bitSkips, 0);
  // A run that executed the BIT at $1801 and entered $1802 shows a BIT skip.
  const skip = new Uint8Array(0x10000);
  skip[0x1801] = skip[0x1802] = COVERAGE.ramExecute;
  assert.deepEqual(findIdioms(byteAt, RANGE, covered(skip)).findings.regions, [{ start: 0x1802, end: 0x1803, type: "dual-use" }]);
});

test("a BIT skip hides whole instructions: a $2c before a 3-byte instruction is no BIT skip, a $2c before two 1-byte instructions is one", () => {
  // $1800: LDA #$00 / BEQ $1806 / LDA #$2c / STA $8c2a: the runs enter $1806 through the branch and never execute $1804.
  const { byteAt } = image({ 0x1800: [0xa9, 0x00, 0xf0, 0x02, 0xa9, 0x2c, 0x8d, 0x2a, 0x8c] });
  const run = new Uint8Array(0x10000);
  run[0x1800] = run[0x1802] = run[0x1806] = COVERAGE.ramExecute;
  assert.equal(findIdioms(byteAt, RANGE, covered(run)).counts.bitSkips, 0);
  // $1800: BIT $e8e8 skips INX / INX ; $1810: JSR $1801 enters it.
  const inx = findIdioms(image({ 0x1800: [0x2c, 0xe8, 0xe8], 0x1810: [0x20, 0x01, 0x18] }).byteAt, RANGE);
  assert.deepEqual([inx.findings.regions, inx.findings.references], [[{ start: 0x1801, end: 0x1802, type: "dual-use" }], [{ from: 0x1810, to: 0x1801, kind: "call" }]]);
});

test("JMPs that a run wrote and never executed are no JMP table, unless a run wrote and then executed a JMP of the table", () => {
  const { byteAt } = image({ 0x1400: [0x4c, 0x00, 0x15, 0x4c, 0x00, 0x16, 0x4c, 0x00, 0x17, 0x4c, 0x00, 0x18] });
  // A run wrote a charset over the JMPs and read it.
  const data = new Uint8Array(0x10000).fill(COVERAGE.ramRead | COVERAGE.ramWrite, 0x1400, 0x140c);
  assert.equal(findIdioms(byteAt, RANGE, covered(data)).counts.jumpTables, 0);
  // An unpacker wrote the JMPs, and the runs executed only the first and the third.
  const code = new Uint8Array(0x10000).fill(COVERAGE.ramWrite, 0x1400, 0x140c);
  code[0x1400] = code[0x1406] = COVERAGE.ramWrite | COVERAGE.ramExecute;
  assert.deepEqual(findIdioms(byteAt, RANGE, covered(code)).findings.regions, [{ start: 0x1400, end: 0x140b, type: "jumps" }]);
  // A run wrote data over the last JMP of a table that no run wrote.
  const tail = new Uint8Array(0x10000).fill(COVERAGE.ramWrite, 0x1409, 0x140c);
  tail[0x1400] = COVERAGE.ramExecute;
  assert.deepEqual(findIdioms(byteAt, RANGE, covered(tail)).findings.regions, [{ start: 0x1400, end: 0x1408, type: "jumps" }]);
});

test("the regions and the removals of the user and the LLM win over the idioms", () => {
  const nothingRemoved = { removedRegions: [], removedReference: () => false };
  // A code region of the LLM over a BIT skip: no dual-use region, no reference, and no entry point at the operand.
  const bit = image({ 0x1800: [0x2c, 0xa9, 0x01], 0x1810: [0x4c, 0x01, 0x18] }).byteAt;
  const overBit = findIdioms(bit, RANGE, undefined, { ...nothingRemoved, regions: [{ start: 0x1800, end: 0x1802, type: "code" }] });
  assert.deepEqual([overBit.counts.bitSkips, overBit.findings.regions, overBit.findings.references, overBit.entryPoints.includes(0x1801)], [0, [], [], false]);
  // An RTS dispatch on a word table of three entries: $1300 targets $1500, $1302 $1600, $1304 $1700.
  const dispatch = image({ 0x1000: [0xbd, 0x01, 0x13, 0x48, 0xbd, 0x00, 0x13, 0x48, 0x60], 0x1300: [0xff, 0x14, 0xff, 0x15, 0xff, 0x16, 0x00, 0x00] }).byteAt;
  const targetsOf = (found: ReturnType<typeof findIdioms>) => found.findings.references.map((reference) => reference.to);
  assert.deepEqual(targetsOf(findIdioms(dispatch, RANGE)), [0x1500, 0x1600, 0x1700]);
  // A shorter table of the LLM ends the table: the entry after it gives no reference and no entry point.
  const shorter = findIdioms(dispatch, RANGE, undefined, { ...nothingRemoved, regions: [{ start: 0x1300, end: 0x1303, type: "rts-addresses" }] });
  assert.deepEqual([shorter.findings.regions, targetsOf(shorter), shorter.entryPoints.includes(0x1700)], [[{ start: 0x1300, end: 0x1303, type: "rts-addresses" }], [0x1500, 0x1600], false]);
  // A target in data of the LLM, or a reference that the LLM removed, gives no reference and no entry point.
  const decided = findIdioms(dispatch, RANGE, undefined, {
    regions: [{ start: 0x1600, end: 0x16ff, type: "bytes" }],
    removedRegions: [],
    removedReference: (reference) => reference.from === 0x1008 && reference.to === 0x1700 && reference.kind === "jump",
  });
  assert.deepEqual([targetsOf(decided), decided.entryPoints.filter((entry) => entry >= 0x1500)], [[0x1500], [0x1500]]);
  // A removed region over a JMP table: no table and no entry points.
  const jumps = image({ 0x1400: [0x4c, 0x00, 0x15, 0x4c, 0x00, 0x16, 0x4c, 0x00, 0x17] }).byteAt;
  const removed = findIdioms(jumps, RANGE, undefined, { regions: [], removedRegions: [{ start: 0x1400, end: 0x1408 }], removedReference: () => false });
  assert.deepEqual([removed.counts.jumpTables, removed.entryPoints], [0, []]);
});

test("DOP padding and self-modified opcodes are candidates from the coverage only", () => {
  const { byteAt } = image({ 0x1a00: [0x80, 0x00, 0xa9, 0x01, 0xa9, 0x02] });
  const run = new Uint8Array(0x10000);
  run[0x1a00] = COVERAGE.ramExecute;
  run[0x1a02] = COVERAGE.ramExecute | COVERAGE.ramWrite;
  const found = findIdioms(byteAt, RANGE, covered(run));
  assert.deepEqual(found.candidates, { dop: [0x1a00], selfModified: [0x1a02] });
  assert.deepEqual(findIdioms(byteAt, RANGE).candidates, { dop: [], selfModified: [] });
});

test("a self-modified opcode is written and executed in one run: a copier's writes in another run do not count", () => {
  const { byteAt } = image({ 0x1a00: [0xa9, 0x01, 0xa9, 0x02] });
  // The copier run writes $1a00-$1a03; the game run executes them and writes $1a02 again.
  const copier = new Uint8Array(0x10000).fill(COVERAGE.ramWrite, 0x1a00, 0x1a04);
  const game = new Uint8Array(0x10000);
  game[0x1a00] = COVERAGE.ramExecute;
  game[0x1a02] = COVERAGE.ramExecute | COVERAGE.ramWrite;
  assert.deepEqual(findIdioms(byteAt, RANGE, covered(copier, game)).candidates.selfModified, [0x1a02]);
  // More than 64 are all given: the result lists them with their count.
  const many = new Uint8Array(0x10000).fill(COVERAGE.ramExecute | COVERAGE.ramWrite, 0x1000, 0x1100);
  assert.equal(findIdioms(byteAt, RANGE, covered(many)).candidates.selfModified.length, 0x100);
});

test("an analysis writes the idioms as heuristic knowledge and DXA finds the code behind an RTS table", { skip: (() => { try { findTool(DXA); return false; } catch { return "dxa is not installed"; } })(), timeout: 120_000 }, () => {
  // 10 SYS2061 ; $080d: LDX #0 / LDA $0830,X / PHA / LDA $0828,X / PHA / RTS ; low $0828: $1f ; high $0830: $08 ; target $0820: INC $d020 / JMP $0820.
  const prg = new Uint8Array(2 + 0x0838 - 0x0801).fill(0);
  prg.set([0x01, 0x08, 0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x31, 0x00, 0x00, 0x00]);
  const at = (address: number, bytes: number[]) => prg.set(bytes, address - 0x0801 + 2);
  at(0x080d, [0xa2, 0x00, 0xbd, 0x30, 0x08, 0x48, 0xbd, 0x28, 0x08, 0x48, 0x60]);
  at(0x0820, [0xee, 0x20, 0xd0, 0x4c, 0x20, 0x08]);
  at(0x0828, [0x1f]);
  at(0x0830, [0x08]);
  importPrg(project, prg);
  const script = resolve(import.meta.dirname, "../../skills/c64-static-analysis/scripts/static-analysis.ts");
  const run = spawnSync(process.execPath, [...process.execArgv, script, "analyze", "--analyzer", "dxa"], { cwd: project, encoding: "utf8", env: { ...process.env, C64RT_HOST: "127.0.0.1:1" } });
  const json = readEnvelope(run.stdout, run.status).json as { idioms: { rtsTables: number; revision: number | null } };
  assert.equal(json.idioms.rtsTables, 1, run.stdout);
  const db = openForRead(project);
  assert.ok(listRegions(db).some((region) => region.origin === "heuristic" && region.start === 0x0828), "the low table is heuristic knowledge");
  assert.ok(listReferences(db).some((reference) => reference.origin === "heuristic" && reference.from === 0x0817 && reference.to === 0x0820));
  assert.equal(listRegions(db, { start: 0x0820, end: 0x0820 })[0]?.type, "code", "DXA, seeded with the target, sees code");
  db?.close();
});

test("an RTS table at the end of a segment ends there: the bytes after the program give no targets", { skip: (() => { try { findTool(DXA); return false; } catch { return "dxa is not installed"; } })(), timeout: 120_000 }, () => {
  // Two segments, so the analyzer gets the 64 KiB, with 0 outside the segments.
  // $080d: LDX #0 / LDA $0837,X / PHA / LDA $0836,X / PHA / $0817 RTS ; the word table at $0836 is the last 2 bytes of the segment: target $0820.
  const memory = new Uint8Array(0x10000);
  memory.set([0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x31, 0x00, 0x00, 0x00], 0x0801);
  memory.set([0xa2, 0x00, 0xbd, 0x37, 0x08, 0x48, 0xbd, 0x36, 0x08, 0x48, 0x60], 0x080d);
  memory.set([0xee, 0x20, 0xd0, 0x4c, 0x20, 0x08], 0x0820);
  memory.set([0x1f, 0x08], 0x0836);
  memory[0xc000] = 0x60;
  const own = mkdtempSync(join(tmpdir(), "c64-re-tools-idioms-end-"));
  try {
    importImage(own, memory, { space: "c64", segments: [{ start: 0x0801, end: 0x0837 }, { start: 0xc000, end: 0xc000 }] });
    const script = resolve(import.meta.dirname, "../../skills/c64-static-analysis/scripts/static-analysis.ts");
    const run = spawnSync(process.execPath, [...process.execArgv, script, "analyze", "--analyzer", "dxa", "--entry", "$080d"], { cwd: own, encoding: "utf8", env: { ...process.env, C64RT_HOST: "127.0.0.1:1" } });
    assert.equal(readEnvelope(run.stdout, run.status).envelope.ok, true, run.stdout);
    const db = openForRead(own);
    const heuristic = listReferences(db).filter((reference) => reference.origin === "heuristic");
    assert.deepEqual(heuristic.map((reference) => [reference.from, reference.to, reference.kind]), [[0x0817, 0x0820, "jump"]], "no target in the zero bytes after the segment");
    assert.deepEqual(listRegions(db).filter((region) => region.origin === "heuristic").map((region) => [region.start, region.end, region.type]), [[0x0836, 0x0837, "rts-addresses"]]);
    db?.close();
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
});

test("an RTS table that the LLM makes shorter loses the references of the idiom after its end at the next analysis", { timeout: 120_000 }, () => {
  // $1000: LDX #0 / LDA $1021,X / PHA / LDA $1020,X / PHA / RTS ; INC $d020 / RTS at $1010, $1014 and $1018 ; the word table at $1020 gives the three.
  const prg = new Uint8Array(2 + 0x26).fill(0xea);
  prg.set([0x00, 0x10]);
  const at = (address: number, bytes: number[]) => prg.set(bytes, address - 0x1000 + 2);
  at(0x1000, [0xa2, 0x00, 0xbd, 0x21, 0x10, 0x48, 0xbd, 0x20, 0x10, 0x48, 0x60]);
  for (const target of [0x1010, 0x1014, 0x1018]) at(target, [0xee, 0x20, 0xd0, 0x60]);
  at(0x1020, [0x0f, 0x10, 0x13, 0x10, 0x17, 0x10]);
  const own = mkdtempSync(join(tmpdir(), "c64-re-tools-idioms-shorter-"));
  try {
    importPrg(own, prg);
    const script = resolve(import.meta.dirname, "../../skills/c64-static-analysis/scripts/static-analysis.ts");
    const analyze = () => {
      const run = spawnSync(process.execPath, [...process.execArgv, script, "analyze", "--entry", "$1000"], { cwd: own, encoding: "utf8", env: { ...process.env, C64RT_HOST: "127.0.0.1:1" } });
      return readEnvelope(run.stdout, run.status).json;
    };
    const targets = () => {
      const db = openForRead(own);
      const found = listReferences(db).filter((reference) => reference.origin === "heuristic").map((reference) => reference.to);
      db?.close();
      return found;
    };
    analyze();
    assert.deepEqual(targets(), [0x1010, 0x1014, 0x1018]);
    withWrite((db) => classifyRegion(db, { origin: "llm" }, { start: 0x1020, end: 0x1023, type: "rts-addresses" }), own);
    const again = analyze() as { idioms: { changes: { references: { retired: number } } } };
    assert.equal(again.idioms.changes.references.retired, 1);
    assert.deepEqual(targets(), [0x1010, 0x1014]);
  } finally {
    rmSync(own, { recursive: true, force: true });
  }
});

test("pointer candidates: immediate pairs stored to a vector or a (zp),y pair, and sprite pointers in a sprite region, all in code", () => {
  const { byteAt } = image({
    // $1000: SEI / LDA #$c0 / STA $0314 / LDA #$10 / STA $0315: CINV gets $10c0.
    0x1000: [0x78, 0xa9, 0xc0, 0x8d, 0x14, 0x03, 0xa9, 0x10, 0x8d, 0x15, 0x03],
    // $1020: LDX #$00 / LDY #$04 / STX $fb / STY $fc, and later LDA ($fb),Y: $fb gets VICSCN, a platform name.
    0x1020: [0xa2, 0x00, 0xa0, 0x04, 0x86, 0xfb, 0x84, 0xfc],
    0x1030: [0xb1, 0xfb],
    // $1040: LDA #$00 / STA $fd / LDA #$90 / STA $fe: $fd is no (zp),y pair and $9000 is outside the image.
    0x1040: [0xa9, 0x00, 0x85, 0xfd, 0xa9, 0x90, 0x85, 0xfe],
    // $1050: LDA #$c5 / STA $07f9: sprite data at $3140; LDA #$02 / STA $07fa: $0080 is no sprite.
    0x1050: [0xa9, 0xc5, 0x8d, 0xf9, 0x07, 0xa9, 0x02, 0x8d, 0xfa, 0x07],
    // $1060: LDA #$00 / JSR / STA $0318: the run ends at the JSR.
    0x1060: [0xa9, 0x00, 0x20, 0x00, 0x10, 0x8d, 0x18, 0x03, 0xa9, 0x10, 0x8d, 0x19, 0x03],
    // $1070: LDA #$00 / STA $f7 / LDA #$10 / STA $f8 in code; LDA ($f7),Y only in the data at $1080: $f7 is no (zp),y pair.
    0x1070: [0xa9, 0x00, 0x85, 0xf7, 0xa9, 0x10, 0x85, 0xf8],
    0x1080: [0x00, 0xb1, 0xf7, 0x00],
    // $1090, data: LDA #$c0 / STA $0316 / LDA #$10 / STA $0317, bytes that are no code.
    0x1090: [0xa9, 0xc0, 0x8d, 0x16, 0x03, 0xa9, 0x10, 0x8d, 0x17, 0x03],
  });
  const code = [{ start: 0x1000, end: 0x107f }];
  const found = findPointers(byteAt, RANGE, code, { platform: (address: number) => address >= 0x0400 && address <= 0x07e7, sprites: [{ start: 0x3000, end: 0x3fff }] });
  assert.deepEqual(found, [
    { kind: "vector", to: 0x0314, target: 0x10c0, low: 0x1001, high: 0x1006 },
    { kind: "zero-page pointer", to: 0xfb, target: 0x0400, low: 0x1020, high: 0x1022 },
    { kind: "sprite pointer", to: 0x07f9, target: 0x3140, at: 0x1050, value: 0xc5 },
  ]);
});

test("the CBM80 header of a cartridge bank gives its two start vectors as entry points", () => {
  // $8000: cold start $8009, warm start $8020, then "CBM80"; code at both targets.
  const { byteAt } = image({ 0x8000: [0x09, 0x80, 0x20, 0x80, 0xc3, 0xc2, 0xcd, 0x38, 0x30, 0x78], 0x8020: [0x40] });
  const bank = { start: 0x8000, end: 0x9fff };
  const found = findIdioms(byteAt, bank);
  assert.equal(found.counts.cartridgeHeaders, 1);
  assert.ok(found.entryPoints.includes(0x8009) && found.entryPoints.includes(0x8020), JSON.stringify(found.entryPoints));
  assert.deepEqual(found.findings.regions.slice(0, 2), [
    { start: 0x8000, end: 0x8003, type: "addresses" },
    { start: 0x8004, end: 0x8008, type: "petscii" },
  ]);
  const plain = image({ 0x8000: [0x09, 0x80, 0x20, 0x80, 0x41, 0x42, 0x43, 0x44, 0x45] });
  assert.equal(findIdioms(plain.byteAt, bank).counts.cartridgeHeaders, 0, "no header without CBM80");
});

test("a $D011 value written back with raster bit 8 is a pitfall; AND #$7F, a new load or a branch between is not", () => {
  const image = new Uint8Array(0x10000);
  // The Bruce Lee freeze: $09bc LDA $d011 / AND #$ef / STA $d011.
  image.set([0xad, 0x11, 0xd0, 0x29, 0xef, 0x8d, 0x11, 0xd0], 0x09bc);
  // Safe: LDA $d011 / AND #$7f / STA $d011.
  image.set([0xad, 0x11, 0xd0, 0x29, 0x7f, 0x8d, 0x11, 0xd0], 0x0a00);
  // Safe: LDA $d011 / LDA #$1b / STA $d011.
  image.set([0xad, 0x11, 0xd0, 0xa9, 0x1b, 0x8d, 0x11, 0xd0], 0x0b00);
  // Pitfall: INC $d011.
  image.set([0xee, 0x11, 0xd0], 0x0c00);
  // Pitfall with X: LDX $d011 / STX $d011.
  image.set([0xae, 0x11, 0xd0, 0x8e, 0x11, 0xd0], 0x0d00);
  const byteAt = (address: number) => image[address];
  const regions = [
    { start: 0x09bc, end: 0x09c3 },
    { start: 0x0a00, end: 0x0a07 },
    { start: 0x0b00, end: 0x0b07 },
    { start: 0x0c00, end: 0x0c02 },
    { start: 0x0d00, end: 0x0d05 },
  ];
  assert.deepEqual(findPitfalls(byteAt, regions), [
    { kind: "raster-bit-8", at: 0x09bc, store: 0x09c1 },
    { kind: "raster-bit-8", at: 0x0c00, store: 0x0c00 },
    { kind: "raster-bit-8", at: 0x0d00, store: 0x0d03 },
  ]);
});
