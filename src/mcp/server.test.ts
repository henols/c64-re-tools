import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { KeyTap } from "../c64-keys.ts";
import { STOP_AND_ASK, WireFailure } from "../protocol/messages.ts";
import { MAX_SEARCH_PATTERN, type Breakpoint, type BreakpointParams, type ExecutionParams, type JoystickState, type MemmapRange, type MemoryReadParams, type PointRemoved, type ProfileEntry, type MemoryWriteParams, type ObserveParams, type ObserveResult, type PressResult, type RegisterValues, type Registers, type RunTarget, type ViceOperations, type Watchpoint, type WatchpointParams } from "../protocol/vice.ts";
import { startTrace, TRACE_VARIABLE } from "../trace.ts";
import { linesText } from "./output.ts";
import { createMcpServer, type SessionSource, type ViceSessionApi } from "./server.ts";
import { debugTools } from "./tools/debug.ts";
import { executionTools } from "./tools/execution.ts";
import { inputTools } from "./tools/input.ts";
import { machineTools } from "./tools/machine.ts";
import { mediaTools } from "./tools/media.ts";
import { memoryTools } from "./tools/memory.ts";
import { videoTools } from "./tools/video.ts";

/** A project folder for the tools that take a path: the tests give its files by their absolute paths. */
const project = realpathSync(mkdtempSync(join(tmpdir(), "c64-re-tools-mcp-")));
mkdirSync(join(project, ".c64-re-tools"));
after(() => rmSync(project, { recursive: true, force: true }));
/** The absolute path of a file of the project. */
const at = (...parts: string[]) => join(project, ...parts);

/** The public tool list, in its order. */
const PUBLIC_TOOLS = [
  "c64_reset",
  "c64_warp",
  "c64_window",
  "c64_execution",
  "c64_run_until",
  "c64_breakpoint",
  "c64_watchpoint",
  "c64_cpu_history",
  "c64_trace",
  "c64_backtrace",
  "c64_profile",
  "c64_memmap",
  "c64_timing",
  "c64_memory_read",
  "c64_memory_write",
  "c64_memory_search",
  "c64_memory_compare",
  "c64_registers",
  "c64_disassemble",
  "c64_vicii",
  "c64_sprite",
  "c64_cia",
  "c64_sid",
  "c64_screen",
  "c64_observe",
  "c64_keyboard",
  "c64_press",
  "c64_joystick",
  "c64_autostart",
  "c64_program_load",
  "c64_disk_attach",
  "c64_rom",
  "c64_snapshot",
] as const;

const ALL_TOOLS = [...machineTools, ...executionTools, ...debugTools, ...memoryTools, ...videoTools, ...inputTools, ...mediaTools];

const REGISTERS: Registers = { pc: 0xe5cf, a: 0x42, x: 3, y: 0, sp: 0xf9, flags: { n: false, v: false, b: true, d: false, i: true, z: false, c: true } };

class FakeSession implements ViceSessionApi {
  reads: MemoryReadParams[] = [];
  spaces: string[] = [];
  failure: WireFailure | Error | undefined;

  async memoryRead(params: MemoryReadParams) {
    if (this.failure) throw this.failure;
    this.reads.push(params);
    return { address: params.address, data: "a9".repeat(params.size) };
  }

  async registersGet(space: "c64" | "drive8") {
    if (this.failure) throw this.failure;
    this.spaces.push(space);
    return REGISTERS;
  }

  searches: unknown[] = [];
  async memorySearch(params: ViceOperations["memorySearch"]["params"]) {
    this.searches.push(params);
    return { matches: [0x2100, 0x37a0] };
  }
  async memoryCompare(params: ViceOperations["memoryCompare"]["params"]) {
    this.searches.push(params);
    return { equal: false, differentBytes: 3, firstDifferences: [{ offset: 12, left: 4, right: 5 }] };
  }
  async disassemble(params: ViceOperations["disassemble"]["params"]) {
    return { instructions: [{ address: params.address, bytes: "a900", text: "LDA #$00" }] };
  }

  writes: MemoryWriteParams[] = [];
  async memoryWrite(params: MemoryWriteParams) {
    this.writes.push(params);
    return { address: params.address, bytesWritten: params.data.length / 2 };
  }

  registerWrites: Array<{ space: string; values: RegisterValues }> = [];
  async registersSet(space: "c64" | "drive8", values: RegisterValues) {
    this.registerWrites.push({ space, values });
    return { ...REGISTERS, ...values, flags: { ...REGISTERS.flags, ...values.flags } } as Registers;
  }

  typed: number[][] = [];
  async keyboard(petscii: Uint8Array) {
    this.typed.push([...petscii]);
    return { queuedBytes: petscii.length };
  }
  async joystick(state: JoystickState) {
    return state;
  }
  pressed: Array<{ taps: KeyTap[]; frames: number }> = [];
  pressResult: PressResult | undefined;
  async press(taps: KeyTap[], frames: number) {
    this.pressed.push({ taps, frames });
    return this.pressResult ?? { taps: taps.length, state: "running" as const };
  }

  points: unknown[] = [];
  breakpoint(params: Extract<BreakpointParams, { action: "list" }>): Promise<{ breakpoints: Breakpoint[] }>;
  breakpoint(params: Extract<BreakpointParams, { action: "remove" }>): Promise<PointRemoved>;
  breakpoint(params: Exclude<BreakpointParams, { action: "list" | "remove" }>): Promise<Breakpoint>;
  async breakpoint(params: BreakpointParams): Promise<Breakpoint | PointRemoved | { breakpoints: Breakpoint[] }> {
    this.points.push(params);
    if (params.action === "list") {
      const condition = { kind: "memory" as const, address: 0xc100, operator: "eq" as const, value: 7, space: "c64" as const, view: "cpu" as const };
      return { breakpoints: [{ id: 1, address: 0x2100, space: "c64" as const, enabled: true, condition }] };
    }
    if (params.action === "add") return { id: 1, address: params.address, space: params.space, enabled: true, ...(params.condition === undefined ? {} : { condition: params.condition }) };
    if (params.action === "remove") return { removed: true, id: params.id };
    return { id: params.id, address: 0x2100, space: "c64" as const, enabled: params.action !== "disable" };
  }
  watchpoint(params: Extract<WatchpointParams, { action: "list" }>): Promise<{ watchpoints: Watchpoint[] }>;
  watchpoint(params: Extract<WatchpointParams, { action: "remove" }>): Promise<PointRemoved>;
  watchpoint(params: Exclude<WatchpointParams, { action: "list" | "remove" }>): Promise<Watchpoint>;
  async watchpoint(params: WatchpointParams): Promise<Watchpoint | PointRemoved | { watchpoints: Watchpoint[] }> {
    this.points.push(params);
    if (params.action === "remove") return { removed: true, id: params.id };
    if (params.action === "add") {
      return { id: 2, address: params.address, size: params.size, access: params.access, space: params.space, enabled: true };
    }
    return { watchpoints: [] };
  }

  runs: unknown[] = [];
  async runUntil(params: { target: RunTarget; timeoutFrames: number }) {
    this.runs.push(params);
    return { reached: true, stopReason: "target" as const, state: "stopped" as const, pc: 0xc00b, space: "c64" as const };
  }

  async cpuHistory(params: { limit: number; space: string }) {
    const entry = { address: 0x2100, bytes: "a900", text: "LDA #$00", a: 0, x: 3, y: 0, sp: 249 };
    return { entries: [params.space === "c64" ? { ...entry, rasterLine: 100, rasterCycle: 20 } : entry] };
  }
  async backtrace() {
    return { frames: [{ address: 0x2100, returnAddress: 0x1980 }, { address: 0xfce2 }] };
  }
  async trace(params: { points: Array<{ kind: string; start: number; end: number }>; frames: number; maxHits: number }) {
    return { hits: [{ point: 0, pc: 0x09c1, bytes: "8d11d0", text: "STA $d011", a: 0x8b, x: 0, y: 0, sp: 0xf6, frame: 0, rasterLine: 279, rasterCycle: 22, address: 0xd011, value: 0x8b }], frames: params.frames, end: "frames" as const, pc: 0x0440 };
  }
  profiles: unknown[] = [];
  profile(params: { action: "read"; limit: number }): Promise<{ entries: ProfileEntry[] }>;
  profile(params: { action: "clear" }): Promise<{ cleared: boolean }>;
  async profile(params: ViceOperations["profile"]["params"]): Promise<ViceOperations["profile"]["result"]> {
    this.profiles.push(params);
    if (params.action === "clear") return { cleared: true };
    return { entries: [{ address: 0x2100, totalCycles: "125000", selfCycles: "82000", percent: 17.4 }] };
  }
  memmaps: unknown[] = [];
  memmapNext: number | undefined;
  memmap(params: Extract<ViceOperations["memmap"]["params"], { action: "read" }>): Promise<{ ranges: MemmapRange[]; next?: number }>;
  memmap(params: { action: "clear" }): Promise<{ cleared: boolean }>;
  async memmap(params: ViceOperations["memmap"]["params"]): Promise<ViceOperations["memmap"]["result"]> {
    this.memmaps.push(params);
    if (params.action === "clear") return { cleared: true };
    const ranges = [{ start: 0x2100, end: 0x213f, flags: 5 }];
    return this.memmapNext === undefined ? { ranges } : { ranges, next: this.memmapNext };
  }
  async timing(action: "start" | "read") {
    return action === "start" ? { started: true } : { cycles: "1234" };
  }

  async vicii() {
    return {
      rasterLine: 100,
      mode: "text" as const,
      screenAddress: 0x0400,
      graphicsAddress: 0x1000,
      scrollX: 0,
      scrollY: 3,
      borderColor: 14,
      backgroundColors: [6, 0, 0, 0],
    };
  }
  spriteRequests: number[][] = [];
  async sprites(indexes: number[]) {
    this.spriteRequests.push(indexes);
    const sprite = { x: 145, y: 96, enabled: true, color: 1, multicolor: false, expandX: false, expandY: false, behindBackground: false, dataAddress: 0x3000 };
    return { sprites: (indexes.length === 0 ? [0, 1, 2, 3, 4, 5, 6, 7] : indexes).map((index) => ({ index, ...sprite })) };
  }
  async cia(which: "1" | "2" | "both") {
    const chip = (id: 1 | 2) => ({
      id,
      portA: 0,
      portB: 0,
      ddrA: 0,
      ddrB: 0,
      timerA: 0,
      timerB: 0,
      latchA: 0,
      latchB: 0,
      interruptMask: 0,
      controlA: 0,
      controlB: 0,
      interruptStatus: 0,
      tod: { hours: 1, minutes: 0, seconds: 0, tenths: 0 },
    });
    return { chips: which === "both" ? [chip(1), chip(2)] : [chip(Number(which) as 1 | 2)] };
  }
  async sid() {
    const voice = (index: number) => ({ index, frequency: 0, pulseWidth: 0, control: 0, attackDecay: 0, sustainRelease: 0 });
    return { voices: [voice(1), voice(2), voice(3)], filter: { cutoff: 0, resonance: 0, routing: 0, mode: 0 }, volume: 15 };
  }

  observations: unknown[] = [];
  async observe(params: ObserveParams) {
    this.observations.push(params);
    const result: ObserveResult = {};
    if (params.registers !== undefined) result.registers = REGISTERS;
    if (params.memory !== undefined) result.memory = params.memory.map((range) => ({ address: range.address, data: "00".repeat(range.size) }));
    if (params.timing) result.timing = { rasterLine: 100, rasterCycle: 20 };
    if (params.screen) result.screen = { width: 384, height: 272, png: Buffer.from("png").toString("base64") };
    return result;
  }

  snapshots: unknown[] = [];
  async snapshot(params: ViceOperations["snapshot"]["params"]) {
    this.snapshots.push(params);
    if (params.action === "list") return { snapshots: ["before-boss"] };
    if (params.action === "save") return { saved: true, name: params.name };
    if (params.action === "restore") return { restored: true, state: "stopped" as const };
    return { removed: true };
  }
  restoredFiles: string[] = [];
  async snapshotExport(name: string) {
    return Buffer.from(`VSF of ${name}`);
  }
  async snapshotRestore(bytes: Uint8Array) {
    this.restoredFiles.push(Buffer.from(bytes).toString());
    return { restored: true, state: "stopped" as const };
  }

  baselines = new Set<string>();
  async screenCapture(baseline?: string) {
    if (baseline !== undefined) this.baselines.add(baseline);
    return { width: 384, height: 272, png: Buffer.from("png-bytes").toString("base64"), ...(baseline === undefined ? {} : { baseline }) };
  }
  compares: unknown[] = [];
  async screenCompare(params: ViceOperations["screenCompare"]["params"]) {
    this.compares.push(params);
    const result = { match: false, mismatchingPixels: 42, comparedPixels: 103168, mismatchRatio: 0.0004, bounds: { x: 112, y: 84, width: 18, height: 21 } };
    return params.includeDiff ? { ...result, diffPng: Buffer.from("diff").toString("base64") } : result;
  }
  async screenBaselines() {
    return { baselines: [...this.baselines] };
  }
  async screenDiscard(baseline: string) {
    this.baselines.delete(baseline);
    return { removed: true };
  }

  media: Array<[string, unknown]> = [];
  async programLoad(params: { path: string; address?: number }) {
    this.media.push(["programLoad", params]);
    return { state: "stopped" as const, loadAddress: params.address ?? 0x0801, size: 100 };
  }
  async autostart(params: { path: string; index: number; run: boolean }) {
    this.media.push(["autostart", params]);
    return { state: "running" as const };
  }
  async diskAttach(params: { path: string }) {
    this.media.push(["diskAttach", params]);
    return { attached: true };
  }
  async romSet(params: { kind: string; path: string }) {
    this.media.push(["romSet", params]);
    return { state: "running" as const };
  }

  executions: ExecutionParams[] = [];
  async execution(params: ExecutionParams) {
    if (this.failure) throw this.failure;
    this.executions.push(params);
    if (params.action === "resume") return { state: "running" as const };
    if (params.action === "step" || params.action === "next") return { state: "stopped" as const, pc: 0x2102, executed: params.count ?? 1 };
    return { state: "stopped" as const, pc: 0x2100 };
  }

  resets: Array<{ mode: string; run: boolean }> = [];
  async reset(params: { mode: "soft" | "hard"; run: boolean }) {
    this.resets.push(params);
    return params.run ? { state: "running" as const } : { state: "stopped" as const, pc: 0xfce2 };
  }

  warpState = false;
  async warp(enabled: boolean) {
    this.warpState = enabled;
    return { enabled };
  }

  windowOpen = false;
  async window(action: "open" | "close") {
    const moved = this.windowOpen !== (action === "open");
    this.windowOpen = action === "open";
    return { window: this.windowOpen, state: "running" as const, notCarried: moved ? ["cpu history"] : [] };
  }
}

async function connect(source: SessionSource): Promise<Client> {
  const server = createMcpServer({ tools: ALL_TOOLS, session: source });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

function errorOf(result: CallToolResult): { code: string; message: string } {
  assert.equal(result.isError, true, JSON.stringify(result));
  const first = result.content[0];
  assert.equal(first?.type, "text");
  return (JSON.parse((first as { text: string }).text) as { error: { code: string; message: string } }).error;
}

test("the server lists exactly the public tools with object input and output schemas", async () => {
  const client = await connect(async () => new FakeSession());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...PUBLIC_TOOLS].sort());
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.outputSchema?.type, "object");
    // c64_memory_read, c64_disassemble and c64_cpu_history can write a project file (out).
    const readOnly = [
      "c64_memory_search",
      "c64_memory_compare",
      "c64_vicii",
      "c64_sprite",
      "c64_cia",
      "c64_sid",
      "c64_backtrace",
      "c64_observe",
    ];
    assert.equal(tool.annotations?.readOnlyHint, readOnly.includes(tool.name), tool.name);
    assert.doesNotMatch(`${tool.description} ${JSON.stringify(tool.inputSchema)}`, /\bVICE\b|monitor|tcp|socket|session id|request/i);
  }
  const read = tools.find((tool) => tool.name === "c64_memory_read")!;
  assert.deepEqual((read.inputSchema.required as string[]).sort(), ["address", "size"]);
  await client.close();
});

test("every MCP tool that a skill names is a public tool", () => {
  const skills = resolve(import.meta.dirname, "../../skills");
  const docs = readdirSync(skills, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".md"));
  for (const doc of docs) {
    for (const [name] of readFileSync(join(skills, doc), "utf8").matchAll(/\bc64_[a-z][a-z_]*/g)) {
      assert.ok((PUBLIC_TOOLS as readonly string[]).includes(name), `${doc} names ${name}, which is not a tool`);
    }
  }
});

test("c64_memory_read takes canonical addresses and fills defaults", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const result = await call(client, "c64_memory_read", { address: "$E000", size: 3 });
  assert.deepEqual(result.structuredContent, { address: "$e000", size: 3, data: "a9a9a9" });
  assert.deepEqual(session.reads, [{ address: 0xe000, size: 3, space: "c64", view: "cpu" }]);
  await call(client, "c64_memory_read", { address: "$c000", size: 1, space: "drive8", view: "cpu" });
  assert.deepEqual(session.reads[1], { address: 0xc000, size: 1, space: "drive8", view: "cpu" });
  await client.close();
});

test("invalid input is an invalid-input error result that names the field", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  for (const [args, field] of [
    [{ address: "e000", size: 1 }, "address"],
    [{ address: "$e0000", size: 1 }, "address"],
    [{ address: "$e000", size: 0 }, "size"],
    [{ address: "$e000", size: 4097 }, "size"],
    [{ address: "$e000", size: 1, space: "drive9" }, "space"],
    [{ address: "$e000", size: 1, encoding: "ascii" }, "encoding"],
  ] as const) {
    const error = errorOf(await call(client, "c64_memory_read", args));
    assert.equal(error.code, "invalid-input");
    assert.match(error.message, new RegExp(field));
  }
  assert.equal(errorOf(await call(client, "c64_registers", { action: "write" })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_reboot")).code, "invalid-input");
  assert.deepEqual(session.reads, []);
  await client.close();
});

test("c64_registers read returns the frozen register shape", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const result = await call(client, "c64_registers", { action: "read" });
  assert.deepEqual(result.structuredContent, { ...REGISTERS, pc: "$e5cf" });
  await call(client, "c64_registers", { action: "read", space: "drive8" });
  assert.deepEqual(session.spaces, ["c64", "drive8"]);
  await client.close();
});

test("host and session failures keep their code and message", async () => {
  const session = new FakeSession();
  session.failure = new WireFailure("machine-state-lost", "The emulator stopped unexpectedly.");
  const client = await connect(async () => session);
  assert.deepEqual(errorOf(await call(client, "c64_registers", { action: "read" })), { code: "machine-state-lost", message: "The emulator stopped unexpectedly." });

  const unavailable = await connect(async () => {
    throw new WireFailure("machine-unavailable", "The c64-re-tools host runtime is not running.");
  });
  assert.equal(errorOf(await call(unavailable, "c64_registers", { action: "read" })).code, "machine-unavailable");
  await client.close();
  await unavailable.close();
});

test("an installation-incomplete error tells the agent to stop and ask the user", async () => {
  const broken = await connect(async () => {
    throw new WireFailure("installation-incomplete", "VICE (x64sc) is not installed on the host.");
  });
  assert.deepEqual(errorOf(await call(broken, "c64_registers", { action: "read" })), {
    code: "installation-incomplete",
    message: `VICE (x64sc) is not installed on the host. ${STOP_AND_ASK}`,
  });
  await broken.close();
});

test("an unexpected exception becomes operation-failed without internals", async () => {
  const session = new FakeSession();
  session.failure = new Error("ECONNRESET at /tmp/c64-re-tools-vice-x port 51234");
  const client = await connect(async () => session);
  const error = errorOf(await call(client, "c64_registers", { action: "read" }));
  assert.equal(error.code, "operation-failed");
  assert.doesNotMatch(error.message, /ECONNRESET|tmp|51234/);
  await client.close();
});

test("a result goes out in its output schema: an extra key is removed, and a result that does not fit fails", async () => {
  const lines: string[] = [];
  const session = new FakeSession();
  session.window = async () => ({ window: true, state: "running" as const, notCarried: [], hostPid: 4242 });
  const server = createMcpServer({ tools: ALL_TOOLS, session: async () => session, log: (line) => lines.push(line) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  const opened = await call(client, "c64_window", { action: "open" });
  assert.deepEqual(opened.structuredContent, { window: true, state: "running", notCarried: [] });
  assert.doesNotMatch((opened.content[0] as { text: string }).text, /hostPid|4242/);
  session.warp = async () => ({ enabled: "dancing" }) as never;
  const error = errorOf(await call(client, "c64_warp", { enabled: true }));
  assert.equal(error.code, "operation-failed");
  assert.doesNotMatch(error.message, /dancing|enabled/);
  assert.match(lines.join("\n"), /c64_warp gave a result outside its output schema: enabled:/);
  await client.close();
});

test("c64_execution passes the action through and formats the pc", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  assert.deepEqual((await call(client, "c64_execution", { action: "pause" })).structuredContent, { state: "stopped", pc: "$2100" });
  assert.deepEqual((await call(client, "c64_execution", { action: "step", count: 2 })).structuredContent, {
    state: "stopped",
    pc: "$2102",
    executed: 2,
  });
  assert.deepEqual((await call(client, "c64_execution", { action: "resume" })).structuredContent, { state: "running" });
  assert.deepEqual(session.executions, [
    { action: "pause", space: "c64" },
    { action: "step", space: "c64", count: 2 },
    { action: "resume", space: "c64" },
  ]);
  assert.equal(errorOf(await call(client, "c64_execution", { action: "step", count: 0 })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_execution", { action: "jump" })).code, "invalid-input");
  await client.close();
});

test("c64_reset defaults run to false and c64_warp echoes the mode", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  assert.deepEqual((await call(client, "c64_reset", { mode: "hard" })).structuredContent, { state: "stopped", pc: "$fce2" }, "a stopped reset gives the reset vector");
  assert.deepEqual((await call(client, "c64_reset", { mode: "soft", run: true })).structuredContent, { state: "running" });
  assert.deepEqual(session.resets, [
    { mode: "hard", run: false },
    { mode: "soft", run: true },
  ]);
  assert.equal(errorOf(await call(client, "c64_reset", {})).code, "invalid-input");
  assert.deepEqual((await call(client, "c64_warp", { enabled: true })).structuredContent, { enabled: true });
  assert.equal(session.warpState, true);
  await client.close();
});

test("c64_window opens and closes the window and passes on what did not move", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  assert.deepEqual((await call(client, "c64_window", { action: "open" })).structuredContent, { window: true, state: "running", notCarried: ["cpu history"] });
  assert.deepEqual((await call(client, "c64_window", { action: "open" })).structuredContent, { window: true, state: "running", notCarried: [] });
  assert.deepEqual((await call(client, "c64_window", { action: "close" })).structuredContent, { window: false, state: "running", notCarried: ["cpu history"] });
  assert.equal(errorOf(await call(client, "c64_window", { action: "toggle" })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_window", {})).code, "invalid-input");
  await client.close();
});

test("c64_memory_write takes hex in either case and reports bytes written", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  assert.deepEqual((await call(client, "c64_memory_write", { address: "$2000", data: "A9008D20D0" })).structuredContent, {
    address: "$2000",
    bytesWritten: 5,
  });
  assert.deepEqual(session.writes, [{ address: 0x2000, data: "a9008d20d0", space: "c64", view: "cpu" }]);
  for (const data of ["", "a", "zz", "a9 00"]) {
    assert.equal(errorOf(await call(client, "c64_memory_write", { address: "$2000", data })).code, "invalid-input", data);
  }
  await client.close();
});

test("c64_registers write writes only the named registers; read refuses values", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const result = await call(client, "c64_registers", { action: "write", values: { pc: "$2100", a: 1, flags: { c: false } } });
  assert.equal((result.structuredContent as { pc: string }).pc, "$2100");
  assert.deepEqual(session.registerWrites, [{ space: "c64", values: { pc: 0x2100, a: 1, flags: { c: false } } }]);
  assert.equal(errorOf(await call(client, "c64_registers", { action: "write" })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_registers", { action: "write", values: {} })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_registers", { action: "write", values: { flags: {} } })).code, "invalid-input");
  assert.equal(session.registerWrites.length, 1, "a write with no register value writes nothing");
  assert.equal(errorOf(await call(client, "c64_registers", { action: "write", values: { q: 1 } })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_registers", { action: "write", values: { a: 256 } })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_registers", { action: "read", values: { a: 1 } })).code, "invalid-input");
  await client.close();
});

test("media tools pass the absolute file and its project, and fill defaults", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  assert.deepEqual((await call(client, "c64_autostart", { path: at("releases", "game.d64") })).structuredContent, { state: "running" });
  assert.deepEqual((await call(client, "c64_program_load", { path: at("build", "game.prg"), address: "$C000" })).structuredContent, {
    state: "stopped",
    loadAddress: "$c000",
    size: 100,
  });
  assert.deepEqual((await call(client, "c64_disk_attach", { path: at("releases", "game.d64") })).structuredContent, { attached: true });
  await call(client, "c64_autostart", { path: at("releases", "game.d64"), index: 1 });
  assert.deepEqual((await call(client, "c64_rom", { kind: "kernal", path: at("roms", "kernal.bin") })).structuredContent, { state: "running" });
  const root = project;
  assert.deepEqual(session.media, [
    ["autostart", { path: at("releases", "game.d64"), index: 0, run: true, root }],
    ["programLoad", { path: at("build", "game.prg"), address: 0xc000, root }],
    ["diskAttach", { path: at("releases", "game.d64"), root }],
    ["autostart", { path: at("releases", "game.d64"), index: 2, run: true, root }],
    ["romSet", { kind: "kernal", path: at("roms", "kernal.bin"), root }],
  ]);
  assert.equal(errorOf(await call(client, "c64_disk_attach", { path: "" })).code, "invalid-input");
  await client.close();
});

test("c64_keyboard converts text, passes PETSCII through and refuses mixed or untypable input", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  assert.deepEqual((await call(client, "c64_keyboard", { mode: "text", text: "run\n" })).structuredContent, { queuedBytes: 4 });
  assert.deepEqual((await call(client, "c64_keyboard", { mode: "petscii", bytes: [147, 13] })).structuredContent, { queuedBytes: 2 });
  assert.deepEqual(session.typed, [
    [0x52, 0x55, 0x4e, 0x0d],
    [147, 13],
  ]);
  for (const args of [
    { mode: "text" },
    { mode: "text", text: "a", bytes: [1] },
    { mode: "petscii", bytes: [0] },
    { mode: "petscii", text: "a" },
    { mode: "text", text: "tab\t" },
    { mode: "text", text: "x".repeat(1025) },
  ]) {
    assert.equal(errorOf(await call(client, "c64_keyboard", args)).code, "invalid-input", JSON.stringify(args));
  }
  await client.close();
});

test("c64_press sends the taps of the keys, with frames 3 when the call gives none, and refuses keys the C64 does not have", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  assert.deepEqual((await call(client, "c64_press", { keys: "{LSHIFT+CBM}a" })).structuredContent, { taps: 2, state: "running" });
  assert.deepEqual((await call(client, "c64_press", { keys: "{STOP+RESTORE}", frames: 10 })).structuredContent, { taps: 1, state: "running" });
  assert.deepEqual(session.pressed, [
    { taps: [{ keys: [15, 61], restore: false }, { keys: [10], restore: false }], frames: 3 },
    { taps: [{ keys: [63], restore: true }], frames: 10 },
  ]);
  session.pressResult = { taps: 0, state: "stopped", stopReason: "breakpoint", pc: 0x2000, space: "c64", pointId: 1 };
  assert.deepEqual((await call(client, "c64_press", { keys: "{F1}" })).structuredContent, { taps: 0, state: "stopped", stopReason: "breakpoint", pc: "$2000", space: "c64", pointId: 1 });
  for (const args of [{ keys: "" }, { keys: "{F9}" }, { keys: "~" }, { keys: "{A+B+C+D+E}" }, { keys: "a", frames: 0 }, { keys: "a", frames: 3001 }, { keys: "a", hold: 3 }]) {
    assert.equal(errorOf(await call(client, "c64_press", args)).code, "invalid-input", JSON.stringify(args));
  }
  assert.match(errorOf(await call(client, "c64_press", { keys: "{F9}" })).message, /there is no key \{F9\}\. The keys in braces are \{F1\}/);
  assert.equal(session.pressed.length, 3, "a refused call sends nothing");
  await client.close();
});

test("c64_joystick echoes the held state and defaults fire to false", async () => {
  const client = await connect(async () => new FakeSession());
  assert.deepEqual((await call(client, "c64_joystick", { port: 2, direction: "left" })).structuredContent, { port: 2, direction: "left", fire: false });
  assert.equal(errorOf(await call(client, "c64_joystick", { port: 3, direction: "left" })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_joystick", { port: 1, direction: "north" })).code, "invalid-input");
  await client.close();
});

test("c64_screen capture returns the size and an image block", async () => {
  const client = await connect(async () => new FakeSession());
  const result = await call(client, "c64_screen", { action: "capture" });
  assert.deepEqual(result.structuredContent, { width: 384, height: 272 });
  assert.deepEqual(result.content[1], { type: "image", data: Buffer.from("png-bytes").toString("base64"), mimeType: "image/png" });
  await client.close();
});

test("c64_breakpoint passes typed conditions through and checks fields per action", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const added = await call(client, "c64_breakpoint", {
    action: "add",
    address: "$2100",
    condition: { kind: "register", register: "a", operator: "eq", value: 66 },
  });
  assert.deepEqual(added.structuredContent, {
    id: 1,
    address: "$2100",
    space: "c64",
    enabled: true,
    condition: { kind: "register", register: "a", operator: "eq", value: 66 },
  });
  assert.deepEqual(session.points[0], {
    action: "add",
    address: 0x2100,
    space: "c64",
    condition: { kind: "register", register: "a", operator: "eq", value: 66 },
  });
  assert.deepEqual((await call(client, "c64_breakpoint", { action: "list" })).structuredContent, {
    breakpoints: [{ id: 1, address: "$2100", space: "c64", enabled: true, condition: { kind: "memory", address: "$c100", operator: "eq", value: 7, space: "c64", view: "cpu" } }],
  });
  assert.deepEqual((await call(client, "c64_breakpoint", { action: "disable", id: 1 })).structuredContent, {
    id: 1,
    address: "$2100",
    space: "c64",
    enabled: false,
  });
  assert.deepEqual((await call(client, "c64_breakpoint", { action: "remove", id: 1 })).structuredContent, { removed: true, id: 1 });
  for (const args of [
    { action: "add" },
    { action: "remove" },
    { action: "list", id: 1 },
    { action: "remove", id: 1, address: "$1000" },
    { action: "add", address: "$1000", condition: { kind: "register", register: "a", operator: "eq", value: 1, extra: 1 } },
    { action: "add", address: "$1000", condition: "A == 1" },
  ]) {
    assert.equal(errorOf(await call(client, "c64_breakpoint", args)).code, "invalid-input", JSON.stringify(args));
  }
  await client.close();
});

test("c64_watchpoint takes start and end, fills end and space, and needs access", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const added = await call(client, "c64_watchpoint", {
    action: "add",
    start: "$c020",
    access: "write",
    condition: { kind: "memory", address: "$c020", operator: "eq", value: 3 },
  });
  assert.deepEqual(added.structuredContent, { id: 2, start: "$c020", end: "$c020", access: "write", space: "c64", enabled: true });
  assert.deepEqual(session.points[0], {
    action: "add",
    address: 0xc020,
    size: 1,
    access: "write",
    space: "c64",
    condition: { kind: "memory", address: 0xc020, operator: "eq", value: 3, space: "c64", view: "cpu" },
  });
  assert.equal(errorOf(await call(client, "c64_watchpoint", { action: "add", start: "$c020" })).code, "invalid-input");
  assert.deepEqual((await call(client, "c64_watchpoint", { action: "remove", id: 2 })).structuredContent, { removed: true, id: 2 });
  assert.equal(errorOf(await call(client, "c64_watchpoint", { action: "add", start: "$c020", end: "$c01f", access: "read" })).code, "invalid-input", "end before start");
  assert.equal(errorOf(await call(client, "c64_watchpoint", { action: "add", start: "$c000", end: "$cfff", access: "read" })).code, "invalid-input", "more bytes than a watchpoint covers");
  assert.equal(errorOf(await call(client, "c64_watchpoint", { action: "add", address: "$c020", access: "read" })).code, "invalid-input", "address is the field of a breakpoint");
  await client.close();
});

test("c64_run_until fills the timeout and passes typed targets", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const result = await call(client, "c64_run_until", { target: { kind: "address", address: "$c00b" } });
  assert.deepEqual(result.structuredContent, { reached: true, stopReason: "target", state: "stopped", pc: "$c00b", space: "c64" });
  await call(client, "c64_run_until", { target: { kind: "memory", address: "$c020", operator: "eq", value: 3 }, timeoutFrames: 10 });
  await call(client, "c64_run_until", { target: { kind: "raster", line: 100, cycle: 20 } });
  assert.deepEqual(session.runs, [
    { target: { kind: "address", address: 0xc00b, space: "c64" }, timeoutFrames: 3000 },
    { target: { kind: "memory", address: 0xc020, operator: "eq", value: 3, space: "c64", view: "cpu" }, timeoutFrames: 10 },
    { target: { kind: "raster", line: 100, cycle: 20 }, timeoutFrames: 3000 },
  ]);
  for (const args of [
    { target: { kind: "address" } },
    { target: { kind: "pc", address: "$c000" } },
    { target: { kind: "raster", line: 1 }, timeoutFrames: 30001 },
  ]) {
    assert.equal(errorOf(await call(client, "c64_run_until", args)).code, "invalid-input", JSON.stringify(args));
  }
  await client.close();
});

test("tool descriptions keep to the STE length and punctuation rules", () => {
  for (const tool of ALL_TOOLS) {
    assert.doesNotMatch(tool.description, /;/, `${tool.name}: STE bans the semicolon`);
    // Split at a full stop that ends a sentence (not one inside "$c000" or a file extension).
    for (const sentence of tool.description.split(/\.\s+/)) {
      const words = sentence.split(/\s+/).filter((word) => word !== "");
      assert.ok(words.length <= 25, `${tool.name}: a sentence has ${words.length} words: ${sentence}`);
    }
    assert.doesNotMatch(tool.description, /\bcolour|running or stopped/, `${tool.name}: use the field spelling and the run-state sentence`);
  }
});

test("field descriptions and refusals keep to the STE punctuation rule", async () => {
  const client = await connect(async () => new FakeSession());
  for (const tool of (await client.listTools()).tools) {
    assert.doesNotMatch(JSON.stringify(tool.inputSchema), /"description":"[^"]*;/, `${tool.name}: STE bans the semicolon`);
  }
  for (const [name, args] of [
    ["c64_memory_read", { address: "c000", size: 0 }],
    ["c64_keyboard", { mode: "text", text: "x".repeat(1025) }],
    ["c64_memory_search", { start: "$0000", pattern: Array.from({ length: MAX_SEARCH_PATTERN + 1 }, () => "a9").join(" ") }],
  ] as const) {
    const { message } = errorOf(await call(client, name, args));
    assert.doesNotMatch(message, /;/, `${name}: ${message}`);
  }
  await client.close();
});

test("memory search parses the pattern and fills end and maxResults", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const result = await call(client, "c64_memory_search", { start: "$0800", pattern: "A9 ?? 8d 20 d0" });
  assert.deepEqual(result.structuredContent, { matches: ["$2100", "$37a0"] });
  assert.deepEqual(session.searches[0], { start: 0x0800, end: 0xffff, pattern: [0xa9, null, 0x8d, 0x20, 0xd0], space: "c64", view: "cpu", maxResults: 100 });
  for (const pattern of ["", "a9 ?", "a9,8d", "?? ??", "a9  8d x"]) {
    assert.equal(errorOf(await call(client, "c64_memory_search", { start: "$0800", pattern })).code, "invalid-input", pattern);
  }
  await client.close();
});

test("a range shorter than the pattern has no match, and end must not be lower than start", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  assert.deepEqual((await call(client, "c64_memory_search", { start: "$fffe", pattern: "00 00 00" })).structuredContent, { matches: [] });
  assert.deepEqual((await call(client, "c64_memory_search", { start: "$1000", end: "$1001", pattern: "00 00 00" })).structuredContent, { matches: [] });
  assert.equal(session.searches.length, 0, "VICE gets no search that it refuses");
  assert.deepEqual((await call(client, "c64_memory_search", { start: "$0800", pattern: "a9", maxResults: 2 })).structuredContent, { matches: ["$2100", "$37a0"], truncated: true });
  assert.deepEqual((await call(client, "c64_memory_search", { start: "$0800", pattern: "a9", maxResults: 3 })).structuredContent, { matches: ["$2100", "$37a0"] });
  assert.match(errorOf(await call(client, "c64_memory_search", { start: "$1000", end: "$0fff", pattern: "00" })).message, /end is lower than start/);
  await client.close();
});

test("a wrong out is refused before the server asks for a session", async () => {
  let sessions = 0;
  const client = await connect(async () => {
    sessions++;
    return new FakeSession();
  });
  assert.equal(errorOf(await call(client, "c64_memory_read", { address: "$1000", size: 4, out: "dumps/mem.bin" })).code, "invalid-input");
  assert.equal(sessions, 0, "no session for a refused out");
  // An action that takes no out names that, not the path.
  assert.equal(errorOf(await call(client, "c64_snapshot", { action: "restore", name: "a", out: "relative.vsf" })).message, "out is not used with action restore.");
  assert.equal(errorOf(await call(client, "c64_memmap", { action: "clear", out: "x.bin" })).message, "out is not used with action clear.");
  assert.equal(sessions, 0, "no session for these refusals");
  await client.close();
});

test("a tool that another tool calls checks its out too, before any work", async () => {
  const session = new FakeSession();
  const read = memoryTools.find((tool) => tool.name === "c64_memory_read")!;
  await assert.rejects(read.run({ address: 0x1000, size: 4, space: "c64", view: "cpu", out: "dumps/mem.bin" }, session), (error: unknown) => error instanceof WireFailure && error.code === "invalid-input");
  assert.deepEqual(session.reads, [], "no memory was read");
  const written = (await read.run({ address: 0x1000, size: 4, space: "c64", view: "cpu", out: at("direct", "mem.bin") }, session)) as Record<string, unknown>;
  assert.equal(written.out, at("direct", "mem.bin"));
});

test("refusals name the rule that the call broke", async () => {
  const client = await connect(async () => new FakeSession());
  const message = async (name: string, args: Record<string, unknown>) => errorOf(await call(client, name, args)).message;
  assert.match(await message("c64_watchpoint", { action: "add", address: "$d016", access: "write" }), /Unrecognized key.*The fields are action, .*start, end/);
  assert.equal(await message("c64_memmap", { action: "read", out: at("x.bin"), maxRanges: 3 }), "maxRanges is not used with out.");
  assert.equal(await message("c64_snapshot", { action: "restore", name: "a", file: at("a.vsf") }), "Action restore takes name or file, not both.");
  assert.match(await message("c64_snapshot", { action: "restore" }), /needs name .* or file/);
  assert.match(await message("c64_program_load", { path: at("releases", "game.d64") }), /is a disk image \(\.d64\), not a PRG\. Use c64_autostart/);
  assert.match(await message("c64_program_load", { path: at("README.md") }), /a PRG has the extension \.prg or no extension, not \.md/);
  assert.match(await message("c64_sid", { voice: 1 }), /Unrecognized key.*The tool takes no fields$/);
  assert.match(await message("c64_joystick", { port: 3, direction: "up" }), /port must be the number 1 or 2/);
  assert.match(await message("c64_autostart", { path: at("releases", "game.prg"), index: 0 }), /A \.prg file has no directory: leave out index/);
  assert.equal(await message("c64_registers", { action: "write", values: { flags: { q: true } } }), 'values.flags: Unrecognized key: "q"');
  await client.close();
});

test("a line file of no lines is empty", () => {
  assert.equal(linesText([]), "");
  assert.equal(linesText(["a", "b"]), "a\nb\n");
});

test("memory compare and disassemble shape their results", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const compared = await call(client, "c64_memory_compare", { left: { address: "$2000" }, right: { address: "$3000", view: "ram" }, size: 256 });
  assert.deepEqual(compared.structuredContent, { equal: false, differentBytes: 3, firstDifferences: [{ offset: 12, left: "04", right: "05" }] });
  assert.deepEqual(session.searches[0], {
    left: { address: 0x2000, space: "c64", view: "cpu" },
    right: { address: 0x3000, space: "c64", view: "ram" },
    size: 256,
  });
  const listing = await call(client, "c64_disassemble", { address: "$2100", count: 1 });
  assert.deepEqual(listing.structuredContent, { instructions: [{ address: "$2100", bytes: "a900", text: "LDA #$00" }] });
  await client.close();
});

test("chip tools format addresses and fill defaults", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const vicii = (await call(client, "c64_vicii")).structuredContent as Record<string, unknown>;
  assert.equal(vicii.screenAddress, "$0400");
  assert.equal(vicii.graphicsAddress, "$1000");
  const all = (await call(client, "c64_sprite")).structuredContent as { sprites: Array<{ dataAddress: string }> };
  assert.equal(all.sprites.length, 8);
  assert.equal(all.sprites[0]!.dataAddress, "$3000");
  await call(client, "c64_sprite", { sprites: [0, 1] });
  assert.deepEqual(session.spriteRequests, [[], [0, 1]]);
  assert.equal(errorOf(await call(client, "c64_sprite", { sprites: [8] })).code, "invalid-input");
  assert.equal(((await call(client, "c64_cia")).structuredContent as { chips: unknown[] }).chips.length, 2);
  assert.equal(((await call(client, "c64_cia", { cia: "2" })).structuredContent as { chips: Array<{ id: number }> }).chips[0]!.id, 2);
  assert.equal(((await call(client, "c64_sid")).structuredContent as { volume: number }).volume, 15);
  await client.close();
});

test("history, backtrace and timing format addresses and keep optional fields absent", async () => {
  const client = await connect(async () => new FakeSession());
  const history = (await call(client, "c64_cpu_history")).structuredContent as { entries: Array<Record<string, unknown>> };
  assert.deepEqual(history.entries[0], { address: "$2100", bytes: "a900", text: "LDA #$00", a: 0, x: 3, y: 0, sp: 249, rasterLine: 100, rasterCycle: 20 });
  const drive = (await call(client, "c64_cpu_history", { space: "drive8" })).structuredContent as { entries: Array<Record<string, unknown>> };
  assert.equal("rasterLine" in drive.entries[0]!, false);
  assert.deepEqual((await call(client, "c64_backtrace")).structuredContent, { frames: [{ address: "$2100", returnAddress: "$1980" }, { address: "$fce2" }] });
  assert.deepEqual((await call(client, "c64_timing", { action: "read" })).structuredContent, { cycles: "1234" });
  assert.equal(errorOf(await call(client, "c64_cpu_history", { limit: 201 })).code, "invalid-input");
  await client.close();
});

test("profile and memmap format addresses and fill read defaults", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  assert.deepEqual((await call(client, "c64_profile")).structuredContent, {
    entries: [{ address: "$2100", totalCycles: "125000", selfCycles: "82000", percent: 17.4 }],
  });
  assert.deepEqual((await call(client, "c64_profile", { action: "clear" })).structuredContent, { cleared: true });
  assert.deepEqual(session.profiles, [{ action: "read", limit: 20 }, { action: "clear" }]);
  assert.equal(errorOf(await call(client, "c64_profile", { action: "clear", limit: 5 })).code, "invalid-input");
  assert.deepEqual((await call(client, "c64_memmap", { action: "read" })).structuredContent, {
    ranges: [{ start: "$2100", end: "$213f", execute: true, read: true, write: false, in: ["ram"] }],
  });
  assert.deepEqual((await call(client, "c64_memmap", { action: "clear" })).structuredContent, { cleared: true });
  assert.deepEqual(session.memmaps, [{ action: "read", start: 0, end: 0xffff, maxRanges: 256 }, { action: "clear" }]);
  assert.equal(errorOf(await call(client, "c64_memmap", { action: "clear", start: "$1000" })).code, "invalid-input");
  session.memmapNext = 0x2140;
  assert.deepEqual((await call(client, "c64_memmap", { action: "read", maxRanges: 1 })).structuredContent, {
    ranges: [{ start: "$2100", end: "$213f", execute: true, read: true, write: false, in: ["ram"] }],
    truncated: true,
    next: "$2140",
  });
  await client.close();
});

test("c64_screen baselines: capture, compare with a diff image, list and remove", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const captured = await call(client, "c64_screen", { action: "capture", baseline: "title-original" });
  assert.deepEqual(captured.structuredContent, { width: 384, height: 272, baseline: "title-original" });
  assert.deepEqual((await call(client, "c64_screen", { action: "list" })).structuredContent, { baselines: ["title-original"] });
  const compared = await call(client, "c64_screen", { action: "compare", baseline: "title-original", includeDiff: true, mask: [{ x: 250, y: 20, width: 80, height: 16 }] });
  assert.deepEqual(compared.structuredContent, { match: false, mismatchingPixels: 42, comparedPixels: 103168, mismatchRatio: 0.0004, bounds: { x: 112, y: 84, width: 18, height: 21 } });
  assert.deepEqual(compared.content[1], { type: "image", data: Buffer.from("diff").toString("base64"), mimeType: "image/png" });
  assert.deepEqual(session.compares[0], { baseline: "title-original", maxMismatchRatio: 0, mask: [{ x: 250, y: 20, width: 80, height: 16 }], includeDiff: true });
  const plain = await call(client, "c64_screen", { action: "compare", baseline: "title-original" });
  assert.equal(plain.content.length, 1, "no image without includeDiff");
  assert.deepEqual((await call(client, "c64_screen", { action: "remove", baseline: "title-original" })).structuredContent, { removed: true });
  for (const args of [
    { action: "compare" },
    { action: "remove" },
    { action: "list", baseline: "x" },
    { action: "capture", baseline: "has space" },
    { action: "capture", mask: [] },
  ]) {
    assert.equal(errorOf(await call(client, "c64_screen", args)).code, "invalid-input", JSON.stringify(args));
  }
  await client.close();
});

test("c64_snapshot needs a name except for list", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  assert.deepEqual((await call(client, "c64_snapshot", { action: "save", name: "before-boss" })).structuredContent, { saved: true, name: "before-boss" });
  assert.deepEqual((await call(client, "c64_snapshot", { action: "restore", name: "before-boss" })).structuredContent, { restored: true, state: "stopped" });
  assert.deepEqual((await call(client, "c64_snapshot", { action: "list" })).structuredContent, { snapshots: ["before-boss"] });
  assert.equal(errorOf(await call(client, "c64_snapshot", { action: "save" })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_snapshot", { action: "list", name: "x" })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_snapshot", { action: "save", name: "../x" })).code, "invalid-input");
  await client.close();
});

test("c64_observe returns only the asked parts and an image for the screen", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const result = await call(client, "c64_observe", { registers: "c64", memory: [{ address: "$c020", size: 2 }], timing: true, screen: true });
  assert.deepEqual(result.structuredContent, {
    registers: { ...REGISTERS, pc: "$e5cf" },
    memory: [{ address: "$c020", data: "0000" }],
    timing: { rasterLine: 100, rasterCycle: 20 },
    screen: { width: 384, height: 272 },
  });
  assert.equal(result.content[1]?.type, "image");
  assert.deepEqual(session.observations[0], {
    registers: "c64",
    memory: [{ address: 0xc020, size: 2, space: "c64", view: "cpu" }],
    screen: true,
    timing: true,
  });
  assert.equal(errorOf(await call(client, "c64_observe", {})).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_observe", { vicii: false })).code, "invalid-input");
  await client.close();
});

test("with C64RT_TRACE every tool call leaves one trace line with its name, arguments, time and outcome", async () => {
  const dir = mkdtempSync(join(tmpdir(), "c64-re-tools-mcp-trace-"));
  try {
    const on = startTrace("mcp", { env: { [TRACE_VARIABLE]: dir } });
    const client = await connect(async () => new FakeSession());
    await call(client, "c64_registers", { action: "read" });
    await call(client, "no_such_tool", { a: 1 });
    await client.close();

    const calls = readFileSync(on.file!, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((event) => event.event === "tool.call");
    assert.equal(calls.length, 2);
    const [read, missing] = calls as [Record<string, unknown>, Record<string, unknown>];
    assert.equal(read.name, "c64_registers");
    assert.equal(read.ok, true);
    assert.equal(typeof read.ms, "number");
    assert.equal(typeof read.result, "object");
    assert.equal(missing.name, "no_such_tool");
    assert.deepEqual(missing.args, { a: 1 });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "invalid-input");
  } finally {
    startTrace("mcp", { env: {} });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("out writes memory, a listing, the history and a screen to project files, and gives their absolute paths", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);

  const dump = (await call(client, "c64_memory_read", { address: "$1000", size: 5000, out: at("dumps", "mem.bin") })).structuredContent as Record<string, unknown>;
  assert.deepEqual({ ...dump, sha256: undefined }, { address: "$1000", size: 5000, out: at("dumps", "mem.bin"), bytes: 5000, sha256: undefined });
  assert.deepEqual(session.reads.map((read) => [read.address, read.size]), [[0x1000, 4096], [0x2000, 904]]);
  assert.deepEqual(readFileSync(join(project, "dumps", "mem.bin")), Buffer.alloc(5000, 0xa9));
  assert.equal(errorOf(await call(client, "c64_memory_read", { address: "$1000", size: 5000 })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_memory_read", { address: "$f000", size: 8192, out: at("x.bin") })).code, "invalid-input");

  const listing = (await call(client, "c64_disassemble", { address: "$1000", count: 3, out: at("listing.txt") })).structuredContent as Record<string, unknown>;
  assert.equal(listing.count, 3);
  assert.equal(readFileSync(join(project, "listing.txt"), "utf8"), "$1000  a9 00     LDA #$00\n$1002  a9 00     LDA #$00\n$1004  a9 00     LDA #$00\n");
  assert.equal(errorOf(await call(client, "c64_disassemble", { address: "$1000", count: 300 })).code, "invalid-input");
  await call(client, "c64_disassemble", { address: "$1000", count: 2, out: at("listing.json") });
  assert.deepEqual(JSON.parse(readFileSync(join(project, "listing.json"), "utf8")), [
    { address: "$1000", bytes: "a900", text: "LDA #$00" },
    { address: "$1002", bytes: "a900", text: "LDA #$00" },
  ]);

  const history = (await call(client, "c64_cpu_history", { out: at("history.txt") })).structuredContent as Record<string, unknown>;
  assert.equal(history.count, 1);
  assert.equal(readFileSync(join(project, "history.txt"), "utf8"), "$2100  a9 00     LDA #$00         a=00 x=03 y=00 sp=f9  line 100 cycle 20\n");

  const shot = await call(client, "c64_screen", { action: "capture", out: at("screens", "title.png") });
  assert.equal((shot.structuredContent as Record<string, unknown>).out, at("screens", "title.png"));
  assert.ok(!(shot.content as Array<{ type: string }>).some((part) => part.type === "image"), "no image in the context");
  assert.equal(readFileSync(join(project, "screens", "title.png"), "utf8"), "png-bytes");
  await call(client, "c64_screen", { action: "compare", baseline: "b", out: at("screens", "diff.png") });
  assert.equal(readFileSync(join(project, "screens", "diff.png"), "utf8"), "diff");
  await client.close();
});

test("in a working folder with projects below it, a tool takes the absolute path of a file in one of them", async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "c64-re-tools-mcp-workspace-")));
  for (const name of ["a", "b"]) mkdirSync(join(workspace, name, ".c64-re-tools"), { recursive: true });
  const home = process.cwd();
  process.chdir(workspace);
  try {
    const session = new FakeSession();
    const client = await connect(async () => session);
    await call(client, "c64_memory_read", { address: "$1000", size: 4, out: join(workspace, "a", "dumps", "mem.bin") });
    assert.deepEqual(readFileSync(join(workspace, "a", "dumps", "mem.bin")), Buffer.alloc(4, 0xa9));
    await call(client, "c64_snapshot", { action: "save", name: "room0", out: join(workspace, "b", "snapshots", "room0.vsf") });
    await call(client, "c64_snapshot", { action: "restore", file: join(workspace, "b", "snapshots", "room0.vsf") });
    assert.deepEqual(session.restoredFiles, ["VSF of room0"]);
    await call(client, "c64_autostart", { path: join(workspace, "b", "releases", "game.prg") });
    assert.deepEqual(session.media.at(-1), ["autostart", { path: join(workspace, "b", "releases", "game.prg"), index: 0, run: true, root: join(workspace, "b") }]);
    // A file of no project: the workspace root holds the projects.
    const refused = errorOf(await call(client, "c64_memory_read", { address: "$1000", size: 4, out: join(workspace, "dumps", "mem.bin") }));
    assert.equal(refused.code, "invalid-input");
    assert.match(refused.message, /Give a file in one of them\.$/);
    assert.ok(!existsSync(join(workspace, "dumps")), "nothing is written at the workspace root");
    assert.equal(errorOf(await call(client, "c64_memory_read", { address: "$1000", size: 4, out: join(workspace, "a", "x.bin"), project: "a" })).code, "invalid-input", "no tool takes project");
    await client.close();
  } finally {
    process.chdir(home);
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("c64_memmap writes a coverage map with out and gives a summary", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const written = (await call(client, "c64_memmap", { action: "read", start: "$2000", end: "$21ff", out: at("coverage", "run.bin") })).structuredContent as Record<string, unknown>;
  assert.equal(written.bytes, 0x200);
  const map = readFileSync(join(project, "coverage", "run.bin"));
  assert.equal(map[0x100], 5, "$2100 is RAM read and execute");
  assert.equal(map[0x0ff], 0);
  // The fake memory is all $a9 (LDA #imm, two bytes): 64 instruction starts at $2100-$213f.
  assert.deepEqual((await call(client, "c64_memmap", { action: "summary" })).structuredContent, {
    ram: { executed: 64, read: 64, written: 0 },
    rom: { executed: 0, read: 0 },
    io: { executed: 0, read: 0, written: 0 },
    code: [{ start: "$2100", end: "$2140" }],
    writtenAndExecuted: [],
  });
  assert.equal(errorOf(await call(client, "c64_memmap", { action: "summary", out: at("x.bin") })).code, "invalid-input");
  await client.close();
});

test("c64_snapshot writes a snapshot file with out and restores one with file", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const saved = (await call(client, "c64_snapshot", { action: "save", name: "room0", out: at("snapshots", "room0.vsf") })).structuredContent as Record<string, unknown>;
  assert.deepEqual([saved.saved, saved.name, saved.out], [true, "room0", at("snapshots", "room0.vsf")]);
  assert.equal(readFileSync(join(project, "snapshots", "room0.vsf"), "utf8"), "VSF of room0");
  assert.deepEqual((await call(client, "c64_snapshot", { action: "restore", file: at("snapshots", "room0.vsf") })).structuredContent, { restored: true, state: "stopped" });
  assert.deepEqual(session.restoredFiles, ["VSF of room0"]);
  for (const args of [
    { action: "restore", file: at("snapshots", "room0.vsf"), name: "room0" },
    { action: "restore", out: at("x.vsf"), name: "room0" },
    { action: "remove", name: "room0", file: at("x.vsf") },
  ]) {
    assert.equal(errorOf(await call(client, "c64_snapshot", args)).code, "invalid-input", JSON.stringify(args));
  }
  assert.equal(errorOf(await call(client, "c64_snapshot", { action: "restore", file: at("missing.vsf") })).code, "not-found");
  await client.close();
});

test("c64_trace takes points with an optional end and gives the hits with $ addresses", async () => {
  const client = await connect(async () => new FakeSession());
  const traced = (await call(client, "c64_trace", { points: [{ kind: "write", start: "$d011" }], frames: 100 })).structuredContent;
  assert.deepEqual(traced, {
    end: "frames",
    frames: 100,
    pc: "$0440",
    count: 1,
    summary: {
      addresses: 1,
      byAddress: [{ address: "$d011", kind: "write", hits: 1, values: [0x8b], pcs: [{ pc: "$09c1", hits: 1 }] }],
      pcs: 1,
      byPc: [{ pc: "$09c1", text: "STA $d011", hits: 1, firstHit: 0, lastHit: 0 }],
    },
    hits: [{ point: 0, pc: "$09c1", bytes: "8d11d0", text: "STA $d011", a: 0x8b, x: 0, y: 0, sp: 0xf6, frame: 0, rasterLine: 279, rasterCycle: 22, address: "$d011", value: 0x8b }],
  });
  assert.equal(errorOf(await call(client, "c64_trace", { points: [{ kind: "write", start: "$d011", end: "$d010" }], frames: 1 })).code, "invalid-input");
  assert.equal(errorOf(await call(client, "c64_trace", { points: [], frames: 1 })).code, "invalid-input");
  await client.close();
});

test("c64_trace with out writes all hits to the file and gives none in the result, but the summary of all hits", async () => {
  const client = await connect(async () => new FakeSession());
  try {
    const traced = (await call(client, "c64_trace", { points: [{ kind: "write", start: "$d011" }], frames: 100, out: at("trace.jsonl") })).structuredContent as Record<string, unknown>;
    assert.deepEqual([traced.count, traced.out, "hits" in traced, (traced.summary as { pcs: number }).pcs], [1, at("trace.jsonl"), false, 1]);
    assert.equal(JSON.parse(readFileSync(join(project, "trace.jsonl"), "utf8")).pc, "$09c1");
  } finally {
    await client.close();
  }
});

test("c64_run_until gives the observation and the history at the stop in one call", async () => {
  const session = new FakeSession();
  const client = await connect(async () => session);
  const plain = (await call(client, "c64_run_until", { target: { kind: "address", address: "$c00b" } })).structuredContent as Record<string, unknown>;
  assert.equal("observed" in plain || "history" in plain, false, "without them the result is as before");
  const both = (await call(client, "c64_run_until", { target: { kind: "address", address: "$c00b" }, observe: { registers: "c64", memory: [{ address: "$d011", size: 1 }], timing: true }, history: 1 })).structuredContent as {
    pc: string;
    observed: { registers: { pc: string }; memory: Array<{ address: string; data: string }>; timing: unknown };
    history: Array<{ address: string }>;
  };
  assert.equal(both.pc, "$c00b");
  assert.deepEqual(both.observed.memory, [{ address: "$d011", data: "00" }]);
  assert.deepEqual(both.observed.timing, { rasterLine: 100, rasterCycle: 20 });
  assert.equal(both.history[0]!.address, "$2100");
  assert.equal(session.observations.length, 1, "one observation, after the stop");
  await client.close();
});
