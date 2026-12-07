// The c1541 adapter. c1541 does all image access: it recognises the
// image, reports free blocks and the BAM, follows sector chains and writes raw
// blocks. File names never go to c1541: its name arguments and its directory
// listing change letter case, so the adapter reads the raw header and
// directory blocks and matches names by their exact PETSCII bytes.
//
// c1541 exits 0 after most errors, so success is decided from its output and
// from the output files it was asked to write.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { petsciiNameToText, textToPetsciiName } from "@henols/c64-core/c64.ts";
import { WireFailure } from "@henols/c64-core/protocol/messages.ts";
import { CBM_FILE_TYPES, MAX_DISK_SECTORS, type C1541Params, type C1541Result, type CbmFileType, type DiskFile, type DiskSector } from "@henols/c64-core/protocol/tools.ts";
import { Workspace } from "@henols/c64-core/native/staging.ts";
import { C1541, findTool } from "@henols/c64-core/native/tools.ts";
import { requireMinimumVersion } from "./version.ts";
import { runToolOrFail, type ToolContext } from "@henols/c64-core/native/run.ts";

const TIMEOUT_MS = 30_000;
const BLOCK_BYTES = 256;
/** The sector chains of the files that c1541 follows at the same time, each in its own c1541 run. */
const CHAINS_AT_ONCE = 4;
/** Block reads in one c1541 call, so that its command line stays far below the Windows limit of 32767 characters. */
export const READS_PER_CALL = 256;

/** Where a drive format keeps its header block and the header's fields. */
interface Layout {
  header: DiskSector;
  name: number;
  id: number;
  dos: number;
}

const LAYOUTS: Record<string, Layout> = {
  "1541": { header: { track: 18, sector: 0 }, name: 0x90, id: 0xa2, dos: 0xa5 },
  "1571": { header: { track: 18, sector: 0 }, name: 0x90, id: 0xa2, dos: 0xa5 },
  "1581": { header: { track: 40, sector: 0 }, name: 0x04, id: 0x16, dos: 0x19 },
};

/** Used sectors of the format outside the header and directory chain: the 1571 BAM track 53, the two 1581 BAM blocks. */
const RESERVED: Record<string, DiskSector[]> = {
  "1541": [],
  "1571": Array.from({ length: 19 }, (_, sector) => ({ track: 53, sector })),
  "1581": [
    { track: 40, sector: 1 },
    { track: 40, sector: 2 },
  ],
};

export interface DiskEntry extends DiskFile {
  /** The name's PETSCII bytes, up to the first shifted space ($a0). */
  nameBytes: Uint8Array;
  startTrack: number;
  startSector: number;
  /** REL only: the first side sector. */
  sideStart?: DiskSector;
}

const damaged = (message: string) => new WireFailure("media-error", `The disk image is damaged: ${message}`);

/** The drive format and track count from c1541's info command. */
export function parseInfo(output: string): { format: string; tracks: number } {
  const format = /^disk format\s*:\s*(\S+)/m.exec(output);
  const tracks = /^track count\s*:\s*(\d+)/m.exec(output);
  if (format === null || tracks === null) {
    throw new WireFailure("media-error", "c1541 does not recognise the disk image. Check that the file is a complete disk image of the given type.");
  }
  return { format: format[1]!, tracks: Number(tracks[1]) };
}

export function parseFreeBlocks(output: string): number {
  const match = /^(\d+) blocks free\.$/m.exec(output);
  if (match === null) throw new WireFailure("operation-failed", "c1541 did not report the free blocks of the disk.");
  return Number(match[1]);
}

/** A sector chain as c1541's chain command prints it: "(17, 1) -> (17,11) -> 207". */
export function parseChain(output: string, start: DiskSector): DiskSector[] {
  const where = `the sector chain from track ${start.track} sector ${start.sector}`;
  if (/cyclic reference found/.test(output)) throw damaged(`${where} loops.`);
  const line = /^\(\s*\d+,\s*\d+\).*$/m.exec(output)?.[0];
  if (line === undefined) throw damaged(`${where} cannot be read.`);
  const parts = line.split(" -> ");
  const end = parts.pop()!;
  if (!/^\d+$/.test(end.trim())) throw damaged(`${where} leaves the disk.`);
  return parts.map((part) => {
    const match = /^\(\s*(\d+),\s*(\d+)\)$/.exec(part.trim());
    if (match === null) throw new WireFailure("operation-failed", "c1541 printed a sector chain in an unknown form.");
    return { track: Number(match[1]), sector: Number(match[2]) };
  });
}

/** The BAM grid c1541 prints: one row per track, "*" for a used sector, "." for a free one. */
export function parseBam(output: string, tracks: number): Array<{ track: number; freeSectors: number[]; usedSectors: number[] }> {
  const rows: Array<{ track: number; freeSectors: number[]; usedSectors: number[] }> = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+([.*]{1,8}(?: [.*]{1,8})*)\s*$/.exec(line);
    if (match === null) continue;
    const row = { track: Number(match[1]), freeSectors: [] as number[], usedSectors: [] as number[] };
    [...match[2]!.replace(/ /g, "")].forEach((mark, sector) => (mark === "*" ? row.usedSectors : row.freeSectors).push(sector));
    rows.push(row);
  }
  const complete = rows.length === tracks && rows.every((row, index) => row.track === index + 1);
  if (!complete) throw new WireFailure("operation-failed", `c1541 printed a BAM that does not cover the ${tracks} tracks of the disk.`);
  return rows;
}

/** The bytes of a name field up to the first shifted space ($a0). */
function nameField(block: Buffer, offset: number, length: number): Uint8Array {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0xa0);
  return Uint8Array.from(end < 0 ? field : field.subarray(0, end));
}

function fileType(typeByte: number): CbmFileType {
  return CBM_FILE_TYPES[typeByte & 0x07] ?? "unknown";
}

/** The disk header and the directory entries, from the raw header block and the directory blocks after it. */
export function parseDirectory(blocks: Buffer[], layout: Layout): { diskName: string; diskId: string; dosType: string; entries: DiskEntry[] } {
  const [header, ...directory] = blocks;
  if (header === undefined) throw new WireFailure("operation-failed", "c1541 returned no header block.");
  const entries: DiskEntry[] = [];
  for (const block of directory) {
    for (let offset = 0; offset < BLOCK_BYTES; offset += 32) {
      const typeByte = block.readUInt8(offset + 2);
      // Type 0 is an empty or scratched slot; the DOS lists no file there.
      if (typeByte === 0) continue;
      const nameBytes = nameField(block, offset + 5, 16);
      const entry: DiskEntry = {
        name: petsciiNameToText(nameBytes),
        nameBytes,
        type: fileType(typeByte),
        blocks: block.readUInt16LE(offset + 30),
        closed: (typeByte & 0x80) !== 0,
        locked: (typeByte & 0x40) !== 0,
        startTrack: block.readUInt8(offset + 3),
        startSector: block.readUInt8(offset + 4),
      };
      const side = { track: block.readUInt8(offset + 0x15), sector: block.readUInt8(offset + 0x16) };
      if (entry.type === "rel" && side.track !== 0) entry.sideStart = side;
      entries.push(entry);
    }
  }
  return {
    diskName: petsciiNameToText(nameField(header, layout.name, 16)),
    diskId: petsciiNameToText(header.subarray(layout.id, layout.id + 2)),
    dosType: petsciiNameToText(header.subarray(layout.dos, layout.dos + 2)),
    entries,
  };
}

/** A file's data from its blocks in chain order: 254 bytes per block, the last block up to its end index. */
export function fileData(blocks: Buffer[], chain: DiskSector[]): Buffer {
  const parts: Buffer[] = [];
  blocks.forEach((block, index) => {
    const next = chain[index + 1];
    if (next === undefined) {
      if (block[0] !== 0) throw new WireFailure("operation-failed", "c1541 returned a last file block that links further.");
      parts.push(block.subarray(2, Math.max(2, block.readUInt8(1) + 1)));
    } else {
      if (block[0] !== next.track || block[1] !== next.sector) throw new WireFailure("operation-failed", "c1541 returned file blocks that do not match the sector chain.");
      parts.push(block.subarray(2));
    }
  });
  return Buffer.concat(parts);
}

/** The used sectors of the BAM that are not in `referenced`, in track and sector order. */
export function unreferencedSectors(tracks: ReadonlyArray<{ track: number; usedSectors: number[] }>, referenced: Iterable<DiskSector>): DiskSector[] {
  const known = new Set<string>();
  for (const at of referenced) known.add(`${at.track}/${at.sector}`);
  return tracks.flatMap(({ track, usedSectors }) => usedSectors.filter((sector) => !known.has(`${track}/${sector}`)).map((sector) => ({ track, sector })));
}

/**
 * The sectors of a sectors request: the given ones in their order, then the
 * unreferenced ones. Refuses a sector that the disk does not have (the BAM
 * shows each sector of each track) and more than MAX_DISK_SECTORS sectors.
 */
export function sectorsToRead(given: readonly DiskSector[], unreferenced: readonly DiskSector[], tracks: ReadonlyArray<{ track: number; freeSectors: number[]; usedSectors: number[] }>): DiskSector[] {
  const sectors = [...given, ...unreferenced];
  for (const at of sectors) {
    const row = tracks[at.track - 1];
    if (row === undefined || at.sector >= row.freeSectors.length + row.usedSectors.length) {
      throw new WireFailure("invalid-input", `The disk has no track ${at.track} sector ${at.sector}. Give a track and a sector that the BAM shows.`);
    }
  }
  if (sectors.length > MAX_DISK_SECTORS) throw new WireFailure("limit-exceeded", `The request reads ${sectors.length} sectors, and one request reads at most ${MAX_DISK_SECTORS}. Give fewer sectors.`);
  return sectors;
}

const toFile = (entry: DiskEntry): DiskFile => ({ name: entry.name, type: entry.type, blocks: entry.blocks, closed: entry.closed, locked: entry.locked });

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index]);

/** Runs c1541 commands on the staged image and returns all its output. */
export class C1541Session {
  readonly #executable: string;
  readonly #workspace: Workspace;
  readonly #image: string;
  readonly #context: ToolContext;
  #reads = 0;

  constructor(executable: string, workspace: Workspace, image: string, context: ToolContext) {
    this.#executable = executable;
    this.#workspace = workspace;
    this.#image = image;
    this.#context = context;
  }

  async run(commands: string[]): Promise<string> {
    const run = await runToolOrFail(
      "c1541",
      "The disk inspection",
      {
        argv: [this.#executable, "-attach", this.#image, ...commands],
        cwd: this.#workspace.root,
        timeoutMs: TIMEOUT_MS,
        truncated: "c1541 printed more output than the host accepts.",
      },
      this.#context,
    );
    return `${run.stdout}\n${run.stderr}`;
  }

  async chain(start: DiskSector): Promise<DiskSector[]> {
    return parseChain(await this.run(["-chain", String(start.track), String(start.sector)]), start);
  }

  /** Raw blocks, in the given order, through c1541's block read: at most READS_PER_CALL blocks in each c1541 call. */
  async blocks(sectors: DiskSector[]): Promise<Buffer[]> {
    const blocks: Buffer[] = [];
    for (let first = 0; first < sectors.length; first += READS_PER_CALL) {
      blocks.push(...(await this.#readBlocks(sectors.slice(first, first + READS_PER_CALL))));
    }
    return blocks;
  }

  async #readBlocks(sectors: DiskSector[]): Promise<Buffer[]> {
    const directory = `blocks-${this.#reads++}`;
    const full = this.#workspace.directory(directory);
    const reads = sectors.map((at, index) => ({ at, file: `${index}.bin` }));
    const output = await this.run(reads.flatMap(({ at, file }) => ["-bread", join(directory, file), String(at.track), String(at.sector)]));
    return reads.map(({ at, file }) => {
      const path = join(full, file);
      const block = existsSync(path) ? readFileSync(path) : undefined;
      if (block?.length === BLOCK_BYTES) return block;
      if (/cannot read track|out of bounds/.test(output)) throw damaged(`track ${at.track} sector ${at.sector} cannot be read.`);
      throw new WireFailure("operation-failed", `c1541 did not write track ${at.track} sector ${at.sector}.`);
    });
  }
}

export async function inspect(params: C1541Params, image: Buffer, context: ToolContext): Promise<{ result: C1541Result; attachments?: Buffer[] }> {
  const executable = findTool(C1541, context.env);
  await requireMinimumVersion(C1541, executable, context);
  const workspace = Workspace.create(context.supervisor);
  try {
    const file = `image.${params.imageType}`;
    workspace.materialize("input", [{ path: file, size: image.length }], [image]);
    const c1541 = new C1541Session(executable, workspace, `input/${file}`, context);
    const overview = await c1541.run(["-info", "-dir"]);
    const info = parseInfo(overview);
    const layout = LAYOUTS[info.format];
    if (layout === undefined) throw new WireFailure("media-error", `The disk image has the drive format ${info.format}; only 1541, 1571 and 1581 disks are supported.`);

    const headerChain = await c1541.chain(layout.header);
    const directory = parseDirectory(await c1541.blocks(headerChain), layout);
    if (params.action === "bam" || params.action === "sectors") {
      const tracks = parseBam(await c1541.run(["-bam"]), info.tracks);
      let unreferenced: DiskSector[] = [];
      if (params.action === "bam" || params.unreferenced === true) {
        // Every sector that the header, the directory or a file holds; a file without blocks has no chain.
        const referenced = [...headerChain, ...(RESERVED[info.format] ?? [])];
        const starts = directory.entries.flatMap((entry) => [...(entry.startTrack === 0 ? [] : [{ track: entry.startTrack, sector: entry.startSector }]), ...(entry.sideStart === undefined ? [] : [entry.sideStart])]);
        for (let first = 0; first < starts.length; first += CHAINS_AT_ONCE) {
          // The first damaged chain in directory order is the one that the refusal names.
          for (const chain of await Promise.allSettled(starts.slice(first, first + CHAINS_AT_ONCE).map((start) => c1541.chain(start)))) {
            if (chain.status === "rejected") throw chain.reason;
            referenced.push(...chain.value);
          }
        }
        unreferenced = unreferencedSectors(tracks, referenced);
      }
      if (params.action === "bam") return { result: { action: "bam", tracks, unreferenced } };
      const sectors = sectorsToRead(params.sectors ?? [], unreferenced, tracks);
      const data = Buffer.concat(sectors.length === 0 ? [] : await c1541.blocks(sectors));
      return { result: { action: "sectors", sectors, bytes: data.length }, attachments: [data] };
    }
    if (params.action === "directory") {
      const { diskName, diskId, dosType, entries } = directory;
      return { result: { action: "directory", diskName, diskId, dosType, freeBlocks: parseFreeBlocks(overview), entries: entries.map(toFile) } };
    }

    if (params.name === undefined) throw new WireFailure("invalid-input", `action ${params.action} needs a file name`);
    const wanted = textToPetsciiName(params.name);
    const entry = directory.entries.find((candidate) => sameBytes(candidate.nameBytes, wanted));
    if (entry === undefined) return { result: { action: params.action, found: false } };
    if (params.action === "entry") {
      return { result: { action: "entry", found: true, entry: { ...toFile(entry), startTrack: entry.startTrack, startSector: entry.startSector } } };
    }
    // A file without blocks (a DEL entry, for example) has no chain.
    const start = { track: entry.startTrack, sector: entry.startSector };
    const chain = start.track === 0 ? [] : await c1541.chain(start);
    if (params.action === "chain") return { result: { action: "chain", found: true, sectors: chain } };
    const data = fileData(await c1541.blocks(chain), chain);
    return { result: { action: "read", found: true, name: entry.name, bytes: data.length }, attachments: [data] };
  } finally {
    workspace.remove();
  }
}
