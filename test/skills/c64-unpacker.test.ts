// The c64-unpacker packing evidence. No emulator needed.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { inspect, writtenThenExecuted } from "../../skills/c64-unpacker/scripts/lib/evidence.ts";
import { capturedProgram, fromHere, readAsRam, removeStaleFiles, vicRam } from "../../skills/c64-unpacker/scripts/lib/machine.ts";
import { callReturn, captureSegments, droppedRanges, executedIn, notExecutedUnderIo, stageCandidates, stagePoints, usedAfterEntry, withoutRanges } from "../../skills/c64-unpacker/scripts/lib/stages.ts";
import { COVERAGE } from "@henols/c64-core/c64.ts";
import { WireFailure } from "@henols/c64-core/protocol/messages.ts";
import { xorPackedPrg } from "../fixtures/prg/xor-packed.ts";
import { readEnvelope, seededBytes } from "../kit.ts";

const project = mkdtempSync(join(tmpdir(), "c64-re-tools-unpacker-"));
after(() => rmSync(project, { recursive: true, force: true }));

const stub = [0x01, 0x08, 0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x31, 0x00, 0x00, 0x00];

test("random-looking bytes after a BASIC start look packed", () => {
  const result = inspect(Uint8Array.from([...stub, ...seededBytes(0x6502, 4096)]));
  assert.equal(result.packing, "likely");
  assert.deepEqual(result.basicStart, { line: 10, sys: "$080d" });
  assert.equal((result.entropy as { blocks: number }).blocks, 16);
});

test("a SYS π*656 start line is a BASIC start, and its value is the start address", () => {
  // The line, then LDY #$00 / SEI where the next link would be.
  const start = [0x01, 0x08, 0x0c, 0x08, 0xc9, 0x07, 0x9e, 0xff, 0xac, 0x36, 0x35, 0x36, 0x00, 0xa0, 0x00, 0x78];
  const result = inspect(Uint8Array.from([...start, ...seededBytes(0x1984, 4096)]));
  assert.deepEqual(result.basicStart, { line: 1993, sys: "$080c" });
  assert.deepEqual(result.basicText, ["1993 SYSπ*656"]);
  assert.equal(result.packing, "likely");
});

test("a SYS that needs run-time values gives its argument and no address", () => {
  // 10 SYS PEEK(43)+12
  const line = [0x9e, 0xc2, 0x28, 0x34, 0x33, 0x29, 0xaa, 0x31, 0x32];
  const next = 0x0801 + 4 + line.length + 1;
  const result = inspect(Uint8Array.from([0x01, 0x08, next & 0xff, next >> 8, 0x0a, 0x00, ...line, 0x00, 0x00, 0x00, ...seededBytes(7, 600)]));
  assert.deepEqual(result.basicStart, { line: 10, sys: null, expression: "PEEK(43)+12" });
  assert.equal(result.start, null);
});

test("code-like bytes do not look packed", () => {
  // A plain routine pattern repeated: LDA abs,X / STA abs,Y / INX / BNE.
  const code = Array.from({ length: 4096 }, (_, index) => [0xbd, 0x00, 0x20, 0x99, 0x00, 0x30, 0xe8, 0xd0, 0xf7][index % 9]!);
  const result = inspect(Uint8Array.from([0x00, 0xc0, ...code]));
  assert.equal(result.packing, "unlikely");
  assert.equal(result.basicStart, null);
  assert.deepEqual(result.loadRange, { start: "$c000", end: "$cfff" });
});

test("a short program is unclear, and the script reports it", () => {
  writeFileSync(join(project, "packed.prg"), xorPackedPrg);
  const script = resolve(import.meta.dirname, "../../skills/c64-unpacker/scripts/unpacker.ts");
  const run = spawnSync(process.execPath, [...process.execArgv, script, "inspect", "packed.prg"], { cwd: project, encoding: "utf8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const { envelope, json: result } = readEnvelope(run.stdout, run.status);
  assert.equal(result.packing, "unclear");
  assert.deepEqual(result.basicStart, { line: 10, sys: "$080d" });
  assert.equal(envelope.hint, "Run trace to get the evidence of a run.");
  assert.match(envelope.nextAction!, /^node \/\S+unpacker\.ts trace packed\.prg --project \//);
});

test("the commands take a PRG and check the call before an emulator starts", () => {
  writeFileSync(join(project, "packed.prg"), xorPackedPrg);
  writeFileSync(join(project, "game.d64"), Buffer.alloc(174848, 1));
  const script = resolve(import.meta.dirname, "../../skills/c64-unpacker/scripts/unpacker.ts");
  // No host listens at port 1: a call that got to the emulator would fail with machine-unavailable.
  const refused = (...args: string[]) => {
    const run = spawnSync(process.execPath, [...process.execArgv, script, ...args], { cwd: project, encoding: "utf8", env: { ...process.env, C64RT_HOST: "127.0.0.1:1" } });
    assert.equal(run.status, 2, `${args.join(" ")}: ${run.stdout}`);
    const { error } = readEnvelope(run.stdout, run.status).json as { error: { code: string; message: string } };
    assert.equal(error.code, "invalid-input", `${args.join(" ")}: ${error.message}`);
    // A wrong command line also gives the help command: the asserts read the message without it.
    return error.message.split("\n")[0]!.replace(/ To get the usage, run unpacker\.ts \w+ --help\.$/, "");
  };
  assert.equal(refused("trace", "game.d64"), "game.d64 is a disk image (.d64), not a PRG. Use loads, which runs a disk, tape or cartridge image, or extract the PRG from the image and give the path of that PRG.");
  assert.throws(() => inspect(new Uint8Array(0x10003)), /runs past \$ffff/);
  // A segment must hold the entry: refused before the emulator runs.
  assert.equal(refused("capture", "packed.prg", "--until", "$080d", "--out", "x", "--exclude", "$0800-$0900"), "--exclude $0800-$0900 holds the entry --until $080d. A segment must hold the entry: give an --exclude range without it.");
  assert.equal(refused("capture", "packed.prg", "--until", "$080d", "--out", "x", "--range", "$c000-$cfff"), "--range $c000-$cfff does not hold the entry --until $080d. Give a --range that holds the entry.");
  writeFileSync(join(project, "raster.json"), JSON.stringify([{ frames: 10 }, { runUntil: { target: { kind: "raster", line: 100 }, timeoutFrames: 10 } }]));
  assert.equal(refused("stages", "packed.prg", "--steps", "raster.json"), "--steps raster.json: step 2: stages takes a runUntil step only with an address target without a condition. Use frames steps, or use capture.");
});

test("written code is RAM that the CPU executed: ROM code over written RAM is not, RAM code under a ROM or in the I/O area is", () => {
  const map = new Uint8Array(0x10000);
  const ran = COVERAGE.ramWrite | COVERAGE.ramExecute;
  // BASIC ROM code that runs over RAM that the load wrote.
  map.fill(COVERAGE.ramWrite | COVERAGE.romExecute, 0xa486, 0xa49a);
  // Unpacked code: opcode bytes with at most two operand bytes between them are one piece.
  map[0x0810] = ran;
  map.fill(ran, 0x0813, 0x0901);
  map.fill(ran, 0xe000, 0xe010); // with the KERNAL banked out
  map.fill(COVERAGE.ioWrite | COVERAGE.ioExecute, 0xd000, 0xd010); // the map gives RAM under the I/O area as I/O
  assert.deepEqual(writtenThenExecuted(map, 0x0820), {
    written: [
      { start: 0x0810, end: 0x0900 },
      { start: 0xd000, end: 0xd00f },
      { start: 0xe000, end: 0xe00f },
    ],
    bytes: 0xf1 + 0x10 + 0x10,
    running: { start: 0x0810, end: 0x0900 },
  });
});

test("inspect reports the start code that decodes and moves bytes, and the BASIC text, as evidence", () => {
  const result = inspect(xorPackedPrg);
  assert.deepEqual(result.basicText, ["10 SYS2061"]);
  assert.deepEqual(result.start, { at: "$080d", jumpsOutside: "$c000", writesOutside: "$c000" });
  assert.deepEqual(result.decodeLoops, ["$0812"], "LDA payload,X / EOR #key / STA $c000,X / ... / BNE");
});

test("plain-looking bytes behind start code that moves them are unclear, not unlikely, and a banner shows as text", () => {
  // 10 SYS<start> CRUNCHED BY SOMEONE: the banner is text after the SYS address, as crunchers write it.
  const banner = [...Buffer.from(" CRUNCHED BY SOMEONE", "latin1")];
  // The line with a 4-digit address is 4 + 1 + 4 + banner + 1 bytes long, the end marker 2: the code starts after them.
  const start = 0x0801 + 4 + 1 + 4 + banner.length + 1 + 2;
  const line = [0x9e, ...Buffer.from(String(start), "latin1"), ...banner];
  const next = 0x0801 + 4 + line.length + 1;
  const basic = [0x01, 0x08, next & 0xff, next >> 8, 0x0a, 0x00, ...line, 0x00, 0x00, 0x00];
  assert.equal(0x0801 + basic.length - 2, start, "the code starts at the SYS address");
  // At the SYS address: LDA $0900,X / STA $c000,X / INX / BNE / JMP $c000, then 4 KiB that looks like code.
  const code = [0xbd, 0x00, 0x09, 0x9d, 0x00, 0xc0, 0xe8, 0xd0, 0xf7, 0x4c, 0x00, 0xc0];
  const plain = Array.from({ length: 4096 }, (_, index) => [0xbd, 0x00, 0x20, 0x99, 0x00, 0x30, 0xe8, 0xd0, 0xf7][index % 9]!);
  const result = inspect(Uint8Array.from([...basic, ...code, ...plain]));
  assert.deepEqual(result.basicText, [`10 SYS${start} CRUNCHED BY SOMEONE`]);
  assert.deepEqual(result.start, { at: `$${start.toString(16).padStart(4, "0")}`, jumpsOutside: "$c000", writesOutside: "$c000" });
  assert.deepEqual(result.decodeLoops, [], "a copy without EOR is no decode loop");
  assert.equal(result.packing, "unclear", "the entropy alone says unlikely");
  assert.match(result.evidence, /decodes or moves bytes outside the program/);
});

test("a written block is a stage candidate only through code that is not own code the stage has not written", () => {
  const stage = new Uint8Array(0x10000);
  const chunk = new Uint8Array(0x10000);
  // The chunk wrote $0800-$08ff over start code at $080c that it executed before.
  chunk.fill(COVERAGE.ramWrite, 0x0800, 0x0900);
  chunk[0x080c]! |= COVERAGE.ramExecute;
  assert.deepEqual(stageCandidates(stage, chunk, new Set(), 64), [{ start: 0x0800, end: 0x08ff }], "the order is not known yet");
  // Own code that is not written does not make a candidate, and a small block is no stage.
  const unwritten = new Uint8Array(0x10000);
  unwritten.fill(COVERAGE.ramWrite, 0x0800, 0x0900);
  unwritten[0x080c] = COVERAGE.ramExecute;
  assert.deepEqual(stageCandidates(stage, unwritten, new Set([0x080c]), 64), []);
  assert.deepEqual(stageCandidates(stage, chunk, new Set(), 512), []);
});

test("a call into written code returns to the instruction after a JSR that the stage executed", () => {
  const stack = new Uint8Array(0x100);
  // JSR $7ec3 at $7a10 pushed $7a12; SP is $f7 after the push.
  stack[0xf8] = 0x12;
  stack[0xf9] = 0x7a;
  const code = new Map([[0x7a10, 0x20]]);
  const byteAt = (address: number) => code.get(address) ?? 0xea;
  assert.equal(callReturn(stack, 0xf7, byteAt, (address) => address === 0x7a10), 0x7a13);
  assert.equal(callReturn(stack, 0xf7, byteAt, () => false), undefined, "a JSR that the stage did not execute");
  assert.equal(callReturn(stack, 0xf5, byteAt, () => true), undefined, "no JSR before the address on top of the stack");
  // The stack pointer wraps in page 1.
  const wrapped = new Uint8Array(0x100);
  wrapped[0xff] = 0x12;
  wrapped[0x00] = 0x7a;
  assert.equal(callReturn(wrapped, 0xfe, byteAt, () => true), 0x7a13);
});

test("the code that a called block ran, with operand bytes, is the stage's own code and makes no candidate", () => {
  const map = new Uint8Array(0x10000);
  for (const address of [0x9e00, 0x9e02, 0x9e05, 0x9e40]) map[address] = COVERAGE.ramExecute;
  assert.deepEqual(executedIn(map, { start: 0x9e00, end: 0x9e41 }), [
    { start: 0x9e00, end: 0x9e07 },
    { start: 0x9e40, end: 0x9e41 },
  ]);
  const stage = new Uint8Array(0x10000);
  stage.fill(COVERAGE.ramWrite, 0x9e00, 0xa000);
  const chunk = new Uint8Array(0x10000);
  chunk[0x9e00] = COVERAGE.ramExecute;
  assert.deepEqual(stageCandidates(stage, chunk, new Set(), 64, [{ start: 0x9e00, end: 0x9e07 }]), []);
  assert.deepEqual(stagePoints([{ start: 0x9e00, end: 0x9e09 }], new Set(), () => true, [{ start: 0x9e00, end: 0x9e07 }]), { exec: [{ start: 0x9e08, end: 0x9e09 }], watch: [] });
});

test("the points of a run: exec breakpoints over the blocks, write watches over own code that is not written", () => {
  const own = new Set([0x0802, 0x0803, 0x0810]);
  const written = (address: number) => address === 0x0810;
  assert.deepEqual(stagePoints([{ start: 0x0800, end: 0x0811 }], own, written), {
    exec: [
      { start: 0x0800, end: 0x0801 },
      { start: 0x0804, end: 0x0811 },
    ],
    watch: [{ start: 0x0802, end: 0x0803 }],
  });
});

const range = (start: number, end: number) => ({ start, end });

test("capture segments do not overlap, and a block that later stages wrote over is no leftover", () => {
  // The stages of a tape release in the rc.5 test run, captured at $8ab2.
  const segments = captureSegments(
    [
      { entry: 0x081b, wrote: [range(0x0008, 0x00ff), range(0x5203, 0xcfff), range(0xe000, 0xffff)] },
      { entry: 0x00a8, wrote: [range(0x0200, 0x0700)] },
      { entry: 0x0690, wrote: [range(0x00c5, 0xcfff), range(0xe000, 0xffff)] },
      { entry: 0x01ca, wrote: [range(0x0000, 0x00c6), range(0x0400, 0x07e7), range(0x3000, 0x34ff), range(0x58fe, 0x5956), range(0x8c2e, 0x8c70), range(0xd000, 0xd0ff)] },
    ],
    0x8ab2,
  );
  // The blocks that are all in pages 0-3 are in the entry state: the program starts at the block of stage 2 that goes past $03ff.
  // The RAM under the I/O area is a segment of its own.
  assert.deepEqual(segments, [
    { start: 0x00c5, end: 0xcfff, writtenBy: 3 },
    { start: 0xd000, end: 0xd0ff, writtenBy: 3 },
    { start: 0xe000, end: 0xffff, writtenBy: 2 },
  ]);
});

test("a small written block is a segment; a block all in pages 0-3 is not, unless it holds the capture entry", () => {
  // The Bruce Lee field run with --min-stage 1000: one stage wrote the key page, the vectors and the KERNAL variables.
  const stages = [
    { entry: 0x0871, wrote: [range(0x00a2, 0x00a2), range(0x01e2, 0x01fa), range(0x0277, 0x0277), range(0x033c, 0xa9ff), range(0xc800, 0xc80f), range(0xcf00, 0xcfff), range(0xfe00, 0xffff)] },
    { entry: 0x0400, wrote: [] },
  ];
  assert.deepEqual(captureSegments(stages, 0x0400), [
    { start: 0x033c, end: 0xa9ff, writtenBy: 0 },
    { start: 0xc800, end: 0xc80f, writtenBy: 0 },
    { start: 0xcf00, end: 0xcfff, writtenBy: 0 },
    { start: 0xfe00, end: 0xffff, writtenBy: 0 },
  ]);
  assert.deepEqual(captureSegments([{ entry: 0x080d, wrote: [range(0x0340, 0x037f)] }, { entry: 0x0340, wrote: [] }], 0x0340), [{ start: 0x0340, end: 0x037f, writtenBy: 0 }]);
  // The default run: the loader at $c000 is a leftover, and so are the variables that it wrote inside itself. The program's own writes there stay.
  const loader = [
    { entry: 0x0871, wrote: [range(0x033c, 0xa9ff), range(0xc000, 0xc1ff), range(0xcf00, 0xcfff)] },
    { entry: 0xc000, wrote: [range(0x0400, 0x0400), range(0xc020, 0xc020), range(0xc025, 0xc025)] },
    { entry: 0x0400, wrote: [range(0xc100, 0xc101)] },
  ];
  assert.deepEqual(captureSegments(loader, 0x0400), [
    { start: 0x033c, end: 0xa9ff, writtenBy: 1 },
    { start: 0xc100, end: 0xc101, writtenBy: 2 },
    { start: 0xcf00, end: 0xcfff, writtenBy: 0 },
  ]);
});

test("after the entry, the program uses the RAM that it executes, and the RAM that it reads and does not write; in the I/O area only code", () => {
  const map = new Uint8Array(0x10000);
  map[0xe000] = COVERAGE.ramExecute;
  map[0xcf8f] = COVERAGE.ramRead;
  map[0xaa00] = COVERAGE.ramRead | COVERAGE.ramWrite; // a work area: the read can be of a value that the program wrote
  map[0xa486] = COVERAGE.romExecute | COVERAGE.romRead;
  map[0xd800] = COVERAGE.ioRead; // a chip register or RAM: the map does not tell
  map[0xd100] = COVERAGE.ioExecute;
  const used = usedAfterEntry(map);
  assert.deepEqual(
    [0xe000, 0xcf8f, 0xaa00, 0xa486, 0xd800, 0xd100, 0x1000].map((address) => used(address)),
    [true, true, false, false, false, true, false],
  );
});

test("the RAM under the I/O area is a block and a segment of its own, so a leftover around it drops only its own part, and the capture gives what it dropped", () => {
  // The TBC crack of Bruce Lee in the field run of 2.8.0-rc.2: the decruncher at $0100 changes $0800-$ffff, also the RAM
  // under the I/O area. $0800 copies the game code to $cf00-$cfff and $d800-$ffff and a relocator to $c000, and the
  // relocator moves the game to $033c-$a9ff. As one block, $0800-$ffff held the relocator at $c000, and the leftover rule
  // dropped the music, the sound and the demo input at $e000-$ffff with it.
  const stages = [
    { entry: 0x0827, wrote: [range(0x000d, 0x000d), range(0x0014, 0x0015), range(0x0022, 0x0022), range(0x004d, 0x004d), range(0x0056, 0x0056), range(0x005d, 0x0070), range(0x007a, 0x007a), range(0x0100, 0x01ff)] },
    { entry: 0x0100, wrote: [range(0x0001, 0x0001), range(0x0091, 0x0091), range(0x00a2, 0x00a2), range(0x00ac, 0x00af), range(0x00c0, 0x00c0), range(0x00c5, 0x00c5), range(0x00cb, 0x00cb), range(0x01f8, 0x01ff), range(0x028d, 0x028e), range(0x0800, 0xffff)] },
    {
      entry: 0x0800,
      wrote: [range(0x0001, 0x0001), range(0x0091, 0x0091), range(0x00a1, 0x00a2), range(0x00c0, 0x00c0), range(0x00c5, 0x00c6), range(0x00cb, 0x00cb), range(0x00fb, 0x00fe), range(0x01f8, 0x01ff), range(0x028d, 0x028e), range(0xc000, 0xc1ff), range(0xcf00, 0xcfff), range(0xd800, 0xffff)],
    },
    { entry: 0xc000, wrote: [range(0x0000, 0x0002), range(0x0080, 0x0080), range(0x00ba, 0x00bb), range(0x01fe, 0x01ff), range(0x0301, 0x0303), range(0x0313, 0x0313), range(0x0318, 0x0319), range(0x033c, 0xa9ff), range(0xc020, 0xc020), range(0xc025, 0xc025)] },
    { entry: 0x0400, wrote: [] },
  ];
  // The RAM at $d000-$dfff holds no entry of a later stage: it is a segment, and it does not join $e000-$ffff.
  const segments = captureSegments(stages, 0x0400);
  assert.deepEqual(segments, [
    { start: 0x033c, end: 0xa9ff, writtenBy: 3 },
    { start: 0xd000, end: 0xdfff, writtenBy: 2 },
    { start: 0xe000, end: 0xffff, writtenBy: 2 },
  ]);
  // The rest of the decruncher's block holds the relocator, and the relocator writes its variables in itself. Each byte is
  // given once, with the last stage that wrote it, and the stack page that stage 0 wrote is in the entry state.
  assert.deepEqual(droppedRanges(stages, 0x0400, segments), [
    { start: 0xaa00, end: 0xbfff, writtenBy: 1, stageEntry: 0xc000 },
    { start: 0xc000, end: 0xc01f, writtenBy: 2, stageEntry: 0xc000 },
    { start: 0xc020, end: 0xc020, writtenBy: 3, stageEntry: 0xc000 },
    { start: 0xc021, end: 0xc024, writtenBy: 2, stageEntry: 0xc000 },
    { start: 0xc025, end: 0xc025, writtenBy: 3, stageEntry: 0xc000 },
    { start: 0xc026, end: 0xc1ff, writtenBy: 2, stageEntry: 0xc000 },
    { start: 0xc200, end: 0xceff, writtenBy: 1, stageEntry: 0xc000 },
    { start: 0xcf00, end: 0xcfff, writtenBy: 2, stageEntry: 0xc000 },
  ]);
  assert.deepEqual(
    droppedRanges(stages, 0x0400, [...segments, range(0xc000, 0xc1ff)]),
    [
      { start: 0xaa00, end: 0xbfff, writtenBy: 1, stageEntry: 0xc000 },
      { start: 0xc200, end: 0xceff, writtenBy: 1, stageEntry: 0xc000 },
      { start: 0xcf00, end: 0xcfff, writtenBy: 2, stageEntry: 0xc000 },
    ],
    "an excluded range is no drop",
  );
});

test("a part of a leftover that the program uses after its entry is a segment; a loader variable and the parts that it does not use are not", () => {
  // The stages of the TBC crack of Bruce Lee, without the small blocks.
  const stages = [
    { entry: 0x0827, wrote: [range(0x0100, 0x01ff)] },
    { entry: 0x0100, wrote: [range(0x0800, 0xffff)] },
    { entry: 0x0800, wrote: [range(0xc000, 0xc1ff), range(0xcf00, 0xcfff), range(0xd800, 0xffff)] },
    { entry: 0xc000, wrote: [range(0x033c, 0xa9ff), range(0xc020, 0xc020), range(0xc025, 0xc025)] },
    { entry: 0x0400, wrote: [] },
  ];
  // After the entry, the game reads $cf8f, and reads and writes its work area at $aa00-$cb3f: the game code at $cf00-$cfff is a segment.
  const map = new Uint8Array(0x10000);
  map[0xcf8f] = COVERAGE.ramRead;
  map.fill(COVERAGE.ramRead | COVERAGE.ramWrite, 0xaa00, 0xcb40);
  const used = usedAfterEntry(map);
  const segments = captureSegments(stages, 0x0400, { used });
  assert.deepEqual(segments, [
    { start: 0x033c, end: 0xa9ff, writtenBy: 3 },
    { start: 0xcf00, end: 0xcfff, writtenBy: 2 },
    { start: 0xd000, end: 0xdfff, writtenBy: 2 },
    { start: 0xe000, end: 0xffff, writtenBy: 2 },
  ]);
  // No code ran in the RAM under the I/O area, and the map cannot show a read there: the capture names that segment,
  // without the screen at $dc00 that the VIC-II shows.
  assert.deepEqual(notExecutedUnderIo(segments, used, [range(0xdc00, 0xdfe7), range(0xe000, 0xff3f)]), [
    { start: 0xd000, end: 0xdbff, writtenBy: 2 },
    { start: 0xdfe8, end: 0xdfff, writtenBy: 2 },
  ]);
  assert.deepEqual(notExecutedUnderIo(segments, used, [range(0xd000, 0xdfff)]), [], "a segment that the VIC-II shows all of");
  // Code at $c300 that the decruncher wrote and the program runs: the bytes of the decruncher there are a segment, the relocator at $c000 is not.
  map[0xc300] = COVERAGE.ramExecute;
  map[0xd100] = COVERAGE.ioExecute;
  assert.deepEqual(captureSegments(stages, 0x0400, { used: usedAfterEntry(map) }), [
    { start: 0x033c, end: 0xa9ff, writtenBy: 3 },
    { start: 0xc200, end: 0xcfff, writtenBy: 2 },
    { start: 0xd000, end: 0xdfff, writtenBy: 2 },
    { start: 0xe000, end: 0xffff, writtenBy: 2 },
  ]);
  assert.deepEqual(notExecutedUnderIo(segments, usedAfterEntry(map), []), [], "code that ran under the I/O area shows that the program uses it");
});

test("the RAM that the VIC-II shows is its screen, its bitmap or its charset in RAM, and the pointer and the data of each sprite that is on", () => {
  /** The VIC-II registers and CIA 2 with the values of each register in `set`. */
  const io = (set: Record<number, number>, dd00: number) => {
    const vic = new Uint8Array(0x2f);
    for (const [register, value] of Object.entries(set)) vic[Number(register)] = value;
    return { vic, cia2: Uint8Array.from([dd00, 0xff, 0x3f, 0x00]) };
  };
  const memory = new Uint8Array(0x10000);
  // The TBC loading stage of Bruce Lee: VIC bank 3, a hires bitmap at $e000 and its screen at $dc00, no sprite.
  const loading = io({ 0x11: 0x3b, 0x18: 0x79 }, 0xc0);
  assert.deepEqual(vicRam(loading, memory), [range(0xdc00, 0xdfe7), range(0xe000, 0xff3f)]);
  // Sprites 0 and 7 on: each pointer at the end of the screen gives 64 data bytes in the bank.
  memory[0xdff8] = 0x10;
  memory[0xdfff] = 0x80;
  loading.vic[0x15] = 0x81;
  assert.deepEqual(vicRam(loading, memory).slice(2), [range(0xdff8, 0xdff8), range(0xc400, 0xc43f), range(0xdfff, 0xdfff), range(0xe000, 0xe03f)]);
  // A text screen: the charset in RAM is shown, the character ROM at $1000-$1fff of VIC bank 0 is not RAM.
  assert.deepEqual(vicRam(io({ 0x11: 0x1b, 0x18: 0x1c }, 0x97), memory), [range(0x0400, 0x07e7), range(0x3000, 0x37ff)]);
  assert.deepEqual(vicRam(io({ 0x11: 0x1b, 0x18: 0x14 }, 0x97), memory), [range(0x0400, 0x07e7)]);
});

test("a capture entry that no stage wrote is in the loaded bytes: the range of the PRG is a segment, joined with the blocks that it touches", () => {
  // The Hover Bovver memory dump: $0801-$9fff, started by SYS 32768, whose start code wrote two blocks inside it and one after it.
  const dump = [{ entry: 0x8000, wrote: [range(0x2000, 0x27ff), range(0x3000, 0x3fff), range(0xc000, 0xc0ff)] }];
  assert.deepEqual(captureSegments(dump, 0x81ff, { loaded: range(0x0801, 0x9fff) }), [
    { start: 0x0801, end: 0x9fff, loaded: true },
    { start: 0xc000, end: 0xc0ff, writtenBy: 0 },
  ]);
  assert.deepEqual(captureSegments([{ entry: 0x8000, wrote: [range(0xa000, 0xa0ff)] }], 0x81ff, { loaded: range(0x0801, 0x9fff) }), [{ start: 0x0801, end: 0xa0ff, loaded: true }], "a block that touches the loaded range joins it");
  // A block that overlaps the loaded range over the start of the I/O area: the join is cut there.
  assert.deepEqual(captureSegments([{ entry: 0x8000, wrote: [range(0xd000, 0xd7ff)] }], 0x81ff, { loaded: range(0x0801, 0xd3ff) }), [
    { start: 0x0801, end: 0xcfff, loaded: true },
    { start: 0xd000, end: 0xd7ff, loaded: true },
  ]);
  // The RAM under the I/O area stays a segment of its own, also next to the loaded range.
  assert.deepEqual(captureSegments([{ entry: 0x8000, wrote: [range(0xd000, 0xdfff)] }], 0x81ff, { loaded: range(0x0801, 0xcfff) }), [
    { start: 0x0801, end: 0xcfff, loaded: true },
    { start: 0xd000, end: 0xdfff, writtenBy: 0 },
  ]);
  // A written block holds the entry: the loaded bytes are the packer, not a segment.
  assert.deepEqual(captureSegments([{ entry: 0x080d, wrote: [range(0xc000, 0xc0ff)] }], 0xc000, { loaded: range(0x0801, 0x0fff) }), [{ start: 0xc000, end: 0xc0ff, writtenBy: 0 }]);
});

test("--exclude leaves ranges out of the capture segments, and a segment that a range cuts gives its parts", () => {
  // The Bruce Lee field run: the crack's mover left $a000-$a9ff, and $fe00-$fff9 is not the game's.
  const found = [
    { start: 0x033c, end: 0xa9ff, writtenBy: 2 },
    { start: 0xcf00, end: 0xcfff, writtenBy: 2 },
    { start: 0xe000, end: 0xf5ff, writtenBy: 2 },
    { start: 0xfe00, end: 0xffff, writtenBy: 1 },
  ];
  assert.deepEqual(withoutRanges(found, [range(0xa000, 0xa9ff), range(0xfe00, 0xfff9)]), [
    { start: 0x033c, end: 0x9fff, writtenBy: 2 },
    { start: 0xcf00, end: 0xcfff, writtenBy: 2 },
    { start: 0xe000, end: 0xf5ff, writtenBy: 2 },
    { start: 0xfffa, end: 0xffff, writtenBy: 1 },
  ]);
  assert.deepEqual(withoutRanges([range(0x1000, 0x1fff)], [range(0x1400, 0x14ff)]), [range(0x1000, 0x13ff), range(0x1500, 0x1fff)]);
  assert.deepEqual(withoutRanges([range(0x1000, 0x1fff)], [range(0x0800, 0x2fff)]), []);
});

test("a block with the code of a later intermediate stage is a leftover; the block with the capture entry never is", () => {
  // A packer: $080d copies a depacker to $c000; $c000 writes the program to $4000.
  const staged = [
    { entry: 0x080d, wrote: [range(0xc000, 0xc07f)] },
    { entry: 0xc000, wrote: [range(0x4000, 0x407f)] },
    { entry: 0x4000, wrote: [] },
  ];
  assert.deepEqual(captureSegments(staged, 0x4000), [{ start: 0x4000, end: 0x407f, writtenBy: 1 }]);
  // A release at $0801 moves a mover to $0340, and the mover writes the program back over $0801.
  const moved = [
    { entry: 0x080c, wrote: [range(0x0340, 0x037f)] },
    { entry: 0x0340, wrote: [range(0x0723, 0x449d)] },
    { entry: 0x0801, wrote: [range(0x00fd, 0x019c)] },
    { entry: 0x0111, wrote: [range(0x0800, 0x5fff)] },
    { entry: 0x0801, wrote: [] },
  ];
  // At the first $0801: the block holds the code of stage 0, which ran before the mover wrote over it.
  assert.deepEqual(captureSegments([...moved.slice(0, 2), { entry: 0x0801, wrote: [] }], 0x0801), [{ start: 0x0723, end: 0x449d, writtenBy: 1 }]);
  // At the second $0801: the code at $0111 and $0340 is loader code that nothing wrote over.
  assert.deepEqual(captureSegments(moved, 0x0801), [{ start: 0x0723, end: 0x5fff, writtenBy: 3 }]);
});

test("a capture names the program file that it ran by its path in the project, and no file outside the project", () => {
  const root = join(project, "program");
  mkdirSync(join(root, ".c64-re-tools"), { recursive: true });
  mkdirSync(join(root, "releases"));
  writeFileSync(join(root, "releases", "game.prg"), "game");
  const cwd = process.cwd();
  process.chdir(root);
  try {
    // The SHA-256 is of the bytes that ran.
    assert.deepEqual(capturedProgram("./releases/../releases/game.prg", Buffer.from("game")), { file: "releases/game.prg", sha256: createHash("sha256").update("game").digest("hex") });
    assert.equal(capturedProgram("../outside.prg", Buffer.from("game")), undefined);
  } finally {
    process.chdir(cwd);
  }
});

test("a capture again into its folder removes the segment PRGs and the drive RAM of the earlier capture, and no other file", { skip: process.platform === "win32" ? "a symbolic link needs extra rights on Windows" : false }, () => {
  const root = join(project, "recapture");
  const folder = join(root, ".c64-re-tools", "local", "capture");
  mkdirSync(folder, { recursive: true });
  for (const name of ["image.bin", "image.json", "entry_state.json", "segment-0801-0fff.prg", "segment-1000-1fff.prg", "drive8.prg", "notes.txt", "segment-1000-1fff.prg.bak", "SEGMENT-2000-2FFF.PRG"]) writeFileSync(join(folder, name), "x");
  writeFileSync(join(root, "elsewhere.prg"), "x");
  symlinkSync(join(root, "elsewhere.prg"), join(folder, "segment-3000-3fff.prg"));
  const cwd = process.cwd();
  process.chdir(root);
  try {
    assert.deepEqual(removeStaleFiles(".c64-re-tools/local/capture", ["segment-1000-1fff.prg"]), [".c64-re-tools/local/capture/drive8.prg", ".c64-re-tools/local/capture/segment-0801-0fff.prg"]);
    assert.deepEqual(removeStaleFiles(".c64-re-tools/local/capture", ["segment-1000-1fff.prg"]), [], "nothing more to remove");
  } finally {
    process.chdir(cwd);
  }
  assert.deepEqual(readdirSync(folder).sort(), ["SEGMENT-2000-2FFF.PRG", "entry_state.json", "image.bin", "image.json", "notes.txt", "segment-1000-1fff.prg", "segment-1000-1fff.prg.bak", "segment-3000-3fff.prg"]);
});

/**
 * A stand-in emulator for the RAM check: each run stops at a watchpoint with the next of `stops` (the range index and the
 * opcode in the CPU history), and after the last one runs all frames. With "stores", each run stops at a store.
 */
function ramCheckClient(stops: Array<{ range: number; opcode: number } | "jam" | "late"> | "stores", refuseAdd?: WireFailure, timing = true) {
  const ranges = new Map<number, number>();
  let next = 0;
  let last = 0;
  const client = {
    snapshot: async () => ({}),
    observe: async () => (timing ? { timing: { rasterLine: 0, rasterCycle: 0 } } : {}),
    watchpoint: async (params: { action: string; address?: number; id?: number }) => {
      if (params.action === "add") {
        if (refuseAdd !== undefined) throw refuseAdd;
        const id = ranges.size + 1;
        ranges.set(id, params.address! < 0xd200 ? 0 : 1);
        return { id };
      }
      return { removed: true, id: params.id };
    },
    execution: async () => {
      const stop = stops === "stores" ? { range: 1, opcode: 0x9d } : stops[next++];
      if (stop === undefined) return { state: "stopped", advancedFrames: 250, stopReason: "frames" };
      if (stop === "jam") return { state: "stopped", advancedFrames: 10, stopReason: "jam" };
      if (stop === "late") throw new WireFailure("operation-failed", "The emulator did not reach the next frame in time.");
      last = stop.opcode;
      const id = [...ranges].find(([, range]) => range === stop.range)![0];
      return { state: "stopped", advancedFrames: 0, stopReason: "watchpoint", pointId: id };
    },
    cpuHistory: async () => ({ entries: [{ bytes: last.toString(16).padStart(2, "0") }] }),
  };
  return client as unknown as Parameters<typeof readAsRam>[0];
}

test("the RAM check under the I/O area takes no stop after a store as a read, and gives the ranges as not decided when the stores end the check", async () => {
  const ranges = [{ start: 0xd000, end: 0xd0ff }, { start: 0xd200, end: 0xd3ff }];
  // STA $d300,X, then LDA $d080: only the load is a read.
  assert.deepEqual(await readAsRam(ramCheckClient([{ range: 1, opcode: 0x9d }, { range: 0, opcode: 0xad }]), ranges, 250), { read: [ranges[0]], undecided: [] });
  // Stores only: the guard ends the check, and no range counts as not read.
  assert.deepEqual(await readAsRam(ramCheckClient("stores"), ranges, 250), { read: [], undecided: ranges });
  // A JAM before the frames ran: the range without a read is not decided.
  assert.deepEqual(await readAsRam(ramCheckClient([{ range: 0, opcode: 0xad }, "jam"]), ranges, 250), { read: [ranges[0]], undecided: [ranges[1]] });
  // A frame that does not come in time, and a check whose time is over, end the check without a failure.
  assert.deepEqual(await readAsRam(ramCheckClient(["late"]), ranges, 250), { read: [], undecided: ranges });
  assert.deepEqual(await readAsRam(ramCheckClient([]), ranges, 250, 0), { read: [], undecided: ranges });
  // A watchpoint that the emulator refuses ends the check too; a lost session fails it.
  assert.deepEqual(await readAsRam(ramCheckClient([], new WireFailure("invalid-input", "no condition")), ranges, 250), { read: [], undecided: ranges });
  await assert.rejects(readAsRam(ramCheckClient([], new WireFailure("machine-unavailable", "lost")), ranges, 250), /lost/);
  // No raster position from the emulator ends the check too.
  assert.deepEqual(await readAsRam(ramCheckClient([], undefined, false), ranges, 250), { read: [], undecided: ranges });
});

test("fromHere removes its snapshot also when the restore fails, and throws the error of the work with the failed restore in it", async () => {
  const client = (restoreFails: boolean) => {
    const actions: string[] = [];
    return {
      actions,
      client: {
        snapshot: async ({ action }: { action: string }) => {
          actions.push(action);
          if (action === "restore" && restoreFails) throw new Error("restore failed");
          return {};
        },
      } as unknown as Parameters<typeof fromHere>[0],
    };
  };
  const both = client(true);
  await assert.rejects(fromHere(both.client, async () => Promise.reject(new Error("work failed"))), /^Error: work failed\. The machine did not go back to the snapshot: restore failed$/);
  assert.deepEqual(both.actions, ["save", "restore", "remove"]);
  // A work that throws no Error still names the failed restore.
  const text = client(true);
  await assert.rejects(fromHere(text.client, async () => Promise.reject("work failed")), /^Error: work failed\. The machine did not go back to the snapshot: restore failed$/);
  const restore = client(true);
  await assert.rejects(fromHere(restore.client, async () => 1), /restore failed/);
  assert.deepEqual(restore.actions, ["save", "restore", "remove"]);
  assert.equal(await fromHere(client(false).client, async () => 7), 7);
});
