import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { MAX_ATTACHMENT_BYTES } from "@henols/c64-core/protocol/framing.ts";
import { WireFailure } from "@henols/c64-core/protocol/messages.ts";
import { readProjectFile, readProjectTree, readSourceTree, toolFile, writeProjectFile } from "./transfer.ts";

const sandbox = mkdtempSync(join(tmpdir(), "c64-re-tools-transfer-"));
const project = join(sandbox, "project");
mkdirSync(join(project, "releases"), { recursive: true });
writeFileSync(join(project, "releases", "Game.D64"), Buffer.from([1, 2, 3]));
writeFileSync(join(project, "noext"), Buffer.from([9]));
writeFileSync(join(sandbox, "outside.prg"), Buffer.from([7]));
symlinkSync(join(sandbox, "outside.prg"), join(project, "escape.prg"));
after(() => rmSync(sandbox, { recursive: true, force: true }));

const failsWith = (code: string) => (error: unknown) => error instanceof WireFailure && error.code === code;

test("a file of an MCP tool is an absolute path, in the project at or above it", () => {
  mkdirSync(join(project, ".c64-re-tools"), { recursive: true });
  assert.deepEqual(toolFile(join(project, "releases", "..", "releases", "Game.D64"), "read"), { file: join(project, "releases", "Game.D64"), root: project });
  assert.throws(() => toolFile("releases/Game.D64", "read"), (error: unknown) => failsWith("invalid-input")(error) && /Give the absolute path of the file\.$/.test((error as Error).message));
});

test("a project file is read as bytes with its lowercase extension as type", () => {
  assert.deepEqual(readProjectFile("releases/Game.D64", { root: project }), { bytes: Buffer.from([1, 2, 3]), type: "d64" });
  assert.deepEqual(readProjectFile("noext", { root: project }), { bytes: Buffer.from([9]), type: "" });
});

test("paths outside the project, missing files, directories and large files are refused", () => {
  assert.throws(() => readProjectFile("missing.prg", { root: project }), failsWith("not-found"));
  assert.throws(() => readProjectFile("../outside.prg", { root: project }), failsWith("invalid-input"));
  assert.throws(() => readProjectFile("escape.prg", { root: project }), failsWith("invalid-input"));
  assert.throws(() => readProjectFile("releases", { root: project }), failsWith("invalid-input"));
});

test("a file over the transfer limit is refused before it is read", () => {
  // A sparse file: its size is over the limit, but it takes no space on disk.
  writeFileSync(join(project, "huge.prg"), "");
  truncateSync(join(project, "huge.prg"), MAX_ATTACHMENT_BYTES + 1);
  assert.throws(
    () => readProjectFile("huge.prg", { root: project }),
    (error: unknown) => failsWith("limit-exceeded")(error) && (error as Error).message === `huge.prg has ${MAX_ATTACHMENT_BYTES + 1} bytes. The limit is ${MAX_ATTACHMENT_BYTES} bytes.`,
  );
  truncateSync(join(project, "huge.prg"), MAX_ATTACHMENT_BYTES);
  assert.equal(readProjectFile("huge.prg", { root: project }).bytes.length, MAX_ATTACHMENT_BYTES);
});

test("a source tree is read with relative paths, inner links followed and VCS directories skipped", () => {
  const tree = join(project, "src");
  mkdirSync(join(tree, "lib"), { recursive: true });
  mkdirSync(join(tree, ".git"), { recursive: true });
  writeFileSync(join(tree, "main.a"), "main");
  writeFileSync(join(tree, "lib", "consts.a"), "consts");
  writeFileSync(join(tree, ".git", "HEAD"), "ref");
  symlinkSync(join(tree, "lib", "consts.a"), join(tree, "alias.a"));
  const read = readProjectTree("src", { root: project });
  assert.deepEqual(read.files, [
    { path: "alias.a", size: 6 },
    { path: "lib/consts.a", size: 6 },
    { path: "main.a", size: 4 },
  ]);
  assert.deepEqual(read.contents.map(String), ["consts", "consts", "main"]);
});

test("a link out of the source root is refused, as is a missing or plain-file root", () => {
  const tree = join(project, "escape");
  mkdirSync(tree);
  symlinkSync(join(project, "noext"), join(tree, "outside.a"));
  assert.throws(
    () => readProjectTree("escape", { root: project }),
    (error: unknown) => failsWith("invalid-input")(error) && !(error as Error).message.includes(";") && /links outside escape/.test((error as Error).message),
  );
  assert.throws(() => readProjectTree("nope", { root: project }), failsWith("not-found"));
  assert.throws(() => readProjectTree("noext", { root: project }), failsWith("invalid-input"));
});

test("a linked project file takes its type from the given path, not from the link target", () => {
  mkdirSync(join(project, "images"));
  writeFileSync(join(project, "images", "abc"), Buffer.from([4]));
  symlinkSync(join(project, "images", "abc"), join(project, "linked.d64"));
  assert.deepEqual(readProjectFile("linked.d64", { root: project }), { bytes: Buffer.from([4]), type: "d64" });
});

test("a directory link to the source root or to an ancestor in it is refused as a loop", () => {
  const tree = join(project, "loop");
  mkdirSync(join(tree, "inner"), { recursive: true });
  writeFileSync(join(tree, "main.a"), "main");
  symlinkSync(tree, join(tree, "inner", "back"), "junction");
  assert.throws(
    () => readProjectTree("loop", { root: project }),
    (error: unknown) => error instanceof WireFailure && error.code === "invalid-input" && /back points at a directory that contains it/.test(error.message),
  );
  const self = join(project, "self");
  mkdirSync(self);
  symlinkSync(self, join(self, "again"), "junction");
  assert.throws(() => readProjectTree("self", { root: project }), failsWith("invalid-input"));
});

test("a directory link to a sibling directory in the source root is followed", () => {
  const tree = join(project, "shared");
  mkdirSync(join(tree, "common"), { recursive: true });
  writeFileSync(join(tree, "common", "macros.a"), "macros");
  symlinkSync(join(tree, "common"), join(tree, "alias"), "junction");
  assert.deepEqual(readProjectTree("shared", { root: project }).files, [
    { path: "alias/macros.a", size: 6 },
    { path: "common/macros.a", size: 6 },
  ]);
});

test("a source tree starts at the lowest folder of the source root and its include folders, and holds only their files", () => {
  const game = join(project, "game");
  mkdirSync(join(game, "src", "lib"), { recursive: true });
  mkdirSync(join(game, "build"), { recursive: true });
  mkdirSync(join(game, "art"), { recursive: true });
  writeFileSync(join(game, "src", "boot.asm"), "boot");
  writeFileSync(join(game, "src", "lib", "macros.asm"), "macros");
  writeFileSync(join(game, "build", "tables.asm"), "tables");
  writeFileSync(join(game, "art", "title.bin"), "art");
  const read = readSourceTree("game/src", ["../build", "lib", "../build/", join(game, "build")], { root: project });
  assert.deepEqual(read.files, [
    { path: "src/boot.asm", size: 4 },
    { path: "src/lib/macros.asm", size: 6 },
    { path: "build/tables.asm", size: 6 },
  ]);
  assert.deepEqual(read.contents.map(String), ["boot", "macros", "tables"]);
  assert.equal(read.sourceDir, "src");
  assert.deepEqual(read.includeDirs, ["../build", "lib", "../build", "../build"]);
  // Without an include folder outside it, the tree is the source root as readProjectTree reads it.
  assert.deepEqual(readSourceTree("game/src", ["lib"], { root: project }), { ...readProjectTree("game/src", { root: project }), sourceDir: "", includeDirs: ["lib"] });
  for (const folder of ["../../..", sandbox]) {
    assert.throws(() => readSourceTree("game/src", [folder], { root: project }), (error: unknown) => failsWith("invalid-input")(error) && (error as Error).message.startsWith(`The include folder ${folder} is outside the project folder.`));
  }
  // A missing absolute include folder through a link to the project folder, for example /tmp to /private/tmp on macOS, is missing, not outside.
  symlinkSync(project, join(sandbox, "linked-project"));
  assert.throws(() => readSourceTree("game/src", [join(sandbox, "linked-project", "game", "nope")], { root: project }), failsWith("not-found"));
  // An include folder that the file system refuses, here a link to itself, is a refusal that names it.
  symlinkSync(join(game, "loop"), join(game, "loop"));
  assert.throws(() => readSourceTree("game/src", ["../loop"], { root: project }), (error: unknown) => failsWith("invalid-input")(error) && (error as Error).message.startsWith("The include folder ../loop cannot be read"));
  // Also through a link to the project folder: the refusal of the file system, not "outside".
  const looped = join(sandbox, "linked-project", "game", "loop");
  assert.throws(() => readSourceTree("game/src", [looped], { root: project }), (error: unknown) => failsWith("invalid-input")(error) && (error as Error).message.startsWith(`The include folder ${looped} cannot be read`));
  for (const folder of ["../nope", "boot.asm", "boot.asm/sub", "../empty"]) {
    if (folder === "../empty") mkdirSync(join(game, "empty"));
    assert.throws(() => readSourceTree("game/src", [folder], { root: project }), (error: unknown) => failsWith("not-found")(error) && (error as Error).message.startsWith(`There is no include folder ${folder} with files in the project folder.`));
  }
});

test("a write through a folder link out of the project is refused before a folder is made", () => {
  mkdirSync(join(sandbox, "elsewhere"));
  symlinkSync(join(sandbox, "elsewhere"), join(project, "linked"));
  assert.throws(() => writeProjectFile("linked/new/page.md", Buffer.from("x"), { root: project }), failsWith("invalid-input"));
  assert.equal(existsSync(join(sandbox, "elsewhere", "new")), false);
  writeProjectFile("made/deep/page.md", Buffer.from("x"), { root: project });
  assert.equal(existsSync(join(project, "made", "deep", "page.md")), true);
});

test("a write to a folder, under a file or without permission is invalid-input with the path, not a fault of the toolkit", () => {
  mkdirSync(join(project, "results"), { recursive: true });
  writeFileSync(join(project, "plain.txt"), "x");
  const refused = (path: string, message: string) =>
    assert.throws(
      () => writeProjectFile(path, Buffer.from([1]), { root: project, what: "--out" }),
      (error: unknown) => error instanceof WireFailure && error.code === "invalid-input" && error.message === message,
      path,
    );
  refused("results", "--out: results is a folder. Give the path of a file.");
  refused("plain.txt/inner.bin", "--out: plain.txt/inner.bin has a file where a folder must be. Give a path whose folders are folders.");
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    mkdirSync(join(project, "locked"));
    chmodSync(join(project, "locked"), 0o500);
    try {
      refused("locked/out.bin", "--out: locked/out.bin cannot be written: there is no permission. Give a path that you can write.");
    } finally {
      chmodSync(join(project, "locked"), 0o700);
    }
  }
});
