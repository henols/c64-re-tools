import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { Refusal } from "@henols/c64-core/errors.ts";
import { COVERAGE, rangesWhere } from "@henols/c64-core/c64.ts";
import { indexPath, openForRead, textPath, withWrite } from "./database.ts";
import { coverageRuns, listSpaces, type StartScreenRow } from "./read.ts";
import { addCoverage, analyzedBytes, coverageAccess, entryMemory, isProgram, memoryRows, operandImages, programCoverage, programImage, releaseCode, setImage, startScreenKey, type CoverageImport, type ImageRequest } from "./program.ts";
import { revision as revisionChanges } from "./history.ts";
import { renameSymbol, revert, setComment, setModule, setPatch, setRelease, setSwitch } from "./write.ts";

const projects: string[] = [];
after(() => {
  for (const root of projects) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "c64-re-tools-program-"));
  projects.push(root);
  return root;
}

const llm = { origin: "llm" as const };
const text = (root: string, file: string) => readFileSync(join(textPath(root), file), "utf8");
const lines = (root: string, file: string) => text(root, file).trim().split("\n");

/** The image of a 64 KiB memory in which each byte is the low byte of its address plus `seed`. */
function image(segments: Array<{ start: number; end: number }>, seed = 0, extra: Partial<ImageRequest> = {}): ImageRequest {
  return { segments, byteAt: (address) => (address + seed) & 0xff, ...extra };
}

/** Reads the program again from the text only: the index is made again. */
function fromText(root: string) {
  rmSync(indexPath(root), { force: true });
  const db = openForRead(root)!;
  try {
    return { image: programImage(db), coverage: programCoverage(db), spaces: listSpaces(db) };
  } finally {
    db.close();
  }
}

test("an image goes into the text in rows of at most 64 bytes and comes back the same", () => {
  const root = project();
  const state = { registers: { pc: "$0400", a: 1 }, pages: { $0000: "2f37" } };
  const stages = [{ stage: 0, entry: "$0871", wrote: [{ start: "$0400", end: "$07e7" }] }];
  const written = withWrite((db) => setImage(db, llm, image([{ start: 0x0801, end: 0x0900 }, { start: 0xc000, end: 0xc003 }], 0, { entry: 0x0810, state, stages })), root);
  assert.equal(written.current.bytes, 0x100 + 4);
  // $0801-$083f, then whole rows of 64, then the end of the segment; one row for $c000-$c003.
  assert.equal(written.current.rowsAdded, 6);
  assert.match(lines(root, "memory.jsonl")[0]!, /^\{"id":"[^"]+\/1","space":"c64","at":"\$0801","bytes":"0102[0-9a-f]+3f","origin":"llm","added":"[^"]+","closed":null\}$/);
  assert.match(text(root, "entry.jsonl"), /"entry":"\$0810","state":\{"registers":\{"pc":"\$0400","a":1\},"pages":\{"\$0000":"2f37"\}\},"stages":\[/);
  const read = fromText(root);
  assert.deepEqual(read.image!.segments, [{ start: 0x0801, end: 0x0900 }, { start: 0xc000, end: 0xc003 }]);
  assert.equal(read.image!.byteAt(0x08ff), 0xff);
  assert.equal(read.image!.byteAt(0xc003), 0x03);
  assert.equal(read.image!.entry, 0x0810);
  assert.deepEqual(read.image!.state, state);
  assert.deepEqual(read.image!.stages, stages);
  assert.deepEqual(read.spaces, ["c64"]);
});

test("an image that the knowledge has writes nothing, and a changed byte replaces only its row", () => {
  const root = project();
  const segments = [{ start: 0x1000, end: 0x10ff }];
  withWrite((db) => setImage(db, llm, image(segments)), root);
  const again = withWrite((db) => setImage(db, llm, image(segments)), root);
  assert.equal(again.revision, null);
  const patched: ImageRequest = { segments, byteAt: (address) => (address === 0x1042 ? 0xea : address & 0xff) };
  const changed = withWrite((db) => setImage(db, llm, patched), root);
  assert.deepEqual([changed.current.rowsAdded, changed.current.rowsClosed], [1, 1]);
  assert.equal(fromText(root).image!.byteAt(0x1042), 0xea);
  // A shorter image closes the rows it no longer has; history keeps them.
  withWrite((db) => setImage(db, llm, image([{ start: 0x1000, end: 0x103f }])), root);
  assert.deepEqual(fromText(root).image!.segments, [{ start: 0x1000, end: 0x103f }]);
  assert.equal(lines(root, "memory.jsonl").length, 5);
});

test("a PRG without an entry closes the entry of an earlier capture, and spaces stay apart", () => {
  const root = project();
  withWrite((db) => setImage(db, llm, image([{ start: 0x0400, end: 0x04ff }], 0, { entry: 0x0400, state: { registers: {} } })), root);
  withWrite((db) => setImage(db, llm, image([{ start: 0x0300, end: 0x03ff }], 7, { space: "drive8" })), root);
  withWrite((db) => setImage(db, llm, image([{ start: 0x0400, end: 0x04ff }])), root);
  const db = openForRead(root)!;
  try {
    assert.equal(programImage(db)!.entry, undefined);
    assert.equal(programImage(db, "drive8")!.byteAt(0x0300), 7);
    assert.deepEqual(listSpaces(db), ["c64", "drive8"]);
    assert.equal(programImage(db, "bank0"), undefined);
  } finally {
    db.close();
  }
});

test("an image is refused when its segments overlap or a state has no entry", () => {
  const root = project();
  const refused = (code: string) => (error: unknown) => error instanceof Refusal && error.code === code;
  assert.throws(() => withWrite((db) => setImage(db, llm, image([{ start: 0x1000, end: 0x1010 }, { start: 0x1010, end: 0x1020 }])), root), refused("invalid-input"));
  assert.throws(() => withWrite((db) => setImage(db, llm, image([{ start: 0x1000, end: 0x1010 }], 0, { state: {} })), root), refused("invalid-input"));
});

test("analyzed bytes are a PRG for one segment without a state, else the 64 KiB", () => {
  const root = project();
  withWrite((db) => setImage(db, llm, image([{ start: 0x0801, end: 0x0803 }])), root);
  assert.deepEqual(analyzedBytes(fromText(root).image!), { bytes: Buffer.from([0x01, 0x08, 0x01, 0x02, 0x03]), kind: "prg" });
  withWrite((db) => setImage(db, llm, image([{ start: 0x0801, end: 0x0803 }], 0, { entry: 0x0801, state: {} })), root);
  const flat = analyzedBytes(fromText(root).image!);
  assert.equal(flat.kind, "flat64k");
  assert.equal(flat.bytes.length, 0x10000);
});

test("analyzed bytes hold the entry-state pages below the segments, without the CPU port", () => {
  const root = project();
  // $0080 holds an RTS in the entry state; $03ff is in the segment and keeps the byte of the program.
  const zeroPage = Array.from({ length: 0x100 }, (_, offset) => (offset === 0x80 ? "60" : offset < 2 ? "ff" : "00")).join("");
  const page3 = "ab".repeat(0x100);
  const state = { registers: { pc: "$0400" }, pages: { $0000: zeroPage, $0100: "00".repeat(0x100), $0200: "00".repeat(0x100), $0300: page3 } };
  withWrite((db) => setImage(db, llm, image([{ start: 0x03ff, end: 0x0410 }], 0, { entry: 0x0400, state })), root);
  const program = fromText(root).image!;
  const { bytes, kind } = analyzedBytes(program);
  assert.deepEqual(entryMemory(program).segments, [{ start: 0x0002, end: 0x0410 }], "the memory with bytes: the state pages from $0002, joined with the segment");
  assert.deepEqual(entryMemory(program).fromState, [{ start: 0x0002, end: 0x03ff }]);
  // An entry state without pages, or with page hex that is not hex, adds no memory.
  for (const pages of [undefined, { $0000: "zz" }]) {
    const noPages = { ...fromText(root).image!, state: { registers: { pc: "$0400" }, ...(pages === undefined ? {} : { pages }) } };
    assert.deepEqual([entryMemory(noPages).segments, entryMemory(noPages).fromState], [[{ start: 0x03ff, end: 0x0410 }], []]);
  }
  assert.equal(kind, "flat64k");
  assert.equal(bytes[0x0080], 0x60, "the RTS of the entry state");
  assert.deepEqual([bytes[0x0000], bytes[0x0001]], [0, 0], "the CPU port is no memory");
  assert.equal(bytes[0x03fe], 0xab);
  assert.equal(bytes[0x03ff], 0xff, "the segment byte wins");
  assert.equal(bytes[0x0400], 0x00);
});

/** A coverage map with `flags` at each address of the ranges. */
function map(...ranges: Array<[number, number, number]>): Uint8Array {
  const bytes = new Uint8Array(0x10000);
  for (const [start, end, flags] of ranges) for (let address = start; address <= end; address++) bytes[address]! |= flags;
  return bytes;
}

/** The ranges where an import changed what the runs execute. */
function changedRanges(imported: CoverageImport) {
  return { gained: rangesWhere((address) => imported.executeChange(address) === "gained"), lost: rangesWhere((address) => imported.executeChange(address) === "lost") };
}

test("the coverage is the union of the maps by kind, and one run's write and execute is wx", () => {
  const root = project();
  const { ramExecute: x, ramWrite: w, ramRead: r, romRead } = COVERAGE;
  const first = map([0x1000, 0x1000, x], [0x1003, 0x1003, x], [0x2000, 0x2003, r], [0xe000, 0xe001, romRead], [0x3000, 0x3000, w]);
  // The second run writes and executes $3001: self-modified. $3000 is written in run one and executed in run two: no wx.
  const second = map([0x1000, 0x1000, x], [0x1006, 0x1006, x], [0x3000, 0x3000, x], [0x3001, 0x3001, w | x]);
  const written = withWrite((db) => addCoverage(db, llm, { maps: [{ name: "local/a.bin", bytes: first }, { name: "local/b.bin", bytes: second }] }), root);
  assert.deepEqual(written.current.imported, ["local/a.bin", "local/b.bin"]);
  // Only an execute in RAM, a ROM or the I/O area changes what the runs execute: a read or a write does not.
  assert.deepEqual(changedRanges(written.current), { gained: [{ start: 0x1000, end: 0x1000 }, { start: 0x1003, end: 0x1003 }, { start: 0x1006, end: 0x1006 }, { start: 0x3000, end: 0x3001 }], lost: [] });
  const coverage = fromText(root).coverage!;
  for (const address of [0x1000, 0x1003, 0x1006, 0x3000, 0x3001]) assert.ok(coverage.map[address]! & x, `x at ${address}`);
  assert.equal(coverage.map[0x1001]! & x, 0);
  assert.equal(coverage.map[0x2003], r);
  assert.equal(coverage.map[0xe001], romRead);
  assert.deepEqual([coverage.selfModified[0x3000], coverage.selfModified[0x3001]], [0, 1]);
  // Each map keeps its own ranges: $1000 is in the executed ranges of both maps.
  const executed = lines(root, "coverage.jsonl").map((line) => JSON.parse(line) as { map: string; kind: string; ranges: string }).filter((line) => line.kind === "x");
  assert.deepEqual(executed.map((line) => [line.map, line.ranges]), [["local/a.bin", "$1000 $1003"], ["local/b.bin", "$1000 $1006 $3000-$3001"]]);
  const revision = JSON.parse(lines(root, "revisions.jsonl").at(-1)!) as { operation: string; evidence: Array<{ kind: string; ref: string; sha256: string }> };
  assert.equal(revision.operation, "coverage");
  assert.deepEqual(revision.evidence.map((item) => item.ref), ["local/a.bin", "local/b.bin"]);
});

test("the latest map of a path is not imported again; a map that adds no access is still evidence", () => {
  const root = project();
  const bytes = map([0x1000, 0x1002, COVERAGE.ramExecute]);
  withWrite((db) => addCoverage(db, llm, { maps: [{ name: "a.bin", bytes }] }), root);
  const again = withWrite((db) => addCoverage(db, llm, { maps: [{ name: "a.bin", bytes }] }), root);
  assert.equal(again.revision, null);
  assert.deepEqual(again.current.known, ["a.bin"]);
  const subset = withWrite((db) => addCoverage(db, llm, { maps: [{ name: "b.bin", bytes: map([0x1001, 0x1001, COVERAGE.ramExecute]) }] }), root);
  assert.notEqual(subset.revision, null);
  assert.deepEqual([subset.current.added, subset.current.removed], [0, 0]);
  const db = openForRead(root)!;
  try {
    assert.deepEqual(coverageRuns(db).map((run) => [run.name, run.space]), [["a.bin", "c64"], ["b.bin", "c64"]]);
  } finally {
    db.close();
  }
  assert.throws(() => withWrite((db) => addCoverage(db, llm, { maps: [{ name: "short.bin", bytes: new Uint8Array(10) }] }), root), (error: unknown) => error instanceof Refusal && error.code === "invalid-input");
});

test("a new map of a path replaces the earlier map of that path, and closes only the ranges that changed", () => {
  const root = project();
  const { ramExecute: x, ramRead: r } = COVERAGE;
  const first = map([0x1000, 0x1002, x], [0x3000, 0x3000, r]);
  withWrite((db) => addCoverage(db, llm, { maps: [{ name: "tests/a/coverage.bin", bytes: first }, { name: "tests/b/coverage.bin", bytes: map([0x2000, 0x2000, x]) }] }), root);
  // The session of a is recorded again: it no longer executes $1001-$1002.
  const again = withWrite((db) => addCoverage(db, llm, { maps: [{ name: "tests/a/coverage.bin", bytes: map([0x1000, 0x1000, x], [0x3000, 0x3000, r]) }] }), root);
  assert.deepEqual([again.current.imported, again.current.replaced, again.current.added, again.current.removed], [["tests/a/coverage.bin"], ["tests/a/coverage.bin"], 0, 1]);
  assert.deepEqual(changedRanges(again.current), { gained: [], lost: [{ start: 0x1001, end: 0x1002 }] });
  const coverage = fromText(root).coverage!;
  assert.deepEqual([0x1000, 0x1001, 0x2000].map((address) => coverage.map[address]! & x), [x, 0, x], "the map of b stays");
  assert.equal(coverage.map[0x3000], r);
  const db = openForRead(root)!;
  try {
    const changes = revisionChanges(db, again.revision!);
    assert.deepEqual(changes.closed.map((entry) => entry.row), [{ space: "c64", map: "tests/a/coverage.bin", kind: "x", ranges: 1, origin: "llm", revision: changes.closed[0]!.row.revision }], "the read ranges of $3000 stay open");
  } finally {
    db.close();
  }
  // The earlier map of the path is no longer the latest: it is imported again and replaces the new one.
  const back = withWrite((db) => addCoverage(db, llm, { maps: [{ name: "tests/a/coverage.bin", bytes: first }] }), root);
  assert.deepEqual([back.current.imported, back.current.added, back.current.removed], [["tests/a/coverage.bin"], 1, 0]);
  assert.deepEqual(changedRanges(back.current), { gained: [{ start: 0x1001, end: 0x1002 }], lost: [] });
  assert.equal(fromText(root).coverage!.map[0x1002]! & x, x);
});

test("a map whose ranges are gone from the text is imported again, also when its revision is still the latest of its path", () => {
  const root = project();
  const bytes = map([0x1000, 0x1002, COVERAGE.ramExecute]);
  withWrite((db) => addCoverage(db, llm, { maps: [{ name: "a.bin", bytes }] }), root);
  rmSync(join(textPath(root), "coverage.jsonl"));
  rmSync(indexPath(root), { force: true });
  const again = withWrite((db) => addCoverage(db, llm, { maps: [{ name: "a.bin", bytes }] }), root);
  assert.deepEqual([again.current.imported, again.current.added], [["a.bin"], 1]);
  const empty = withWrite((db) => addCoverage(db, llm, { maps: [{ name: "empty.bin", bytes: new Uint8Array(0x10000) }] }), root);
  assert.notEqual(empty.revision, null);
  assert.equal(withWrite((db) => addCoverage(db, llm, { maps: [{ name: "empty.bin", bytes: new Uint8Array(0x10000) }] }), root).revision, null, "a map without accesses is known by its SHA-256");
});

test("revert takes the image and the coverage back too", () => {
  const root = project();
  const segments = [{ start: 0x1000, end: 0x103f }];
  const first = withWrite((db) => setImage(db, llm, image(segments)), root);
  withWrite((db) => setImage(db, llm, image(segments, 1, { entry: 0x1000 })), root);
  withWrite((db) => addCoverage(db, llm, { maps: [{ name: "a.bin", bytes: map([0x1000, 0x1000, COVERAGE.ramExecute]) }] }), root);
  withWrite((db) => revert(db, llm, { revision: first.revision! }), root);
  const read = fromText(root);
  assert.equal(read.image!.byteAt(0x1000), 0x00);
  assert.equal(read.image!.entry, undefined);
  assert.equal(read.coverage, undefined);
});

test("a revert of one space takes back only the program, the coverage and the maps of that space", () => {
  const root = project();
  withWrite((db) => setImage(db, llm, image([{ start: 0x1000, end: 0x103f }])), root);
  const first = withWrite((db) => setImage(db, llm, { ...image([{ start: 0x8000, end: 0x803f }]), space: "bank1" }), root);
  const bytes = map([0x1000, 0x1002, COVERAGE.ramExecute]);
  withWrite((db) => addCoverage(db, llm, { maps: [{ name: "a.bin", bytes }] }), root);
  withWrite((db) => addCoverage(db, llm, { space: "bank1", maps: [{ name: "a.bin", bytes }] }), root);
  withWrite((db) => setImage(db, llm, { ...image([{ start: 0x8000, end: 0x80ff }], 7), space: "bank1" }), root);
  withWrite((db) => revert(db, llm, { revision: first.revision!, space: "bank1" }), root);
  // From the text only: the revision keeps the space of the revert.
  rmSync(indexPath(root), { force: true });
  const db = openForRead(root)!;
  try {
    assert.deepEqual(coverageRuns(db).map((run) => [run.name, run.space]), [["a.bin", "c64"]]);
    assert.notEqual(programCoverage(db), undefined, "the C64 keeps its coverage");
    assert.equal(programCoverage(db, "bank1"), undefined);
    assert.deepEqual(programImage(db, "bank1")!.segments, [{ start: 0x8000, end: 0x803f }]);
    assert.deepEqual(programImage(db)!.segments, [{ start: 0x1000, end: 0x103f }]);
  } finally {
    db.close();
  }
});

test("the coverage maps that the knowledge has follow a revert, so a reverted map can be imported again", () => {
  const root = project();
  const first = withWrite((db) => setImage(db, llm, image([{ start: 0x1000, end: 0x103f }])), root);
  const bytes = map([0x1000, 0x1002, COVERAGE.ramExecute]);
  const imported = withWrite((db) => addCoverage(db, llm, { maps: [{ name: "a.bin", bytes }] }), root);
  withWrite((db) => addCoverage(db, llm, { maps: [{ name: "b.bin", bytes }] }), root);
  const names = () => {
    const db = openForRead(root)!;
    try {
      return coverageRuns(db).map((run) => run.name);
    } finally {
      db.close();
    }
  };
  assert.deepEqual(names(), ["a.bin", "b.bin"]);
  // b.bin added no range: the revert to a.bin changes only the maps, and that is still a revision.
  const back = withWrite((db) => revert(db, llm, { revision: imported.revision! }), root);
  assert.notEqual(back.revision, null);
  assert.deepEqual(names(), ["a.bin"]);
  withWrite((db) => revert(db, llm, { revision: first.revision! }), root);
  assert.deepEqual(names(), []);
  assert.equal(fromText(root).coverage, undefined);
  const again = withWrite((db) => addCoverage(db, llm, { maps: [{ name: "a.bin", bytes }] }), root);
  assert.deepEqual([again.current.imported, again.current.added], [["a.bin"], 1]);
  // A revert to an earlier revert gives the maps of that revert.
  withWrite((db) => revert(db, llm, { revision: back.revision! }), root);
  assert.deepEqual(names(), ["a.bin"]);
  const db = openForRead(root)!;
  try {
    assert.deepEqual(coverageRuns(db, imported.revision!).map((run) => run.name), ["a.bin"], "the maps at a revision");
    assert.deepEqual(coverageRuns(db, "0"), []);
  } finally {
    db.close();
  }
});

test("a coverage map is known only in the space that it went into, and the runs of a name are oldest first", () => {
  const root = project();
  const first = map([0x1000, 0x1002, COVERAGE.ramExecute]);
  const second = map([0x2000, 0x2002, COVERAGE.ramExecute]);
  withWrite((db) => addCoverage(db, llm, { maps: [{ name: "a.bin", bytes: first }] }), root);
  const drive = withWrite((db) => addCoverage(db, llm, { space: "drive8", maps: [{ name: "a.bin", bytes: first }] }), root);
  assert.deepEqual(drive.current.imported, ["a.bin"]);
  assert.equal(drive.current.added, 1);
  withWrite((db) => addCoverage(db, llm, { maps: [{ name: "a.bin", bytes: second }] }), root);
  const db = openForRead(root)!;
  try {
    const runs = coverageRuns(db);
    assert.deepEqual(runs.map((run) => run.space), ["c64", "drive8", "c64"]);
    assert.deepEqual([...runs].sort((a, b) => a.revision.localeCompare(b.revision)), runs);
    assert.equal(runs.filter((run) => run.space === "c64").at(-1)!.sha256, runs[2]!.sha256);
  } finally {
    db.close();
  }
});

test("a revision of an image or of coverage lists the memory, entry and coverage rows that it added and closed", () => {
  const root = project();
  const first = withWrite((db) => setImage(db, llm, image([{ start: 0x1000, end: 0x107f }], 0, { entry: 0x1000, state: { registers: {} }, stages: [{}, {}] })), root);
  const second = withWrite((db) => setImage(db, llm, image([{ start: 0x1000, end: 0x107f }], 1, { entry: 0x1001 })), root);
  const covered = withWrite((db) => addCoverage(db, llm, { maps: [{ name: "a.bin", bytes: map([0x1000, 0x1002, COVERAGE.ramExecute]) }] }), root);
  const db = openForRead(root)!;
  try {
    const shown = (id: string) => {
      const changes = revisionChanges(db, id);
      return { added: changes.added.map((entry) => [entry.entity, entry.row]), closed: changes.closed.map((entry) => [entry.entity, entry.row]) };
    };
    const one = shown(first.revision!);
    assert.deepEqual(one.added, [
      ["memory", { space: "c64", address: 0x1000, bytes: 64, origin: "llm", revision: first.revision }],
      ["memory", { space: "c64", address: 0x1040, bytes: 64, origin: "llm", revision: first.revision }],
      ["entry", { space: "c64", address: 0x1000, state: true, stages: 2, origin: "llm", revision: first.revision }],
    ]);
    const two = shown(second.revision!);
    assert.deepEqual([two.added.length, two.closed.length], [3, 3], "the new bytes and entry, and the old ones closed");
    assert.deepEqual(shown(covered.revision!).added, [["coverage", { space: "c64", map: "a.bin", kind: "x", ranges: 1, origin: "llm", revision: covered.revision }]]);
  } finally {
    db.close();
  }
});

test("the access at an address gives the access of each coverage map and the joined access, where an execute wins", () => {
  const root = project();
  const map = (...marks: Array<[number, number]>) => {
    const bytes = new Uint8Array(0x10000);
    for (const [address, flags] of marks) bytes[address] = flags;
    return bytes;
  };
  const maps = [
    { name: "runs/a/coverage.bin", bytes: map([0x1000, COVERAGE.ramRead], [0x2000, COVERAGE.ramWrite]) },
    { name: "runs/b/coverage.bin", bytes: map([0x1000, COVERAGE.ramExecute], [0x2000, COVERAGE.ramRead], [0xd020, COVERAGE.ioWrite]) },
    { name: "runs/c/coverage.bin", bytes: map() },
  ];
  withWrite((db) => addCoverage(db, llm, { maps }), root);
  const db = openForRead(root)!;
  try {
    const access = coverageAccess(db)!;
    assert.deepEqual(access(0x1000), {
      maps: [
        { map: "runs/a/coverage.bin", access: "r" },
        { map: "runs/b/coverage.bin", access: "x" },
        { map: "runs/c/coverage.bin", access: "-" },
      ],
      access: "x",
    });
    assert.deepEqual([access(0x2000).access, access(0xd020).access, access(0x3000).access], ["rw", "w", "-"]);
    assert.equal(coverageAccess(db, "drive8"), undefined, "a space without coverage maps has no access");
  } finally {
    db.close();
  }
});

test("the bytes of a release in a range are patch code as !byte lines; the base release and a range outside the bytes of the release are refused", () => {
  const root = project();
  withWrite((db) => setImage(db, llm, image([{ start: 0x1000, end: 0x100f }])), root);
  withWrite((db) => setRelease(db, llm, { label: "BASE", base: true }), root);
  withWrite((db) => setRelease(db, llm, { label: "V2", rows: memoryRows([{ start: 0x1000, end: 0x100b }], (address) => (address * 3) & 0xff) }), root);
  const db = openForRead(root)!;
  try {
    assert.equal(releaseCode(db, "V2", 0x1000, 0x1009), "!byte $00,$03,$06,$09,$0c,$0f,$12,$15\n!byte $18,$1b");
    assert.throws(() => releaseCode(db, "BASE", 0x1000, 0x1001), /BASE is the base release: its bytes are the program/);
    assert.throws(() => releaseCode(db, "V2", 0x100a, 0x100c), /The release V2 has no byte at \$100c, in the range \$100a-\$100c/);
    assert.throws(() => releaseCode(db, "V3", 0x1000, 0x1001), /There is no release V3/);
  } finally {
    db.close();
  }
});

test("the bytes of a release fit a patch of any range inside the release", () => {
  const root = project();
  const range = { start: 0x0800, end: 0xffff };
  withWrite((db) => setImage(db, llm, image([range])), root);
  withWrite((db) => setRelease(db, llm, { label: "BASE", base: true }), root);
  withWrite((db) => setRelease(db, llm, { label: "V2", rows: memoryRows([range], (address) => (address * 7) & 0xff) }), root);
  const context = (db: Parameters<typeof operandImages>[0]) => ({ ...llm, image: operandImages(db, new Map()) });
  withWrite((db) => setSwitch(db, context(db), { name: "V2_BYTES", kind: "change", default: 0, releases: ["V2"] }), root);
  const patched = withWrite((db) => setPatch(db, context(db), { ...range, switch: "V2_BYTES", code: releaseCode(db, "V2", range.start, range.end) }), root);
  assert.notEqual(patched.revision, null);
  assert.equal(patched.current.code.split("\n").length, (range.end - range.start + 1) / 8);
});

test("an image with segments that touch is the program that the knowledge keeps as one range; another byte or another range is not", () => {
  const root = project();
  // A capture that joins no segment over a bound of the I/O area.
  const captured = image([{ start: 0x0800, end: 0xcfff }, { start: 0xd000, end: 0xdfff }, { start: 0xe000, end: 0xffff }]);
  withWrite((db) => setImage(db, llm, captured), root);
  const program = fromText(root).image!;
  assert.deepEqual(program.segments, [{ start: 0x0800, end: 0xffff }]);
  assert.equal(isProgram(program, captured), true);
  assert.equal(isProgram(program, image(captured.segments, 1)), false, "another byte");
  assert.equal(isProgram(program, image([{ start: 0x0800, end: 0xcfff }, { start: 0xe000, end: 0xffff }])), false, "a gap");
  assert.equal(isProgram(program, image([{ start: 0x0801, end: 0xffff }])), false, "another start");
});

test("the key of a start screen of a stage changes with the screen, the bytes of the stage and a patch in, and not with a name, a comment or a module", () => {
  const root = project();
  const row: StartScreenRow = { space: "c64", mode: "text", screen: 0x0400, charset: 0x1000, colour: 1, border: 0, background: 0, stage: "loading", origin: "llm", revision: "r" };
  const key = () => withWrite((db) => startScreenKey(db, row), root);
  withWrite((db) => setImage(db, llm, image([{ start: 0x0400, end: 0x07e7 }], 0, { space: "loading" })), root);
  const captured = key();
  assert.match(captured, /^[0-9a-f]{16}$/);
  withWrite((db) => {
    renameSymbol(db, llm, { address: 0x0400, name: "picture", kind: "data", space: "loading" });
    setComment(db, llm, { address: 0x0400, placement: "line", text: "The loading picture.", space: "loading" });
    setModule(db, llm, { start: 0x0400, file: "picture.asm", space: "loading" });
  }, root);
  assert.equal(key(), captured, "a name, a comment and a module of the stage keep the key");
  assert.equal(withWrite((db) => startScreenKey(db, { ...row, comment: "The loading picture.", origin: "user" }), root), captured);
  assert.notEqual(withWrite((db) => startScreenKey(db, { ...row, screen: 0x4400 }), root), captured, "the screen moved");
  // A patch of a crack switch, on in the base release: the default build takes it out, so the stage holds the patch.
  const operandImage = () => ({ byteAt: (address: number) => (address >= 0x0400 && address <= 0x07e7 ? address & 0xff : undefined), platform: new Map() });
  withWrite((db) => {
    setRelease(db, llm, { label: "CRACK", base: true, space: "loading" });
    setSwitch(db, { ...llm, image: operandImage }, { name: "CRACK_TEXT", kind: "crack", releases: ["CRACK"], space: "loading" });
  }, root);
  assert.equal(key(), captured, "a switch without a patch does not change the bytes");
  withWrite((db) => setPatch(db, { ...llm, image: operandImage }, { start: 0x0400, end: 0x0403, switch: "CRACK_TEXT", code: "!byte 1,2,3,4", space: "loading" }), root);
  const patched = key();
  assert.notEqual(patched, captured, "the patch is in the bytes of the stage");
  withWrite((db) => setImage(db, llm, image([{ start: 0x0400, end: 0x07e7 }], 1, { space: "loading" })), root);
  assert.notEqual(key(), patched, "a new capture of the stage");
});
