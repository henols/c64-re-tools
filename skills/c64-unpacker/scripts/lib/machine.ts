// The machine state that a capture writes: RAM, the CPU port, pages
// 0-3, the chip registers read without side effects, and the vectors. The
// capture and loads commands of the unpacker share it.

import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { type AddressRange, formatC64Address, hexWord, prgOf, spriteData, spritePointer, vicScreenMemory } from "@henols/c64-core/c64.ts";
import { resetToReady } from "@henols/vice-mcp/host-client/entry-state.ts";
import { writeRefusal, writeReported, type Written } from "@henols/vice-mcp/host-client/transfer.ts";
import { isRefusal } from "@henols/c64-core/errors.ts";
import { MAX_WATCH_SIZE, WireFailure } from "@henols/vice-mcp/host-client/tools.ts";
import { lastOpcode, readMemoryInParts, type ViceSessionClient } from "@henols/vice-mcp/host-client/vice-session.ts";
import { startScreenRanges } from "#src/knowledge/read.ts";
import { sha256 } from "#src/knowledge/text.ts";
import { isStore } from "@henols/c64-core/opcodes.ts";
import { projectRelative, projectRoot, resolveProjectPath } from "@henols/c64-core/project.ts";

type Registers = Awaited<ReturnType<ViceSessionClient["registersGet"]>>;

/** The I/O areas of the entry state, read without side effects. The colour RAM is the colours of the screen: a start screen of a captured stage uses them. */
const IO_AREAS = { vic: [0xd000, 0x2f], sid: [0xd400, 0x1d], cia1: [0xdc00, 0x10], cia2: [0xdd00, 0x10], colour: [0xd800, 1000] } as const;
/** The I/O areas of chips: what differsFrom compares. The colour RAM is the content of the screen, not the state of the machine. */
const CHIP_AREAS = ["vic", "sid", "cia1", "cia2"] as const;

/** What no register read of a CIA gives. */
export interface CiaHidden {
  latchA: number;
  latchB: number;
  interruptMask: number;
}

export interface MachineState {
  port: Buffer;
  pages: Buffer;
  io: Record<keyof typeof IO_AREAS, Buffer>;
  /** The timer latches and the interrupt mask of each CIA. */
  cia: { cia1: CiaHidden; cia2: CiaHidden };
  romVectors: Buffer;
}

/** The state the program finds at its entry: what a rebuild's loader must recreate. */
export async function machineState(client: ViceSessionClient): Promise<MachineState> {
  const port = Buffer.from((await client.memoryRead({ address: 0x0000, size: 2, space: "c64", view: "cpu" })).data, "hex");
  const pages = await readMemoryInParts(client, 0x0000, 0x400, "ram");
  const io = {} as Record<keyof typeof IO_AREAS, Buffer>;
  for (const [name, [address, size]] of Object.entries(IO_AREAS)) io[name as keyof typeof IO_AREAS] = Buffer.from((await client.ioRead(address, size)).data, "hex");
  // The colour RAM has 4 bits: a read gives other bits above them.
  io.colour = Buffer.from(io.colour.map((value) => value & 0x0f));
  const [cia1, cia2] = (await client.cia("both")).chips.map(({ latchA, latchB, interruptMask }) => ({ latchA, latchB, interruptMask }));
  const romVectors = Buffer.from((await client.memoryRead({ address: 0xfffa, size: 6, space: "c64", view: "cpu" })).data, "hex");
  return { port, pages, io, cia: { cia1: cia1!, cia2: cia2! }, romVectors };
}

/**
 * The RAM that the VIC-II shows in a machine state, from the VIC-II and CIA 2
 * of `io`: the screen, the bitmap in bitmap mode or else the charset when it
 * is RAM (startScreenRanges), and for each sprite that $d015 enables its
 * pointer at the end of the screen and its 64 data bytes in `memory`. The
 * VIC-II always reads RAM, also under the I/O area.
 */
export function vicRam(io: { vic: Uint8Array; cia2: Uint8Array }, memory: Uint8Array): AddressRange[] {
  const shown = vicScreenMemory(io.vic, io.cia2);
  const ranges = startScreenRanges(shown).map((part) => part.range);
  for (let sprite = 0; sprite < 8; sprite++) {
    if ((io.vic[0x15]! & (1 << sprite)) === 0) continue;
    const pointer = spritePointer(shown.screen, sprite);
    const data = spriteData(io.cia2, memory[pointer]!);
    ranges.push({ start: pointer, end: pointer }, { start: data, end: data + 63 });
  }
  return ranges;
}

/**
 * The program file that a capture ran, for its image.json: the path in the
 * project in one spelling, and the SHA-256 of `bytes`, the bytes that ran. A release of the
 * capture cites them, because git ignores the capture in local/. A file
 * outside the project gives undefined: then a release cites the image.json.
 */
export function capturedProgram(path: string, bytes: Uint8Array): { file: string; sha256: string } | undefined {
  let file: string;
  try {
    file = projectRelative(path);
  } catch {
    return undefined;
  }
  return { file, sha256: sha256(bytes) };
}

const word = (bytes: Buffer, offset: number) => formatC64Address(bytes[offset]! | (bytes[offset + 1]! << 8));

/** The KERNAL vectors in page 3, the hardware vectors in RAM, and the ROM's own. */
export function vectorsOf(state: MachineState, memory: Buffer) {
  return {
    irq: word(state.pages, 0x314),
    brk: word(state.pages, 0x316),
    nmi: word(state.pages, 0x318),
    ram: { nmi: word(memory, 0xfffa), reset: word(memory, 0xfffc), irq: word(memory, 0xfffe) },
    rom: { nmi: word(state.romVectors, 0), reset: word(state.romVectors, 2), irq: word(state.romVectors, 4) },
  };
}

/** The state of a clean machine at the READY prompt after a hard reset: what differsFromReset compares with. It resets the machine. */
export async function readyState(client: ViceSessionClient): Promise<MachineState> {
  await resetToReady(client);
  return machineState(client);
}

/** The bytes that differ from a clean machine: the CPU port, pages 0-3 from $0002, and the I/O areas. */
function differsFrom(state: MachineState, clean: MachineState): Array<{ address: string; entry: number; reset: number }> {
  const differs: Array<{ address: string; entry: number; reset: number }> = [];
  const compare = (base: number, entry: Buffer, reset: Buffer) => entry.forEach((value, offset) => value !== reset[offset] && differs.push({ address: formatC64Address(base + offset), entry: value, reset: reset[offset]! }));
  compare(0x0000, state.port, clean.port);
  compare(0x0002, state.pages.subarray(2), clean.pages.subarray(2));
  for (const name of CHIP_AREAS) compare(IO_AREAS[name][0], state.io[name], clean.io[name]);
  return differs;
}

/**
 * entry_state.json, the one writer of capture and loads: the state at the
 * entry, and what differs from `clean` (readyState). Gives the file and the
 * count of differing bytes.
 */
export function entryStateFile(registers: Registers, state: MachineState, vectors: ReturnType<typeof vectorsOf>, clean: MachineState): { bytes: Buffer; differsFromReset: number } {
  const differs = differsFrom(state, clean);
  return { bytes: json(entryState(registers, state, vectors, differs)), differsFromReset: differs.length };
}

/** The content of entry_state.json. */
function entryState(registers: Registers, state: MachineState, vectors: ReturnType<typeof vectorsOf>, differsFromReset: Array<{ address: string; entry: number; reset: number }>) {
  return {
    registers: { pc: formatC64Address(registers.pc), a: registers.a, x: registers.x, y: registers.y, sp: registers.sp, flags: registers.flags },
    cpuPort: { $00: state.port[0], $01: state.port[1] },
    pages: Object.fromEntries([0, 1, 2, 3].map((page) => [formatC64Address(page << 8), state.pages.subarray(page << 8, (page + 1) << 8).toString("hex")])),
    io: Object.fromEntries(Object.entries(IO_AREAS).map(([name, [address]]) => [name, { from: formatC64Address(address), bytes: state.io[name as keyof typeof IO_AREAS].toString("hex") }])),
    // The CIA latches and interrupt masks: write-only on the chip, so the I/O bytes do not hold them.
    cia: state.cia,
    vectors,
    differsFromReset,
  };
}

/** The names of the files that a capture writes for its content: a PRG for each segment, and the drive RAM. */
const CAPTURE_FILE = /^(?:segment-[0-9a-f]{4}-[0-9a-f]{4}\.prg|drive8\.prg)$/;

/**
 * Removes from the capture folder `folder` (a project path) each file that an
 * earlier capture wrote and this capture did not: a segment PRG of another
 * range, or the drive RAM. image.json lists only the files of this capture.
 * Every other file stays. Gives the removed files as project paths.
 */
export function removeStaleFiles(folder: string, written: readonly string[]): string[] {
  const path = resolveProjectPath(folder, projectRoot());
  const removed: string[] = [];
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    // A symbolic link is not a file of a capture: it stays.
    if (!entry.isFile() || !CAPTURE_FILE.test(entry.name) || written.includes(entry.name)) continue;
    const file = `${folder}/${entry.name}`;
    try {
      rmSync(join(path, entry.name));
    } catch (error) {
      throw writeRefusal(error, file, "--out") ?? error;
    }
    removed.push(file);
  }
  return removed.sort();
}

const json = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);

/**
 * Writes a capture into `folder` (a project path): image.bin with all of
 * `memory`, a PRG for each segment, the other files, image.json (`image` of
 * the names of the segment PRGs) and entry_state.json. Then removes the files
 * of an earlier capture there that this one did not write. Gives the written
 * files, the names of the segment PRGs and the removed files.
 */
export function writeCapture(
  folder: string,
  memory: Buffer,
  segments: readonly AddressRange[],
  other: ReadonlyArray<{ name: string; bytes: Uint8Array }>,
  image: (files: string[]) => Record<string, unknown>,
  entryState: Buffer,
): { written: Written[]; files: string[]; removed: string[] } {
  const written: Written[] = [];
  const write = (name: string, bytes: Uint8Array) => written.push(writeReported(`${folder}/${name}`, bytes, { what: "--out" }));
  write("image.bin", memory);
  const files = segments.map((segment) => {
    const name = `segment-${hexWord(segment.start)}-${hexWord(segment.end)}.prg`;
    write(name, prgOf(segment.start, memory.subarray(segment.start, segment.end + 1)));
    return name;
  });
  for (const file of other) write(file.name, file.bytes);
  write("image.json", json(image(files)));
  write("entry_state.json", entryState);
  // A capture again into the folder: the files of the earlier capture that image.json no longer lists go.
  const removed = removeStaleFiles(folder, [...files, ...other.map((file) => file.name)]);
  return { written, files, removed };
}

/**
 * The CPU reads the RAM under the I/O area when bits 0 and 1 of $01 (LORAM and HIRAM) are clear; else a read there gives
 * an I/O register or the character ROM. As the condition of a watchpoint, the emulator tests it at each read, so the
 * reads of I/O registers (a raster wait, an interrupt acknowledge) do not stop the run.
 */
const RAM_UNDER_IO = { kind: "memory", address: 0x0001, operator: "eq", value: 0, mask: 0x03, space: "c64", view: "cpu" } as const;
/** The most stops at a store that the RAM check runs on after: a guard, as the emulator gives the dummy read of a store to a watchpoint only on request. */
const MAX_STORE_STOPS = 256;
/** The RAM check runs in parts of this many frames, and ends when its time is over between two parts. */
const CHECK_PART_FRAMES = 25;
/** The most time of the RAM check. A condition on each read of the watched I/O area makes the emulator slower. */
export const MAX_CHECK_MS = 30_000;
const ENTRY_SNAPSHOT = "capture-entry";

/**
 * Runs `work` from where the machine is, and then puts the machine back there, also when `work` fails. The snapshot is
 * removed also when the restore fails. The first failure is thrown: of `work`, with a failed restore named in it, else
 * of the restore, else of the remove.
 */
export async function fromHere<T>(client: Pick<ViceSessionClient, "snapshot">, work: () => Promise<T>): Promise<T> {
  await client.snapshot({ action: "save", name: ENTRY_SNAPSHOT });
  const attempt = async <U>(run: () => Promise<U>): Promise<{ value: U } | { error: unknown }> => {
    try {
      return { value: await run() };
    } catch (error) {
      return { error };
    }
  };
  const done = await attempt(work);
  const restored = await attempt(() => client.snapshot({ action: "restore", name: ENTRY_SNAPSHOT }));
  const removed = await attempt(() => client.snapshot({ action: "remove", name: ENTRY_SNAPSHOT }));
  if ("error" in done) {
    if (!("error" in restored)) throw done.error;
    // The failed restore is in the error of the work, also when the work threw no Error.
    const error = done.error instanceof Error ? done.error : new Error(String(done.error));
    const why = restored.error instanceof Error ? restored.error.message : String(restored.error);
    error.message = `${error.message.replace(/\.?$/, ".")} The machine did not go back to the snapshot: ${why}`;
    throw error;
  }
  if ("error" in restored) throw restored.error;
  if ("error" in removed) throw removed.error;
  return done.value;
}

/**
 * Runs the program on from where it is for `frames` frames, with read watchpoints that stop only at a read of the RAM
 * under the I/O area, and gives the ranges that the program read there as RAM. The memory map gives each of these
 * reads as an I/O read. The first read of a range removes the watchpoints of the range, so the run stops at most once
 * for each range. A stop comes after the instruction that made the access: an indexed store reads its address before
 * it writes it, and that read is no read of the program, so the run goes on. A check that ends before its frames (after
 * MAX_STORE_STOPS such stops, a JAM, another stop, a frame that the emulator did not give in time, or after `limitMs`)
 * gives the ranges without a read as `undecided`, not unread: the check never fails the capture. The machine then goes back to where it was.
 */
export async function readAsRam<T extends AddressRange>(
  client: Pick<ViceSessionClient, "snapshot" | "watchpoint" | "observe" | "execution" | "cpuHistory">,
  ranges: readonly T[],
  frames: number,
  limitMs = MAX_CHECK_MS,
): Promise<{ read: T[]; undecided: T[] }> {
  // The watchpoint ids of each range: a watchpoint covers at most MAX_WATCH_SIZE bytes.
  const points = new Map<number, number>();
  const read = new Set<number>();
  // Only a check that ran all its frames, or found a read in each range, tells which ranges the program did not read.
  let complete = false;
  await fromHere(client, async () => {
    try {
      for (const [index, range] of ranges.entries()) {
        for (let address = range.start; address <= range.end; address += MAX_WATCH_SIZE) {
          const size = Math.min(MAX_WATCH_SIZE, range.end - address + 1);
          points.set((await client.watchpoint({ action: "add", address, size, access: "read", space: "c64", condition: RAM_UNDER_IO })).id, index);
        }
      }
      // The frames end at the raster position where the check starts, after a stop too.
      const { timing } = await client.observe({ timing: true });
      if (timing === undefined) throw new WireFailure("operation-failed", "the emulator gave no raster position");
      const anchor = { line: timing.rasterLine, cycle: timing.rasterCycle };
      let left = frames;
      let storeStops = 0;
      const deadline = Date.now() + limitMs;
      for (;;) {
        if (left <= 0 || read.size === ranges.length) {
          complete = true;
          break;
        }
        if (Date.now() >= deadline) break;
        const count = Math.min(left, CHECK_PART_FRAMES);
        const run = await client.execution({ action: "advance-frames", count, space: "c64", anchor });
        // "frames": the frames of the part ran. A stop in its last frame still counts.
        if (run.stopReason === "frames") {
          left -= count;
          continue;
        }
        left -= run.advancedFrames ?? 0;
        const index = run.pointId === undefined ? undefined : points.get(run.pointId);
        if (run.stopReason !== "watchpoint" || index === undefined) break;
        const opcode = await lastOpcode(client);
        if (opcode !== undefined && isStore(opcode)) {
          if (++storeStops > MAX_STORE_STOPS) break;
          continue;
        }
        read.add(index);
        for (const [id, of] of [...points]) {
          if (of !== index) continue;
          await client.watchpoint({ action: "remove", id });
          points.delete(id);
        }
      }
    } catch (error) {
      // A refusal (a point or a condition that the emulator does not take, a frame that does not come in time) ends the
      // check with the unread ranges undecided, and the capture goes on. A lost session fails.
      if (!isRefusal(error) || error.code === "machine-unavailable") throw error;
    } finally {
      for (const id of points.keys()) await client.watchpoint({ action: "remove", id }).catch((error: unknown) => {
        if (!isRefusal(error) || error.code === "machine-unavailable") throw error;
      });
    }
  });
  return { read: ranges.filter((_, index) => read.has(index)), undecided: complete ? [] : ranges.filter((_, index) => !read.has(index)) };
}
