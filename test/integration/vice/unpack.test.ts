// The c64-unpacker capture against a real Host Runtime and real VICE: a
// small packed program decodes its payload to $C000 and jumps there; the
// capture after that jump gives the original program back exactly.
// Opt-in with C64RT_LIVE_VICE.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { runProgram } from "@henols/vice-mcp/host-client/autostart.ts";
import { textToPetscii } from "@henols/c64-core/c64.ts";
import { ViceSessionClient } from "@henols/vice-mcp/host-client/vice-session.ts";
import { ProcessSupervisor } from "@henols/c64-core/native/processes.ts";
import { startHostServer, type HostServer } from "@henols/vice-host/server.ts";
import { viceSessionFactory } from "@henols/vice-host/vice/session.ts";
import { REFERENCE } from "../../fixtures/prg/counter-variants.ts";
import { borderLoopPrg } from "../../fixtures/prg/border-loop.ts";
import { delayedPackedPrg, gatedPackedPrg } from "../../fixtures/prg/gated-packed.ts";
import { generatedCallPrg } from "../../fixtures/prg/generated-call.ts";
import { selfOverwritingPrg } from "../../fixtures/prg/self-overwriting.ts";
import { stagedPrg } from "../../fixtures/prg/staged.ts";
import { xorPackedPrg } from "../../fixtures/prg/xor-packed.ts";
import { liveEnv, liveLog, liveSkip } from "./live.ts";
import { readEnvelope, type ScriptEnvelope } from "../../kit.ts";

const script = resolve(import.meta.dirname, "../../../skills/c64-unpacker/scripts/unpacker.ts");
const project = mkdtempSync(join(tmpdir(), "c64-re-tools-unpack-"));
writeFileSync(join(project, "packed.prg"), xorPackedPrg);
writeFileSync(join(project, "gated.prg"), gatedPackedPrg);
writeFileSync(join(project, "staged.prg"), stagedPrg);
writeFileSync(join(project, "self-overwriting.prg"), selfOverwritingPrg);
writeFileSync(join(project, "generated-call.prg"), generatedCallPrg);
writeFileSync(join(project, "press-key.json"), JSON.stringify([{ frames: 50 }, { type: { mode: "text", text: " " } }]));
let server: HostServer | undefined;
after(async () => {
  await server?.close();
  rmSync(project, { recursive: true, force: true });
});

/** The written blocks from $0400 on: the KERNAL writes variables in pages 0-3 while a stage runs, and wrote lists each block. */
const fromScreen = (wrote: Array<{ start: string; end: string }>) => wrote.filter((block) => Number.parseInt(block.start.slice(1), 16) >= 0x0400);

async function unpack(...args: string[]): Promise<{ status: number | null; json: Record<string, unknown>; envelope: ScriptEnvelope }> {
  if (server === undefined) {
    const supervisor = new ProcessSupervisor();
    supervisor.installExitGuard();
    server = await startHostServer({ port: 0, createViceSession: viceSessionFactory({ supervisor, env: liveEnv(), log: liveLog }) });
  }
  const child = spawn(process.execPath, [...process.execArgv, script, ...args], { cwd: project, env: { ...process.env, C64RT_HOST: `${server.host}:${server.port}` }, stdio: ["ignore", "pipe", "inherit"] });
  let stdout = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  const [status] = (await once(child, "exit")) as [number | null];
  const { envelope, json } = readEnvelope(stdout, status);
  return { status, json: json as Record<string, unknown>, envelope };
}

test("a capture at the unpacked entry gives the original program back", { skip: liveSkip, timeout: 180_000 }, async () => {
  const end = 0xc000 + REFERENCE.prg.length - 3;
  const { status, json } = await unpack("capture", "packed.prg", "--until", "$c000", "--out", "unpacked/game", "--range", `$c000-$${end.toString(16)}`);
  assert.equal(status, 0, JSON.stringify(json));
  assert.deepEqual(json.segments, [{ start: "$c000", end: `$${end.toString(16)}` }]);
  assert.equal(json.pc, "$c000");
  assert.deepEqual([...readFileSync(join(project, "unpacked", "game", `segment-c000-${end.toString(16)}.prg`))], [...REFERENCE.prg]);
  assert.equal(readFileSync(join(project, "unpacked", "game", "image.bin")).length, 0x10000);
});

test("an address that the program never gets to captures nothing", { skip: liveSkip, timeout: 180_000 }, async () => {
  const { status, json } = await unpack("capture", "packed.prg", "--until", "$c0f0", "--out", "unpacked/never", "--timeout-frames", "200");
  assert.equal(status, 0);
  assert.equal(json.result, "FAIL");
  assert.equal(json.captured, false);
  assert.match(json.reason as string, /did not get to \$c0f0 in 200 frames/);
  assert.equal(existsSync(join(project, "unpacked", "never")), false);
});

test("trace finds the code that the packed program wrote and runs; its range start is the entry for capture", { skip: liveSkip, timeout: 180_000 }, async () => {
  const traced = await unpack("trace", "packed.prg", "--frames", "300");
  assert.equal(traced.status, 0, JSON.stringify(traced.json));
  assert.equal(traced.json.packing, "likely");
  const running = traced.json.runningRange as { start: string; end: string };
  assert.equal(running.start, "$c000", "the decoder wrote the payload at $c000 and jumped there");
  assert.equal(traced.json.suggestedUntil, traced.json.pc);

  const end = 0xc000 + REFERENCE.prg.length - 3;
  const captured = await unpack("capture", "packed.prg", "--until", running.start, "--out", "unpacked/traced", "--range", `$c000-$${end.toString(16)}`);
  assert.equal(captured.status, 0, JSON.stringify(captured.json));
  assert.deepEqual([...readFileSync(join(project, "unpacked", "traced", `segment-c000-${end.toString(16)}.prg`))], [...REFERENCE.prg]);
});

test("trace finds no written code in a program that runs as it loaded; a program without BASIC needs --entry", { skip: liveSkip, timeout: 180_000 }, async () => {
  writeFileSync(join(project, "loop.prg"), borderLoopPrg);
  const loop = await unpack("trace", "loop.prg", "--frames", "200");
  assert.equal(loop.status, 0, JSON.stringify(loop.json));
  assert.equal(loop.json.packing, "unlikely");
  assert.deepEqual(loop.json.writtenThenExecuted, { count: 0, listed: [] });

  writeFileSync(join(project, "counter.prg"), REFERENCE.prg);
  assert.equal((await unpack("trace", "counter.prg")).status, 2, "no BASIC start line and no --entry");
  const started = await unpack("trace", "counter.prg", "--entry", "$c000", "--frames", "100");
  assert.equal(started.status, 0, JSON.stringify(started.json));
  assert.equal(started.json.packing, "unlikely");
  assert.deepEqual(started.json.writtenThenExecuted, { count: 0, listed: [] }, "the counter runs where it loaded");
});

test("a capture of a program that runs as it loaded gives the loaded bytes as a segment", { skip: liveSkip, timeout: 180_000 }, async () => {
  writeFileSync(join(project, "plain.prg"), REFERENCE.prg);
  const end = 0xc000 + REFERENCE.prg.length - 3;
  const { status, json } = await unpack("capture", "plain.prg", "--entry", "$c000", "--until", `$${REFERENCE.symbols.done!.toString(16)}`, "--out", "unpacked/plain");
  assert.equal(status, 0, JSON.stringify(json));
  // The counter at $c100 is a block that the program wrote.
  assert.deepEqual(json.segments, [{ start: "$c000", end: `$${end.toString(16)}`, loaded: true }, { start: "$c100", end: "$c100" }]);
  assert.deepEqual([...readFileSync(join(project, "unpacked", "plain", `segment-c000-${end.toString(16)}.prg`))], [...REFERENCE.prg]);
});

test("a capture whose --until the CPU executed in a step tells that step", { skip: liveSkip, timeout: 180_000 }, async () => {
  writeFileSync(join(project, "plain.prg"), REFERENCE.prg);
  writeFileSync(join(project, "press-space.json"), JSON.stringify([{ press: { keys: " " } }]));
  // The CPU stands at $c000 until the press step runs: the STA at $c002 runs once, in that step.
  const { json } = await unpack("capture", "plain.prg", "--entry", "$c000", "--until", "$c002", "--steps", "press-space.json", "--out", "unpacked/passed", "--timeout-frames", "100");
  assert.equal(json.captured, false, JSON.stringify(json));
  assert.match(json.reason as string, /The CPU executed \$c002 in step 1, before the wait for --until started\./);
});

test("trace and stages give FAIL with the stop reason when the CPU stops before the frames ran", { skip: liveSkip, timeout: 180_000 }, async () => {
  // A JAM at $c000: the CPU stops at the first instruction.
  writeFileSync(join(project, "jam.prg"), Uint8Array.of(0x00, 0xc0, 0x02));
  const traced = await unpack("trace", "jam.prg", "--entry", "$c000", "--frames", "200");
  assert.equal(traced.status, 0, JSON.stringify(traced.json));
  assert.equal(traced.json.result, "FAIL");
  assert.equal(traced.json.stopReason, "jam");
  assert.match(traced.json.reason as string, /^The CPU stopped at \$c00[01] by a JAM instruction after \d+ of 200 frames\./);
  const staged = await unpack("stages", "jam.prg", "--entry", "$c000", "--frames", "200");
  assert.equal(staged.status, 0, JSON.stringify(staged.json));
  assert.equal(staged.json.result, "FAIL");
  assert.equal(staged.json.stopReason, "jam");
  assert.match(staged.json.reason as string, /by a JAM instruction after \d+ of 200 frames/);
});

test("a steps file presses the key that an intro waits for", { skip: liveSkip, timeout: 240_000 }, async () => {
  const end = 0xc000 + REFERENCE.prg.length - 3;
  const range = ["--range", `$c000-$${end.toString(16)}`];
  const blocked = await unpack("capture", "gated.prg", "--until", "$c000", "--out", "unpacked/blocked", "--timeout-frames", "300", ...range);
  assert.equal(blocked.json.captured, false, "without a key the intro waits");
  const { status, json } = await unpack("capture", "gated.prg", "--until", "$c000", "--out", "unpacked/gated", "--steps", "press-key.json", ...range);
  assert.equal(status, 0, JSON.stringify(json));
  assert.deepEqual([...readFileSync(join(project, "unpacked", "gated", `segment-c000-${end.toString(16)}.prg`))], [...REFERENCE.prg]);
  // Whether the CPU is in the unpacked code at the end depends on the moment (an IRQ can be running); that it ran there does not.
  const traced = await unpack("trace", "gated.prg", "--steps", "press-key.json", "--frames", "100");
  assert.ok((traced.json.writtenThenExecuted as { listed: Array<{ start: string }> }).listed.some((range) => range.start === "$c000"), JSON.stringify(traced.json));
});

test("a stage that a press step unpacks is found when the program jumps there after the step", { skip: liveSkip, timeout: 240_000 }, async () => {
  writeFileSync(join(project, "delayed.prg"), delayedPackedPrg);
  writeFileSync(join(project, "press-long.json"), JSON.stringify([{ frames: 50 }, { press: { keys: " ", frames: 10 } }]));
  const { status, json } = await unpack("stages", "delayed.prg", "--steps", "press-long.json", "--frames", "400", "--min-stage", "16");
  assert.equal(status, 0, JSON.stringify(json));
  const found = json.stages as Array<{ entry: string; next?: string; wrote: Array<{ start: string; end: string }> }>;
  assert.equal(found[0]!.next, "$c000", JSON.stringify(found));
  assert.ok(fromScreen(found[0]!.wrote).some((block) => block.start === "$c000"), "the decoder wrote the block in the press step");
});

test("a runUntil step to memory that does not reach its target ends the run with the step", { skip: liveSkip, timeout: 180_000 }, async () => {
  writeFileSync(join(project, "plain.prg"), REFERENCE.prg);
  writeFileSync(join(project, "never.json"), JSON.stringify([{ runUntil: { target: { kind: "memory", address: "$c0ff", operator: "eq", value: 0x99 }, timeoutFrames: 20 } }]));
  const { json } = await unpack("capture", "plain.prg", "--entry", "$c000", "--until", "$c014", "--steps", "never.json", "--out", "unpacked/never-step");
  assert.equal(json.captured, false, JSON.stringify(json));
  assert.match(json.reason as string, /^Step 1 did not reach its target in 20 frames\. It stopped by timeout at \$c014\./);
});

test("the frames of a runUntil step to memory count toward the frames of the run", { skip: liveSkip, timeout: 180_000 }, async () => {
  // $c000 sets the jiffy clock to 0 and waits for 120 jiffies (100 frames), then gets to done at $c00d.
  writeFileSync(join(project, "jiffies.prg"), Uint8Array.of(0x00, 0xc0, 0xa9, 0x00, 0x85, 0xa2, 0xa9, 120, 0xc5, 0xa2, 0xd0, 0xfc, 0x4c, 0x0d, 0xc0, 0x4c, 0x0d, 0xc0));
  // The step waits for 60 jiffies (50 frames) outside the chunks of the run.
  writeFileSync(join(project, "jiffies.json"), JSON.stringify([{ runUntil: { target: { kind: "memory", address: "$a2", operator: "gte", value: 60 }, timeoutFrames: 200 } }]));
  const late = await unpack("capture", "jiffies.prg", "--entry", "$c000", "--until", "$c00d", "--steps", "jiffies.json", "--out", "unpacked/jiffies-late", "--timeout-frames", "80");
  assert.equal(late.json.captured, false, JSON.stringify(late.json));
  assert.match(late.json.reason as string, /did not get to \$c00d in 80 frames/);
  const inTime = await unpack("capture", "jiffies.prg", "--entry", "$c000", "--until", "$c00d", "--steps", "jiffies.json", "--out", "unpacked/jiffies", "--timeout-frames", "130");
  assert.equal(inTime.json.captured, true, JSON.stringify(inTime.json));
});

test("stage 0 starts at the program also when the first step is no frames step: the RUN that the script types is no part of it", { skip: liveSkip, timeout: 180_000 }, async () => {
  // 10 SYS2061, and at $080d a loop that writes nothing. The RUN that the script types shows on the screen at $0400.
  writeFileSync(join(project, "variable.prg"), Uint8Array.of(0x01, 0x08, 0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x31, 0x00, 0x00, 0x00, 0x4c, 0x0d, 0x08));
  writeFileSync(join(project, "type-first.json"), JSON.stringify([{ type: { mode: "text", text: " " } }]));
  const { status, json } = await unpack("stages", "variable.prg", "--steps", "type-first.json", "--frames", "50", "--min-stage", "1");
  assert.equal(status, 0, JSON.stringify(json));
  const found = json.stages as Array<{ entry: string; wrote: Array<{ start: string; end: string }> }>;
  assert.equal(found[0]!.entry, "$080d");
  assert.deepEqual(fromScreen(found[0]!.wrote), [], JSON.stringify(found[0]));
});

test("stages finds each stage of a staged release and where the next one starts", { skip: liveSkip, timeout: 300_000 }, async () => {
  const { status, json, envelope } = await unpack("stages", "staged.prg", "--steps", "press-key.json", "--frames", "400");
  assert.equal(status, 0, JSON.stringify(json));
  assert.match(envelope.nextAction!, / capture staged\.prg .*--out \.c64-re-tools\/local\/capture\/staged /, "a capture folder of its own for each program");
  const found = json.stages as Array<{ stage: number; entry: string; next?: string; wrote: Array<{ start: string; end: string }> }>;
  assert.deepEqual(
    found.map((stage) => [stage.entry, stage.next]),
    [
      ["$080d", "$c000"],
      ["$c000", "$4000"],
      ["$4000", undefined],
    ],
    JSON.stringify(found),
  );
  assert.deepEqual(fromScreen(found[0]!.wrote), [{ start: "$c000", end: "$c07f" }], "stage 0 wrote stage 1");
  assert.deepEqual(fromScreen(found[1]!.wrote), [{ start: "$4000", end: "$407f" }], "stage 1 wrote the program");
  // VICE 3.10 also writes the last key ($00c5) in this stage: the block holds $00c6, it need not start there.
  const at = (text: string) => Number.parseInt(text.slice(1), 16);
  assert.ok(found[1]!.wrote.some((block) => at(block.start) <= 0xc6 && at(block.end) >= 0xc6), `wrote keeps a small block: the length of the keyboard queue. ${JSON.stringify(found[1]!.wrote)}`);
});

test("--min-stage decides only where a stage starts: wrote and the segments keep every written block", { skip: liveSkip, timeout: 300_000 }, async () => {
  // 129 bytes and more: the 128-byte blocks of this release start no stage, so it is one stage.
  const staged = await unpack("stages", "staged.prg", "--steps", "press-key.json", "--frames", "400", "--min-stage", "129");
  assert.equal(staged.status, 0, JSON.stringify(staged.json));
  const found = staged.json.stages as Array<{ entry: string; wrote: Array<{ start: string; end: string }> }>;
  assert.deepEqual(found.map((stage) => stage.entry), ["$080d"], JSON.stringify(found));
  assert.deepEqual(fromScreen(found[0]!.wrote), [{ start: "$4000", end: "$407f" }, { start: "$4100", end: "$4100" }, { start: "$c000", end: "$c07f" }], "the program counts frames in $4100: a block of one byte");
  const captured = await unpack("capture", "staged.prg", "--until", "$4000", "--out", "unpacked/one-stage", "--steps", "press-key.json", "--timeout-frames", "400", "--min-stage", "129");
  assert.equal(captured.status, 0, JSON.stringify(captured.json));
  assert.deepEqual(captured.json.segments, [{ start: "$4000", end: "$407f" }, { start: "$c000", end: "$c07f" }], "pages 0-3 are in the entry state, not in a segment");
});

test("a capture at the last stage writes the image, its segments and the entry state", { skip: liveSkip, timeout: 300_000 }, async () => {
  const { status, json } = await unpack("capture", "staged.prg", "--until", "$4000", "--out", "unpacked/staged", "--steps", "press-key.json", "--timeout-frames", "400");
  assert.equal(status, 0, JSON.stringify(json));
  const image = JSON.parse(readFileSync(join(project, "unpacked", "staged", "image.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(image.program, { file: "staged.prg", sha256: createHash("sha256").update(stagedPrg).digest("hex") }, "the PRG that the capture ran");
  assert.equal(image.entry, "$4000");
  // Stage 1's own code at $c000 is loader code: only the program that it wrote is a segment.
  assert.deepEqual(image.segments, [{ start: "$4000", end: "$407f", writtenBy: 1, file: "segment-4000-407f.prg" }]);
  assert.deepEqual((image.stages as Array<{ entry: string }>).map((stage) => stage.entry), ["$080d", "$c000", "$4000"]);
  const segment = readFileSync(join(project, "unpacked", "staged", "segment-4000-407f.prg"));
  assert.deepEqual([...segment.subarray(0, 8)], [0x00, 0x40, 0xee, 0x00, 0x41, 0x4c, 0x00, 0x40], "the program at $4000");
  const state = JSON.parse(readFileSync(join(project, "unpacked", "staged", "entry_state.json"), "utf8")) as Record<string, any>;
  assert.equal(state.registers.pc, "$4000");
  assert.deepEqual(Object.keys(state.pages), ["$0000", "$0100", "$0200", "$0300"]);
  assert.equal(state.io.vic.bytes.length, 0x2f * 2);
  assert.equal(state.vectors.irq, "$ea31", "the KERNAL IRQ handler: this release does not change it");
  assert.ok(Array.isArray(state.differsFromReset) && state.differsFromReset.length > 0, "a run leaves zero page and stack different from a fresh READY");

  // A scenario starts the program and runs the same steps: it reaches $4000 at the same raster position and timer values.
  const client = await ViceSessionClient.open({ videoStandard: "pal", env: { ...process.env, C64RT_HOST: `${server!.host}:${server!.port}` } });
  const cwd = process.cwd();
  process.chdir(project);
  try {
    await client.reset({ mode: "hard", run: false });
    assert.equal(await runProgram(client, "staged.prg", stagedPrg), undefined);
    await client.execution({ action: "advance-frames", count: 50, space: "c64" });
    await client.keyboard(textToPetscii(" "));
    assert.equal((await client.runUntil({ target: { kind: "address", address: 0x4000, space: "c64" }, timeoutFrames: 400 })).reached, true);
    const io = async (address: number, size: number) => Buffer.from((await client.ioRead(address, size)).data, "hex").toString("hex");
    assert.equal(await io(0xd011, 2), state.io.vic.bytes.slice(0x11 * 2, 0x13 * 2), "the raster line");
    assert.equal(await io(0xdc04, 4), state.io.cia1.bytes.slice(4 * 2, 8 * 2), "CIA 1 timers A and B");
  } finally {
    process.chdir(cwd);
    await client.close();
  }
});

test("stages follows a release whose stages write over code that ran before, and a SYS π*656 start", { skip: liveSkip, timeout: 300_000 }, async () => {
  const { status, json } = await unpack("stages", "self-overwriting.prg", "--frames", "100");
  assert.equal(status, 0, JSON.stringify(json));
  const found = json.stages as Array<{ entry: string; next?: string; wrote: Array<{ start: string; end: string }> }>;
  assert.deepEqual(
    found.map((stage) => [stage.entry, stage.next]),
    [
      ["$080c", "$0340"],
      ["$0340", "$0801"],
      ["$0801", "$0801"],
      ["$0801", undefined],
    ],
    JSON.stringify(found),
  );
  assert.deepEqual(fromScreen(found[1]!.wrote), [{ start: "$0801", end: "$0900" }], "the mover wrote the payload over the stub");
  assert.deepEqual(found[2]!.wrote, [{ start: "$0801", end: "$0840" }], "the payload wrote over its own start code");
});

test("a capture keeps the program that a mover wrote back over the first stage, also at a later arrival after a runUntil step", { skip: liveSkip, timeout: 300_000 }, async () => {
  const first = await unpack("capture", "self-overwriting.prg", "--until", "$0801", "--out", "unpacked/first", "--timeout-frames", "100");
  assert.equal(first.status, 0, JSON.stringify(first.json));
  assert.deepEqual(first.json.segments, [{ start: "$0801", end: "$0900" }], "the stub at $080c ran before the mover wrote over it");

  writeFileSync(join(project, "to-loop.json"), JSON.stringify([{ runUntil: { target: { kind: "address", address: "$0850" }, timeoutFrames: 100 } }]));
  const second = await unpack("capture", "self-overwriting.prg", "--steps", "to-loop.json", "--until", "$0801", "--out", "unpacked/second", "--timeout-frames", "200");
  assert.equal(second.status, 0, JSON.stringify(second.json));
  const image = JSON.parse(readFileSync(join(project, "unpacked", "second", "image.json"), "utf8")) as { segments: unknown; stages: Array<{ entry: string }> };
  assert.deepEqual(image.stages.map((stage) => stage.entry), ["$080c", "$0340", "$0801", "$0801"], "the stages of the runUntil step are tracked");
  assert.deepEqual(image.segments, [{ start: "$0801", end: "$0900", writtenBy: 2, file: "segment-0801-0900.prg" }], "the mover at $0340 is loader code");

  const staged = await unpack("stages", "self-overwriting.prg", "--steps", "to-loop.json", "--frames", "100");
  assert.equal(staged.status, 0, JSON.stringify(staged.json));
  assert.deepEqual((staged.json.stages as Array<{ entry: string }>).map((stage) => stage.entry), ["$080c", "$0340", "$0801", "$0801"]);
});

test("a routine that the program writes and calls, and that returns, starts no stage", { skip: liveSkip, timeout: 300_000 }, async () => {
  const { status, json } = await unpack("stages", "generated-call.prg", "--frames", "100");
  assert.equal(status, 0, JSON.stringify(json));
  const found = json.stages as Array<{ entry: string; next?: string; wrote: Array<{ start: string; end: string }> }>;
  assert.deepEqual(found.map((stage) => [stage.entry, stage.next]), [["$080d", undefined]], JSON.stringify(found));
  assert.deepEqual(fromScreen(found[0]!.wrote), [{ start: "$4100", end: "$4101" }, { start: "$9e00", end: "$9e7f" }], "the two counters of the program are small blocks");
});

test("a capture holds the RAM under the I/O area that a stage wrote, and tells the parts that the program reads as RAM", { skip: liveSkip, timeout: 180_000 }, async () => {
  // 10 SYS 2061; with all RAM ($01 = $34) it fills $d000-$d0ff and $d200-$d3ff with $5a. From the entry $0827 it waits for
  // raster line 0 with many reads of $d012 as I/O, then with all RAM reads $d080 and stores to $d300,X, for ever.
  writeFileSync(
    join(project, "io.prg"),
    Uint8Array.from([
      0x01, 0x08, 0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x31, 0x00, 0x00, 0x00,
      0x78, 0xa9, 0x34, 0x85, 0x01, 0xa2, 0x00, // $080d: SEI; LDA #$34; STA $01; LDX #0
      0xa9, 0x5a, 0x9d, 0x00, 0xd0, 0x9d, 0x00, 0xd2, 0x9d, 0x00, 0xd3, 0xe8, 0xd0, 0xf2, // $0814: LDA #$5A; STA $D000,X; STA $D200,X; STA $D300,X; INX; BNE $0814
      0xa9, 0x37, 0x85, 0x01, 0x58, // $0822: LDA #$37; STA $01; CLI
      0xad, 0x12, 0xd0, 0xd0, 0xfb, // $0827: LDA $D012; BNE $0827
      0x78, 0xa9, 0x34, 0x85, 0x01, 0xad, 0x80, 0xd0, 0x9d, 0x00, 0xd3, // $082c: SEI; LDA #$34; STA $01; LDA $D080; STA $D300,X
      0xa9, 0x37, 0x85, 0x01, 0x58, 0x4c, 0x27, 0x08, // $0837: LDA #$37; STA $01; CLI; JMP $0827
    ]),
  );
  const { status, json, envelope } = await unpack("capture", "io.prg", "--until", "$0827", "--out", "unpacked/io", "--timeout-frames", "200");
  assert.equal(status, 0, JSON.stringify(json));
  const segments = json.segments as Array<{ start: string; end: string }>;
  assert.ok(segments.some((segment) => segment.start === "$d000" && segment.end === "$d0ff"), `the RAM under the I/O area is a segment: ${JSON.stringify(segments)}`);
  // No code runs under the I/O area. The program reads $d080 as RAM. It only stores to $d300, and the dummy read of the indexed store is no read: only $d200-$d3ff is in the hint.
  assert.deepEqual([json.readUnderIo, json.notExecutedUnderIo], [[{ start: "$d000", end: "$d0ff" }], [{ start: "$d200", end: "$d3ff" }]]);
  assert.ok(envelope.hint?.includes("$d200-$d3ff") && !envelope.hint.includes("$d000-$d0ff"), envelope.hint);
  // The colour RAM: 1000 colours of 4 bits, which a start screen of a stage takes. It is no difference from READY.
  const state = JSON.parse(readFileSync(join(project, "unpacked", "io", "entry_state.json"), "utf8")) as Record<string, any>;
  assert.equal(state.io.colour.bytes.length, 1000 * 2);
  assert.ok(/^(0[0-9a-f])+$/.test(state.io.colour.bytes), "each colour has 4 bits");
  assert.ok(!state.differsFromReset.some((item: { address: string }) => item.address >= "$d800" && item.address <= "$dbe7"));
});
