// The stage rule of the c64-unpacker script. The memory map keeps
// no order: a written and executed byte can be code that ran first and was
// written over later, as a decruncher does to its own start code. So a stage
// starts only where the CPU executes an opcode byte that the current stage
// wrote before the CPU got there. Code that the stage executed before it wrote
// it is the stage's own code: it stops the run once, and then a write watch
// over it arms it again. Written code that the stage calls, and that returns
// to the stage, is the stage's own code too: a packer hands off by JMP,
// RTS or RTI and never runs its own code again.

import { type AddressRange, COVERAGE, inRanges, rangesOverlap, subtract } from "@henols/c64-core/c64.ts";
import { IO_RAM, writtenBlocks } from "@henols/vice-mcp/host-client/coverage.ts";

const contains = (range: AddressRange, address: number) => address >= range.start && address <= range.end;

/** The flags of two maps from $0000 in one. */
export function mergeMaps(into: Uint8Array, from: Uint8Array): void {
  for (let address = 0; address < into.length; address++) into[address]! |= from[address]!;
}

/**
 * The written blocks of at least `minimum` bytes in which a chunk executed
 * code that can start a stage: every executed address except own code that
 * the stage has not written.
 */
export function stageCandidates(stage: Uint8Array, chunk: Uint8Array, own: ReadonlySet<number>, minimum: number, called: readonly AddressRange[] = []): AddressRange[] {
  const combined = Uint8Array.from(stage);
  mergeMaps(combined, chunk);
  return writtenBlocks(combined, minimum).filter((block) => {
    for (let address = block.start; address <= block.end; address++) {
      if ((chunk[address]! & COVERAGE.ramExecute) === 0) continue;
      if (inRanges(called, address)) continue;
      if (own.has(address) && (combined[address]! & COVERAGE.ramWrite) === 0) continue;
      return true;
    }
    return false;
  });
}

/**
 * The points of a run over the candidate blocks: exec breakpoints over all of
 * them except own code that is not written yet, and write watches over that
 * own code.
 */
export function stagePoints(blocks: readonly AddressRange[], own: ReadonlySet<number>, written: (address: number) => boolean, called: readonly AddressRange[] = []): { exec: AddressRange[]; watch: AddressRange[] } {
  const exec: AddressRange[] = [];
  const watch: AddressRange[] = [];
  const add = (list: AddressRange[], address: number) => {
    const last = list[list.length - 1];
    if (last !== undefined && last.end === address - 1) last.end = address;
    else list.push({ start: address, end: address });
  };
  for (const block of blocks) {
    for (let address = block.start; address <= block.end; address++) {
      if (inRanges(called, address)) continue;
      if (own.has(address) && !written(address)) add(watch, address);
      else add(exec, address);
    }
  }
  return { exec, watch };
}

/**
 * Where a call returns to the stage: the return address on top of the
 * stack, when a JSR that the stage executed pushed it. `stack` is page 1.
 * Returns the address of the instruction after that JSR.
 */
export function callReturn(stack: Uint8Array, sp: number, byteAt: (address: number) => number, executed: (address: number) => boolean): number | undefined {
  const pushed = stack[(sp + 1) & 0xff]! | (stack[(sp + 2) & 0xff]! << 8);
  const jsr = (pushed - 2) & 0xffff;
  if (byteAt(jsr) !== 0x20 || !executed(jsr)) return undefined;
  return (pushed + 1) & 0xffff;
}

/**
 * The code that ran in a block: its executed opcode bytes with the two bytes
 * after each, which can be operands, joined and cut at the block's end.
 */
export function executedIn(map: Uint8Array, block: AddressRange): AddressRange[] {
  const ranges: AddressRange[] = [];
  for (let address = block.start; address <= block.end; address++) {
    if ((map[address]! & COVERAGE.ramExecute) === 0) continue;
    const end = Math.min(block.end, address + 2);
    const last = ranges[ranges.length - 1];
    if (last !== undefined && address <= last.end + 1) last.end = Math.max(last.end, end);
    else ranges.push({ start: address, end });
  }
  return ranges;
}

/** Pages 0-3 ($0000-$03ff) are in entry_state.json: a written block that is all in them is no segment. */
export const FIRST_SEGMENT_ADDRESS = 0x0400;

/**
 * The RAM that a program used after its entry, from the coverage map of a
 * run from the entry: the RAM that it executed, and the RAM that it read and
 * did not write. The map keeps no order, so a read of RAM that the run also
 * wrote can be a read of the program's own value, not of a captured byte. In
 * the I/O area, the map gives each access as an I/O access: an execution
 * there is RAM code, but a read can be a chip register.
 */
export function usedAfterEntry(map: Uint8Array): (address: number) => boolean {
  return (address) => {
    const flags = map[address]!;
    if (address >= IO_RAM.start && address <= IO_RAM.end) return (flags & (COVERAGE.ramExecute | COVERAGE.ioExecute)) !== 0;
    return (flags & COVERAGE.ramExecute) !== 0 || ((flags & COVERAGE.ramRead) !== 0 && (flags & COVERAGE.ramWrite) === 0);
  };
}

type Stages = ReadonlyArray<{ entry: number; wrote: readonly AddressRange[] }>;
type WrittenBlock = AddressRange & { writtenBy: number };
type DroppedRange = WrittenBlock & { stageEntry: number };

/** 0 below the I/O area, 1 in it, 2 above it. */
const ioSide = (address: number) => (address < IO_RAM.start ? 0 : address <= IO_RAM.end ? 1 : 2);

/** A range cut at the bounds of the I/O area: the RAM there that a stage changed never joins the blocks on its two sides. */
function cutAtIoArea(range: AddressRange): AddressRange[] {
  if (!rangesOverlap(range, IO_RAM)) return [range];
  const inside = { start: Math.max(range.start, IO_RAM.start), end: Math.min(range.end, IO_RAM.end) };
  return [...subtract(range, [IO_RAM]), inside].sort((a, b) => a.start - b.start);
}

/**
 * The blocks that the stages wrote, each cut at the bounds of the I/O area,
 * with the leftover rule. A block is a leftover when it holds the entry of an
 * intermediate stage that started after the block's writer, and no write from
 * that stage on replaced the code at that entry. Code that a stage ran before
 * a later stage wrote over it never drops a block, and the block that holds
 * the capture entry is never a leftover. A block that an intermediate stage
 * wrote inside a leftover, for example a variable of the loader, is a leftover
 * too. `stageEntry` of a leftover is the entry of the later stage that makes
 * it one.
 */
function stageBlocks(stages: Stages, entry: number): Array<WrittenBlock & { stageEntry?: number }> {
  const last = stages.length - 1;
  const replaced = (from: number, address: number) => stages.slice(from).some((stage) => inRanges(stage.wrote, address));
  const laterEntry = (block: WrittenBlock) =>
    contains(block, entry) ? undefined : stages.find((stage, index) => index > block.writtenBy && index < last && contains(block, stage.entry) && !replaced(index, stage.entry))?.entry;
  const written = stages.flatMap((stage, index) => stage.wrote.flatMap(cutAtIoArea).map((range) => ({ start: range.start, end: range.end, writtenBy: index })));
  const leftovers = written.flatMap((block) => {
    const at = laterEntry(block);
    return at === undefined ? [] : [{ ...block, at }];
  });
  const inLeftover = (block: WrittenBlock) =>
    block.writtenBy < last && !contains(block, entry) ? leftovers.find((left) => block.start >= left.start && block.end <= left.end)?.at : undefined;
  return written.map((block) => {
    const at = laterEntry(block) ?? inLeftover(block);
    return at === undefined ? block : { ...block, stageEntry: at };
  });
}

/**
 * The segments of a capture: the blocks that the stages wrote, without loader
 * leftovers (stageBlocks) and without blocks that are all in pages 0-3
 * (the entry state holds them), joined into ranges that do not overlap or
 * touch. A join never goes past a bound of the I/O area, so the RAM there is
 * a segment of its own. The filter comes before the join: a join first would drop the
 * program with a leftover. `used` tells the addresses that the program used
 * after its entry: a part of a leftover that no later stage wrote is a segment
 * when the program used an address in it, as a stage can copy code of the
 * program into a leftover. `writtenBy` is the last stage that wrote into the
 * range. When no written block holds the entry, the code there is as the
 * program loaded it: `loaded`, the range of the PRG, is then a segment too
 * (`loaded: true`), joined with the blocks that it overlaps or touches.
 */
export function captureSegments(
  stages: Stages,
  entry: number,
  options: { loaded?: AddressRange; used?: (address: number) => boolean } = {},
): Array<AddressRange & ({ writtenBy: number } | { loaded: true })> {
  const { loaded, used } = options;
  const written = stageBlocks(stages, entry);
  const dropped = (block: { stageEntry?: number }) => block.stageEntry !== undefined;
  const usedLeftovers = used === undefined ? [] : usedParts(written.filter(dropped), lastWriters(stages), used);
  const blocks = [...written.filter((block) => !dropped(block)), ...usedLeftovers]
    .filter((block) => block.end >= FIRST_SEGMENT_ADDRESS || contains(block, entry))
    .sort((a, b) => a.start - b.start);
  const segments: Array<AddressRange & { writtenBy: number }> = [];
  for (const block of blocks) {
    const previous = segments[segments.length - 1];
    if (previous !== undefined && block.start <= previous.end + 1 && ioSide(block.start) === ioSide(previous.end)) {
      previous.end = Math.max(previous.end, block.end);
      previous.writtenBy = Math.max(previous.writtenBy, block.writtenBy);
    } else segments.push({ ...block });
  }
  if (loaded === undefined || !contains(loaded, entry) || segments.some((segment) => contains(segment, entry))) return segments;
  const joined = { start: loaded.start, end: loaded.end, loaded: true as const };
  const apart = segments.filter((segment) => {
    if (segment.end + 1 < joined.start || segment.start > joined.end + 1) return true;
    // A segment that only touches the PRG joins it as a block joins a block: never across a bound of the I/O area.
    if (segment.start === joined.end + 1 && ioSide(segment.start) !== ioSide(joined.end)) return true;
    if (segment.end + 1 === joined.start && ioSide(segment.end) !== ioSide(joined.start)) return true;
    joined.start = Math.min(joined.start, segment.start);
    joined.end = Math.max(joined.end, segment.end);
    return false;
  });
  // A join over a bound of the I/O area is cut there: the RAM under it stays a segment of its own.
  return [...apart, ...cutAtIoArea(joined).map((piece) => ({ ...piece, loaded: true as const }))].sort((a, b) => a.start - b.start);
}

/**
 * What a capture drops: the parts from FIRST_SEGMENT_ADDRESS on of the
 * leftover blocks (stageBlocks) that no range of `kept`, the segments and
 * the excluded ranges, holds. `writtenBy` is the stage that wrote the block,
 * and `stageEntry` the entry of the later stage that makes it a leftover. A
 * byte in the blocks of more than one stage is given once, with the last
 * stage that wrote it, as `writtenBy` of a segment.
 */
export function droppedRanges(stages: Stages, entry: number, kept: readonly AddressRange[]): DroppedRange[] {
  const parts: DroppedRange[] = [];
  const given: AddressRange[] = [];
  for (const block of stageBlocks(stages, entry).sort((a, b) => b.writtenBy - a.writtenBy)) {
    if (block.stageEntry === undefined || block.end < FIRST_SEGMENT_ADDRESS) continue;
    const range = { start: Math.max(block.start, FIRST_SEGMENT_ADDRESS), end: block.end };
    for (const piece of subtract(range, [...kept, ...given])) parts.push({ ...piece, writtenBy: block.writtenBy, stageEntry: block.stageEntry });
    given.push(range);
  }
  return parts.sort((a, b) => a.start - b.start);
}

/**
 * The parts of the segments in the RAM under the I/O area in which the
 * program executed no code after its entry, without `shown`, the RAM that
 * the VIC-II shows (vicRam). The map gives a read there as an I/O read, so
 * only code that ran shows that the program uses that RAM. The VIC-II reads
 * the RAM there, so a screen there is in use.
 */
export function notExecutedUnderIo<T extends AddressRange>(segments: readonly T[], used: (address: number) => boolean, shown: readonly AddressRange[]): T[] {
  const notExecuted = segments.filter((segment) => {
    if (ioSide(segment.start) !== 1 || ioSide(segment.end) !== 1) return false;
    for (let address = segment.start; address <= segment.end; address++) if (used(address)) return false;
    return true;
  });
  return withoutRanges(notExecuted, shown);
}

/** For each address, the last stage that wrote it, or -1. */
function lastWriters(stages: ReadonlyArray<{ wrote: readonly AddressRange[] }>): Int8Array {
  const writers = new Int8Array(0x10000).fill(-1);
  stages.forEach((stage, index) => {
    for (const range of stage.wrote) writers.fill(index, range.start, range.end + 1);
  });
  return writers;
}

/** The parts of the blocks that hold the bytes of their writer, each when the program used an address in it. */
function usedParts(blocks: ReadonlyArray<AddressRange & { writtenBy: number }>, writers: Int8Array, used: (address: number) => boolean): Array<AddressRange & { writtenBy: number }> {
  const parts: Array<AddressRange & { writtenBy: number; used: boolean }> = [];
  for (const block of blocks) {
    let part: (AddressRange & { writtenBy: number; used: boolean }) | undefined;
    for (let address = block.start; address <= block.end; address++) {
      if (writers[address] !== block.writtenBy) {
        part = undefined;
        continue;
      }
      if (part === undefined) parts.push((part = { start: address, end: address, writtenBy: block.writtenBy, used: false }));
      part.end = address;
      part.used ||= used(address);
    }
  }
  return parts.filter((part) => part.used).map(({ start, end, writtenBy }) => ({ start, end, writtenBy }));
}

/** The segments without the bytes of `holes`: a segment that a hole cuts gives its parts, each with the fields of the segment. */
export function withoutRanges<T extends AddressRange>(segments: readonly T[], holes: readonly AddressRange[]): T[] {
  return segments.flatMap((segment) => subtract(segment, holes).map((piece) => ({ ...segment, ...piece })));
}
