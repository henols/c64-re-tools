// The packed package run through npx, as the published one is (npx installs
// it under node_modules, and tsx runs its TypeScript there). No build, no
// links:
//   npm pack → npx … c64-re-tools install in a fresh project → the Host
//   Runtime and the MCP through npx, the MCP as .mcp.json declares it except
//   for the package (the tarball, not @latest from the registry), with real
//   VICE → skill scripts, a local one and one that runs ACME, from their
//   installed location.
// Opt-in with C64RT_LIVE_VICE; needs npm registry access for the
// dependencies, and ACME for the ACME test. An npm cache of its own under
// node_modules/.cache keeps ~/.npm untouched, and the next run downloads less.

import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { mcpServerFor } from "../../distribution/package.ts";
import { ACME, findTool } from "../../src/native/discover.ts";
import { killTree, signalGroup } from "@henols/c64-core/native/processes.ts";
import { liveEnv, liveSkip } from "../integration/vice/live.ts";
import { readEnvelope } from "../kit.ts";

let acme: string | false = false;
try {
  findTool(ACME);
} catch {
  acme = "ACME is not installed";
}

const root = resolve(import.meta.dirname, "../..");
// npm and npx are .cmd shims on Windows, which spawn runs only through a shell.
const windows = process.platform === "win32";
const scratch = mkdtempSync(join(tmpdir(), "c64-re-tools-installed-"));
const npmCache = join(root, "node_modules", ".cache", "installed-test-npm");
let host: ChildProcess | undefined;
/** How long the Host Runtime gets to stop after the stop signal. */
const HOST_STOP_MS = 30_000;
after(async () => {
  try {
    if (host !== undefined && host.stdout !== null && !host.stdout.closed) {
      // npx exits on SIGTERM without passing it on, so signal its whole process
      // group, as Ctrl+C in a terminal does. The host holds stdout until it stops.
      const stopped = once(host.stdout, "close").then(() => true);
      // Windows has no process groups or SIGTERM: end the tree; the runtime's watchdog stops its VICE.
      if (windows) killTree(host.pid!);
      else signalGroup(host.pid!, "SIGTERM");
      if (!(await Promise.race([stopped, sleep(HOST_STOP_MS, false, { ref: false })]))) {
        // The host did not stop: end its whole group now, and fail by name.
        if (windows) killTree(host.pid!);
        else signalGroup(host.pid!, "SIGKILL");
        await Promise.race([stopped, sleep(5_000, false, { ref: false })]);
        assert.fail(`The Host Runtime did not stop within ${HOST_STOP_MS / 1000} seconds of its stop signal.`);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    // npx installs the tarball of each run into _npx again; only the downloads are worth keeping.
    rmSync(join(npmCache, "_npx"), { recursive: true, force: true });
  }
});

// npx and npm with a cache of their own.
const npmEnv = () => ({ ...process.env, npm_config_cache: npmCache, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" });
const sh = (command: string, args: string[], cwd: string) => {
  const run = spawnSync(command, args, { cwd, encoding: "utf8", env: npmEnv(), shell: windows && (command === "npm" || command === "npx") });
  assert.equal(run.status, 0, `${command} ${args.join(" ")}\n${run.stdout}\n${run.stderr}`);
  return run.stdout;
};

describe("the packed package works through npx", { skip: liveSkip }, () => {
  const project = join(scratch, "project");
  const skills = join(project, ".claude", "skills");
  let tarball = "";
  let address = "";
  const npx = (program: string) => ["-y", `--package=${tarball}`, program];
  const declared = () =>
    (JSON.parse(readFileSync(join(project, ".mcp.json"), "utf8")) as { mcpServers: Record<string, { command: string; args: string[] }> }).mcpServers["c64-re-tools"]!;

  before(
    async () => {
      // Pack; the CLI through npx installs the skills and the MCP declaration into a fresh project.
      sh("npm", ["pack", "--pack-destination", scratch], root);
      tarball = join(scratch, readdirSync(scratch).find((name) => name.endsWith(".tgz"))!);
      mkdirSync(project);
      sh("npx", [...npx("c64-re-tools"), "install", "--target", "claude"], project);
      // The Host Runtime through npx, with real VICE.
      host = spawn("npx", [...npx("c64-re-tools-host"), "--port", "0"], { cwd: scratch, env: { ...npmEnv(), ...liveEnv() }, stdio: ["ignore", "pipe", "inherit"], detached: !windows, shell: windows });
      const [line] = (await once(createInterface({ input: host.stdout! }), "line")) as [string];
      address = `127.0.0.1:${/:(\d+)$/.exec(line)![1]}`;
    },
    { timeout: 600_000 },
  );

  test("install puts every skill as plain files and the MCP declaration into the project", () => {
    assert.deepEqual(readdirSync(skills).sort(), readdirSync(join(root, "skills")).sort());
    for (const path of readdirSync(project, { recursive: true, encoding: "utf8" })) assert.equal(lstatSync(join(project, path)).isSymbolicLink(), false, `${path} is no link`);
    assert.deepEqual(declared(), mcpServerFor(process.platform));
  });

  test("the MCP through npx, as declared, drives a real VICE through the Host Runtime", { timeout: 300_000 }, async () => {
    const { command, args } = declared();
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
    const client = new Client({ name: "installed-acceptance", version: "0" });
    // As declared, with the packed tarball in place of @latest.
    const declaredArgs = args.map((arg) => (arg.startsWith("--package=") ? `--package=${tarball}` : arg));
    await client.connect(new StdioClientTransport({ command, args: declaredArgs, env: { ...env, ...npmEnv(), C64RT_HOST: address } as Record<string, string>, cwd: project, stderr: "inherit" }));
    try {
      const kernal = (await client.callTool({ name: "c64_memory_read", arguments: { address: "$fffc", size: 2 } })) as CallToolResult;
      assert.equal((kernal.structuredContent as { data: string }).data, "e2fc", "the reset vector of the real KERNAL");
    } finally {
      await client.close();
    }
  });

  test("a local skill script runs from its installed location", () => {
    const memmap = readEnvelope(sh(process.execPath, [...process.execArgv, join(skills, "c64-memory-map", "scripts", "memory-map.ts"), "at", "$d020"], project), 0).json as { addresses: Array<{ name: string }> };
    assert.equal(memmap.addresses[0]?.name, "EXTCOL");
  });

  test("a skill script assembles with ACME from its installed location", { skip: acme, timeout: 120_000 }, () => {
    cpSync(join(root, "test", "fixtures", "asm", "reconstructed"), join(project, "src"), { recursive: true });
    const assemble = spawnSync(process.execPath, [...process.execArgv, join(skills, "c64-assembler", "scripts", "assembler.ts"), "build", "src", "game.a", "--out", "build/game.prg"], {
      cwd: project,
      encoding: "utf8",
      env: { ...process.env, C64RT_HOST: address },
    });
    assert.equal(assemble.status, 0, assemble.stdout + assemble.stderr);
    assert.equal(readEnvelope(assemble.stdout, assemble.status).json.result, "PASS", assemble.stdout);
    assert.equal(readFileSync(join(project, "build", "game.prg")).readUInt16LE(0), 0x0801);
  });
});
