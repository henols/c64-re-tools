// An image.json of the c64-unpacker skill (a 64 KiB memory and its segments)
// or a PRG, read from the project to put it into the knowledge.

import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

import { isRefusal, Refusal } from "@henols/c64-core/errors.ts";
import { formatC64Address, prgRange } from "@henols/c64-core/c64.ts";
import { readEntryState, type EntryState } from "./entry-state.ts";
import { isObject } from "@henols/c64-core/protocol/messages.ts";
import { projectRelative } from "@henols/c64-core/project.ts";
import { readProjectFile, readProjectJson } from "./transfer.ts";

export interface Image {
  segments: Array<{ start: number; end: number }>;
  /** The byte at an address inside a segment. */
  byteAt: (address: number) => number;
  /** image.json only: the 64 KiB memory of the capture, also outside the segments. */
  memory?: Uint8Array;
  entry?: number;
  /** The entry state in entry_state.json next to image.json, when the capture wrote one. */
  state?: EntryState;
  /** The stages of the capture in image.json, as the unpacker wrote them. */
  stages?: Array<Record<string, unknown>>;
  /** The PRG that the capture in image.json ran, as the project path that the capture got, and the SHA-256 of that file. */
  program?: { file: string; sha256: string };
}

/**
 * The program file that the capture of the image.json at `path` ran, as a
 * citation of the project: its path in one spelling and its SHA-256. Refused
 * when the project has no such file now, or when its bytes are not the bytes
 * that the capture ran: the citation would not be true.
 */
export function checkedProgramCitation(path: string, program: { file: string; sha256: string }): { file: string; sha256: string } {
  const remedy = "Capture the program again from its file in this project, then give the new image.json.";
  let file: string;
  try {
    file = projectRelative(program.file);
  } catch {
    throw new Refusal("invalid-input", `${path} names the program file ${program.file}, which is not a path in this project. ${remedy}`);
  }
  let bytes: Uint8Array;
  try {
    bytes = readProjectFile(file).bytes;
  } catch (error) {
    if (isRefusal(error) && error.code === "not-found") throw new Refusal("not-found", `${path} names the program file ${file}, and the project has no file there. ${remedy}`);
    throw error;
  }
  if (createHash("sha256").update(bytes).digest("hex") !== program.sha256) {
    throw new Refusal("conflict", `The program file ${file} changed after the capture in ${path}: its bytes are not the bytes that the capture ran. ${remedy}`);
  }
  return { file, sha256: program.sha256 };
}

/** The kinds of media files that are no PRG, by extension. */
const MEDIA_KINDS: Record<string, string> = {
  d64: "a disk image",
  d71: "a disk image",
  d81: "a disk image",
  g64: "a disk image",
  x64: "a disk image",
  t64: "a tape file",
  tap: "a tape file",
  crt: "a cartridge file",
};

/** The remedy for a disk, tape or cartridge file where a PRG must be: get the PRG out of it. */
const MEDIA_REMEDY = "Get the PRG out of it, and give the path of that PRG";

/**
 * Refuses a file that is no PRG by its extension (`type`, lowercase, without
 * the dot): invalid-input. A disk, tape or cartridge file gets `remedy`. A PRG
 * ends in .prg in any letter case, or has no extension, as c1541 writes the
 * names of the files that it reads from a disk; every other extension is
 * refused. `accepted` names what the reader takes, for the message.
 */
export function refuseNotPrg(path: string, type: string, remedy = MEDIA_REMEDY, accepted = "a PRG"): void {
  const media = MEDIA_KINDS[type];
  if (media !== undefined) throw new Refusal("invalid-input", `${path} is ${media} (.${type}), not a PRG. ${remedy}.`);
  if (type !== "prg" && type !== "") {
    throw new Refusal("invalid-input", `${path} is not ${accepted}: a PRG has the extension .prg or no extension, not .${type}. Give the PRG of the program, or rename the file to .prg when it is a PRG.`);
  }
}

/**
 * Reads a PRG of the project: a 2-byte load address, and bytes that end at
 * $ffff or before. Refuses with invalid-input a file that is no PRG by its
 * extension (refuseNotPrg) or by its bytes; `remedy` tells what to do in place
 * of a disk, tape or cartridge file. A file of fewer than 3 bytes is refused
 * as too short: no remedy applies.
 */
export function readPrg(path: string, remedy = MEDIA_REMEDY, accepted = "a PRG"): { bytes: Buffer; start: number; end: number; body: Uint8Array } {
  const { bytes, type } = readProjectFile(path);
  refuseNotPrg(path, type, remedy, accepted);
  if (bytes.length < 3) {
    throw new Refusal("invalid-input", `${path} is too short for a PRG: it has ${bytes.length} ${bytes.length === 1 ? "byte" : "bytes"}, and a PRG has a 2-byte load address and at least one byte. Give the complete PRG file.`);
  }
  try {
    return { bytes, ...prgRange(bytes) };
  } catch (error) {
    if (isRefusal(error)) throw new Refusal("invalid-input", `${path} is not a PRG: ${error.message} ${remedy}.`);
    throw error;
  }
}

/** Reads an image.json or a PRG, relative to the project folder. Refuses every other file as readPrg does. */
export function readImage(path: string): Image {
  if (!path.endsWith(".json")) {
    const range = readPrg(path, MEDIA_REMEDY, "an image.json of an unpacked program or a PRG");
    return { segments: [{ start: range.start, end: range.end }], byteAt: (address) => range.body[address - range.start]! };
  }
  const notImage = (what: string) => `${path} is not an image.json of an unpacked program: ${what}`;
  const fail = (what: string): never => {
    throw new Refusal("invalid-input", notImage(what));
  };
  const parsed = readProjectJson(path, notImage);
  const manifest = isObject(parsed) ? parsed : fail("it is not a JSON object");
  const address = (value: unknown, what: string) => (typeof value === "string" && /^\$[0-9a-f]{4}$/i.test(value) ? Number.parseInt(value.slice(1), 16) : fail(`${what} is not a $ address`));
  if (typeof manifest.image !== "string") fail("it has no image");
  if (!Array.isArray(manifest.segments) || manifest.segments.length === 0) fail("it has no segments");
  const segments = (manifest.segments as unknown[])
    .map((segment, index) => (isObject(segment) ? segment : fail(`segment ${index + 1} is not an object`)))
    .map((segment, index) => ({ start: address(segment.start, `segment ${index + 1} start`), end: address(segment.end, `segment ${index + 1} end`) }))
    .sort((a, b) => a.start - b.start);
  segments.forEach((segment, index) => {
    if (segment.end < segment.start) fail(`the segment at ${formatC64Address(segment.start)} ends before it starts`);
    if (index > 0 && segment.start <= segments[index - 1]!.end) fail(`the segments at ${formatC64Address(segments[index - 1]!.start)} and ${formatC64Address(segment.start)} overlap`);
  });
  const directory = dirname(path);
  const memory = readProjectFile(join(directory, manifest.image as string)).bytes;
  if (memory.length !== 0x10000) fail(`its image has ${memory.length} bytes, not 65536`);
  const image: Image = { segments, byteAt: (at) => memory[at]!, memory };
  const state = entryStateNextTo(join(directory, "entry_state.json"));
  if (state !== undefined) image.state = state;
  if (manifest.entry !== undefined) image.entry = address(manifest.entry, "entry");
  if (Array.isArray(manifest.stages)) image.stages = manifest.stages.map((stage, index) => (isObject(stage) ? stage : fail(`stage ${index + 1} is not an object`)));
  if (manifest.program !== undefined) {
    const program = isObject(manifest.program) ? manifest.program : fail("its program is not an object");
    if (typeof program.file !== "string" || program.file === "" || typeof program.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(program.sha256)) fail("its program has no file and SHA-256");
    image.program = { file: program.file as string, sha256: program.sha256 as string };
  }
  return image;
}

/** The entry state of a capture, or undefined when the capture has no entry_state.json. */
function entryStateNextTo(path: string): EntryState | undefined {
  try {
    return readEntryState(path);
  } catch (error) {
    if (isRefusal(error) && error.code === "not-found") return undefined;
    throw error;
  }
}
