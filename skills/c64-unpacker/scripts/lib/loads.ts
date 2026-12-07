// The loads command of c64-unpacker: one capture for each part of a
// multi-load program. The steps file has action steps, capture steps and save
// steps; a capture writes what the C64 side changed since the previous
// capture as an image with its entry state, and with --drive the drive RAM as
// a PRG for knowledge space drive8. A save writes the machine state as a
// snapshot file, which a run can start from. No tool guesses where a load
// ends: the steps decide.

import { type AddressRange, COVERAGE, formatC64Address, formatC64RangeFields, prgOf } from "@henols/c64-core/c64.ts";
import { Refusal } from "@henols/c64-core/errors.ts";
import { autostartLoaded, LOAD_LIMIT_FRAMES, RUN_LIMIT_FRAMES, typeRun } from "@henols/vice-mcp/host-client/autostart.ts";
import { IO_RAM, markIoRamWrites, readCoverage } from "@henols/vice-mcp/host-client/coverage.ts";
import { ACTION_STEP_KINDS, checkActionStep, checkStepNames, runActionStep, type ActionStep, type ActionStepKind } from "@henols/vice-mcp/host-client/steps.ts";
import { isObject } from "@henols/vice-mcp/host-client/tools.ts";
import { knowledgeAt } from "#src/knowledge/names.ts";
import { readProjectFile, readProjectJson, writeReported } from "@henols/vice-mcp/host-client/transfer.ts";
import { readMemoryInParts, ViceSessionClient } from "@henols/vice-mcp/host-client/vice-session.ts";
import { capturedProgram, entryStateFile, machineState, readyState, vectorsOf, writeCapture } from "./machine.ts";
import { FIRST_SEGMENT_ADDRESS } from "./stages.ts";


export type LoadStep = ActionStep | { capture: string } | { save: string };

/** A capture or save name: letters, digits, dots, underscores or hyphens. */
const NAME = /^[A-Za-z0-9._-]{1,64}$/;
/** The drive RAM of a 1541. */
const DRIVE_RAM = 0x0800;
/** The KERNAL LOAD entry in the jump table. */
const KERNAL_LOAD = 0xffd5;
/** The KERNAL loop that waits for a key at READY. or at an INPUT statement. */
const KERNAL_KEY_WAIT = { start: 0xe5cd, end: 0xe5d5 };

/** Reads and checks the steps file of loads: action steps with $ addresses, and capture and save steps with new names. */
export function readLoadSteps(path: string): LoadStep[] {
  const value = readProjectJson(path, (message) => `--steps ${path} is not JSON: ${message}`);
  const fail = (message: string): never => {
    throw new Refusal("invalid-input", `--steps ${path}: ${message}`);
  };
  if (!Array.isArray(value) || value.length === 0) return fail("the steps are a JSON list with at least one step");
  const names = new Set<string>();
  const saves = new Set<string>();
  value.forEach((step: unknown, index) => {
    const at = `step ${index + 1}`;
    if (!isObject(step)) return fail(`${at} must be an object`);
    if ("save" in step) {
      if (Object.keys(step).length !== 1) fail(`${at}: a save step has only save`);
      if (typeof step.save !== "string" || !NAME.test(step.save)) fail(`${at}: save needs a name of 1 to 64 letters, digits, dots, underscores or hyphens`);
      if (saves.has(step.save as string)) fail(`${at}: the save name ${step.save as string} is used before`);
      saves.add(step.save as string);
      return;
    }
    if ("capture" in step) {
      if (Object.keys(step).length !== 1) fail(`${at}: a capture step has only capture`);
      if (typeof step.capture !== "string" || !NAME.test(step.capture)) fail(`${at}: capture needs a name of 1 to 64 letters, digits, dots, underscores or hyphens`);
      if (names.has(step.capture as string)) fail(`${at}: the capture name ${step.capture as string} is used before`);
      names.add(step.capture as string);
      return;
    }
    const kinds = Object.keys(step).filter((key) => (ACTION_STEP_KINDS as readonly string[]).includes(key));
    if (kinds.length > 1) return fail(`${at} has ${kinds.length} step kinds: ${kinds.join(", ")}. Give each one its own step`);
    if (kinds.length !== 1) return fail(`${at} must have exactly one of ${[...ACTION_STEP_KINDS, "capture", "save"].join(", ")}`);
    // The step with its defaults filled in, as the shared schema of the action steps gives it.
    const checked = checkActionStep(kinds[0] as ActionStepKind, step, at, fail);
    // Its names resolve now: an unknown name stops the call before the emulator starts.
    checkStepNames([checked], knowledgeAt(), `--steps ${path}`, index + 1);
    (value as unknown[])[index] = checked;
  });
  if (names.size === 0 && saves.size === 0) fail("the steps have no capture step and no save step");
  return value as LoadStep[];
}

/**
 * Ranges from $0400 that the CPU wrote since the last capture, joined across
 * gaps of up to `join` bytes, each with at least one changed byte. With
 * `writesKnown`, every written byte counts, also one written with the value
 * that was there (zeros over the zeros of VICE's start pattern).
 * Without it, the KERNAL RAM test wrote all of RAM after the map was cleared,
 * and only the changed bytes count.
 */
export function changedBlocks(before: Uint8Array, after: Uint8Array, map: Uint8Array, join: number, writesKnown: boolean): Array<{ start: number; end: number; bytes: number }> {
  const blocks: Array<{ start: number; end: number; bytes: number; changed: boolean }> = [];
  for (let address = FIRST_SEGMENT_ADDRESS; address < 0x10000; address++) {
    const changed = before[address] !== after[address];
    if ((map[address]! & COVERAGE.ramWrite) === 0 || (!writesKnown && !changed)) continue;
    const last = blocks.at(-1);
    if (last !== undefined && address - last.end <= join) {
      last.end = address;
      last.bytes++;
      last.changed ||= changed;
    } else blocks.push({ start: address, end: address, bytes: 1, changed });
  }
  return blocks.filter((block) => block.changed).map(({ start, end, bytes }) => ({ start, end, bytes }));
}

/**
 * The blocks of a capture: the changed blocks, also in the RAM under the I/O
 * area, which the map gives as I/O writes. An excluded range holds no write,
 * so it cuts the blocks and counts in no small change. Changes `map`.
 */
export function captureBlocks(before: Uint8Array, after: Uint8Array, map: Uint8Array, writesKnown: boolean, exclude: readonly AddressRange[]): Array<{ start: number; end: number; bytes: number }> {
  markIoRamWrites(map, before.subarray(IO_RAM.start, IO_RAM.end + 1), after.subarray(IO_RAM.start, IO_RAM.end + 1));
  for (const range of exclude) map.fill(0, range.start, range.end + 1);
  return changedBlocks(before, after, map, 16, writesKnown);
}

/**
 * Runs the program and its steps. Each capture step writes <out>/<name>/:
 * image.bin, image.json with the program file that it ran, entry_state.json,
 * a PRG for each segment, and with `drive` the drive RAM as drive8.prg.
 * Blocks below `minBlock` bytes are counted, not written: a game changes its
 * variables all the time.
 */
export async function loads(program: string, options: { out: string; steps: LoadStep[]; drive: boolean; minBlock: number; exclude: AddressRange[] }): Promise<{ output: Record<string, unknown>; failed: boolean }> {
  // The file is read once: image.json gets the SHA-256 of the bytes that the emulator ran.
  const file = readProjectFile(program).bytes;
  const ran = capturedProgram(program, file);
  const client = await ViceSessionClient.open({ videoStandard: "pal" });
  try {
    // A clean machine at the READY prompt shows what the program changed at each capture. The run goes on after a capture, so it is read first.
    const clean = await readyState(client);
    await client.reset({ mode: "hard", run: false });
    let previous: Buffer;
    /** A PRG that autostart put into memory without the CPU: its bytes count as written in the first capture. */
    let loadedProgram: Buffer | undefined;
    /** False while the map holds the writes of the KERNAL RAM test. */
    let writesKnown = true;
    if (program.toLowerCase().endsWith(".prg")) {
      const bytes = file;
      if (!(await autostartLoaded(client, program, bytes))) return { output: { loaded: false, reason: `The program was not in memory after ${LOAD_LIMIT_FRAMES} frames.`, captures: [] }, failed: true };
      // The RAM before RUN, without the program, so the first capture holds the program too.
      previous = await readMemoryInParts(client, 0x0000, 0x10000, "ram");
      const load = bytes[0]! | (bytes[1]! << 8);
      previous.fill(0, load, Math.min(0x10000, load + bytes.length - 2));
      loadedProgram = bytes;
      await client.memmap({ action: "clear" });
      // RUN as c64-testing types it: the steps start at the same time as a scenario's.
      if (!(await typeRun(client))) {
        const reason = `After RUN, BASIC ran no program line in ${RUN_LIMIT_FRAMES} frames. loads starts a PRG with RUN, so it needs a program with a BASIC start line, for example 10 SYS 2061. For a PRG without a BASIC start, use capture with --entry.`;
        return { output: { loaded: false, reason, captures: [] }, failed: true };
      }
    } else {
      // A disk, tape or cartridge: VICE loads and starts it. The RAM test of the KERNAL puts back what it writes.
      previous = await readMemoryInParts(client, 0x0000, 0x10000, "ram");
      await client.memmap({ action: "clear" });
      await client.autostart({ path: program, index: 0, run: true });
      writesKnown = false;
      if (!program.toLowerCase().endsWith(".crt")) {
        // The map starts again where the KERNAL LOAD starts, after the RAM test: then it holds only what the program wrote.
        const load = await client.runUntil({ target: { kind: "address", address: KERNAL_LOAD, space: "c64" }, timeoutFrames: LOAD_LIMIT_FRAMES });
        if (load.reached) {
          await client.memmap({ action: "clear" });
          writesKnown = true;
        }
      }
    }

    const captures: Array<Record<string, unknown>> = [];
    const saved: Array<Record<string, unknown>> = [];
    for (const [index, step] of options.steps.entries()) {
      if ("save" in step) {
        // The machine state as a snapshot file: a run starts from it, for example at the call of a loading stage.
        if ((await client.status()).state === "running") await client.execution({ action: "pause", space: "c64" });
        await client.snapshot({ action: "save", name: "loads-save" });
        const path = `${options.out}/${step.save}.vsf`;
        const file = writeReported(path, await client.snapshotExport("loads-save"), { what: "--out" });
        await client.snapshot({ action: "remove", name: "loads-save" });
        saved.push({ save: step.save, file, pc: formatC64Address((await client.registersGet("c64")).pc) });
        continue;
      }
      if (!("capture" in step)) {
        const notReached = await runActionStep(client, step, knowledgeAt());
        if (notReached !== undefined && "runUntil" in step) {
          const reason = `Step ${index + 1} did not reach its target in ${step.runUntil.timeoutFrames} frames. It stopped by ${notReached.stopReason} at ${formatC64Address(notReached.pc)}.`;
          return { output: { loaded: false, reason, captures, ...(saved.length === 0 ? {} : { saved }) }, failed: true };
        }
        continue;
      }
      if ((await client.status()).state === "running") await client.execution({ action: "pause", space: "c64" });
      const registers = await client.registersGet("c64");
      const memory = await readMemoryInParts(client, 0x0000, 0x10000, "ram");
      const map = await readCoverage(client);
      if (loadedProgram !== undefined) {
        // The PRG itself is part of the first capture.
        const load = loadedProgram[0]! | (loadedProgram[1]! << 8);
        for (let address = load; address < Math.min(0x10000, load + loadedProgram.length - 2); address++) map[address]! |= COVERAGE.ramWrite;
        loadedProgram = undefined;
      }
      const blocks = captureBlocks(previous, memory, map, writesKnown, options.exclude);
      const segments = blocks.filter((block) => block.end - block.start + 1 >= options.minBlock);
      const small = blocks.filter((block) => !segments.includes(block)).reduce((sum, block) => sum + block.bytes, 0);
      const state = await machineState(client);
      const vectors = vectorsOf(state, memory);
      const directory = `${options.out}/${step.capture}`;
      let drive: Record<string, unknown> | undefined;
      const other: Array<{ name: string; bytes: Uint8Array }> = [];
      if (options.drive) {
        const ram = Buffer.from((await client.memoryRead({ address: 0x0000, size: DRIVE_RAM, space: "drive8", view: "cpu" })).data, "hex");
        other.push({ name: "drive8.prg", bytes: prgOf(0x0000, ram) });
        drive = { file: "drive8.prg", pc: formatC64Address((await client.registersGet("drive8")).pc), space: "drive8" };
      }
      const entry = entryStateFile(registers, state, vectors, clean);
      const { written, removed } = writeCapture(
        directory,
        memory,
        segments,
        other,
        (files) => ({
          capture: step.capture,
          ...(ran === undefined ? {} : { program: ran }),
          entry: formatC64Address(registers.pc),
          segments: segments.map((segment, at) => ({ ...formatC64RangeFields(segment), file: files[at] })),
          ...(options.exclude.length === 0 ? {} : { excluded: options.exclude.map(formatC64RangeFields) }),
          vectors,
          image: "image.bin",
          ...(drive === undefined ? {} : { drive }),
        }),
        entry.bytes,
      );
      const keyWait = registers.pc >= KERNAL_KEY_WAIT.start && registers.pc <= KERNAL_KEY_WAIT.end;
      captures.push({
        capture: step.capture,
        out: directory,
        files: written,
        ...(removed.length === 0 ? {} : { removed }),
        pc: formatC64Address(registers.pc),
        ...(keyWait ? { keyWait: true } : {}),
        segments: segments.map(formatC64RangeFields),
        ...(options.exclude.length === 0 ? {} : { excluded: options.exclude.map(formatC64RangeFields) }),
        differsFromReset: entry.differsFromReset,
        ...(small === 0 ? {} : { smallChanges: small }),
        ...(drive === undefined ? {} : { drive: drive.file }),
      });
      previous = memory;
      await client.memmap({ action: "clear" });
      writesKnown = true;
    }
    if (captures.length > 0 && captures.every((capture) => (capture.segments as unknown[]).length === 0)) {
      const waits = captures.some((capture) => capture.keyWait === true) ? " The C64 waited for a key at READY. or at an INPUT statement, so the load ended or did not start." : "";
      const reason = `No capture has a segment: the program changed no block of RAM from ${formatC64Address(FIRST_SEGMENT_ADDRESS)} on.${waits}`;
      return { output: { loaded: false, reason, captures, ...(saved.length === 0 ? {} : { saved }) }, failed: true };
    }
    return { output: { loaded: true, captures, ...(saved.length === 0 ? {} : { saved }) }, failed: false };
  } finally {
    await client.close();
  }
}
