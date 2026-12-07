// Against real VICE through the Host Runtime and the MCP: load a fixture PRG, run, send input, run until a known address,
// advance an exact frame count, read memory and registers, capture the
// screen. The scenario runs twice and gives identical results, with no
// wall-clock waits anywhere in it.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { readPng } from "@henols/c64-core/graphics.testkit.ts";
import { checkViceStarts } from "@henols/vice-host/vice/process.ts";
import { viceFlaws } from "../../../src/native/discover.ts";
import { ProcessSupervisor } from "@henols/c64-core/native/processes.ts";
import { FRAMES_SEEN, joystickCounterPrg, LEFT_SEEN } from "../../fixtures/prg/joystick-counter.ts";
import { startMcp } from "../../kit.ts";
import { liveEnv, liveSkip, startHost, stopHosts } from "./live.ts";

const project = mkdtempSync(join(tmpdir(), "c64-re-tools-scenario-"));
after(async () => {
  try {
    await stopHosts();
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

async function tool(client: Client, name: string, args: Record<string, unknown> = {}): Promise<{ result: Record<string, unknown>; raw: CallToolResult }> {
  const raw = (await client.callTool({ name, arguments: args })) as CallToolResult;
  assert.notEqual(raw.isError, true, `${name}: ${JSON.stringify(raw.content)}`);
  return { result: raw.structuredContent as Record<string, unknown>, raw };
}

const hex = (value: number) => `$${value.toString(16).padStart(4, "0")}`;

/** The scenario. Every step is driven by emulated time, so two runs must agree exactly. */
async function scenario(client: Client) {
  // The reset stops at the reset vector and says where.
  assert.deepEqual((await tool(client, "c64_reset", { mode: "hard" })).result, { state: "stopped", pc: "$fce2" });
  const loaded = (await tool(client, "c64_program_load", { path: join(project, "build", "counter.prg") })).result;
  assert.deepEqual(loaded, { state: "stopped", loadAddress: "$c000", size: joystickCounterPrg.length - 2 });
  await tool(client, "c64_registers", { action: "write", values: { pc: "$c000" } });
  await tool(client, "c64_joystick", { port: 2, direction: "left" });

  const reached = (await tool(client, "c64_run_until", { target: { kind: "address", address: hex(LEFT_SEEN) }, timeoutFrames: 10 })).result;
  assert.deepEqual(reached, { reached: true, stopReason: "target", state: "stopped", pc: hex(LEFT_SEEN), space: "c64" });

  const advanced = (await tool(client, "c64_execution", { action: "advance-frames", count: 20 })).result;
  assert.deepEqual(advanced, { state: "stopped", pc: hex(LEFT_SEEN), space: "c64", advancedFrames: 20, stopReason: "frames" });

  const counters = (await tool(client, "c64_memory_read", { address: hex(FRAMES_SEEN), size: 2 })).result;
  // One frame to reach the target, then 20 more; left was held for the 20.
  assert.deepEqual(counters, { address: "$c100", size: 2, data: "1514" });
  const registers = (await tool(client, "c64_registers", { action: "read" })).result;

  const screen = await tool(client, "c64_screen", { action: "capture" });
  const image = (screen.raw.content as Array<{ type: string; data?: string }>).find((block) => block.type === "image")!;
  const png = Buffer.from(image.data!, "base64");
  assert.equal(readPng(png).pixels[0], 2, "the border is red while left is held");

  await tool(client, "c64_joystick", { port: 2, direction: "center" });
  await tool(client, "c64_execution", { action: "advance-frames", count: 5 });
  const after = (await tool(client, "c64_memory_read", { address: hex(FRAMES_SEEN), size: 2 })).result;
  // Five more frames. The INC at LEFT_SEEN that the stop interrupted still runs once; then left is no longer seen.
  assert.equal(after.data, "1a15");
  return { loaded, reached, advanced, counters, registers, png: png.toString("base64"), after };
}

test("a scenario of load, input, run-until, frame advance, reads and a capture gives the same results twice", { skip: liveSkip, timeout: 180_000 }, async (t) => {
  mkdirSync(join(project, "build"));
  writeFileSync(join(project, "build", "counter.prg"), joystickCounterPrg);
  // The version as the host reads it: a VICE whose known flaw breaks the joystick refuses it.
  const supervisor = new ProcessSupervisor();
  supervisor.installExitGuard();
  const joystickBroken = viceFlaws(await checkViceStarts({ supervisor, env: liveEnv() })).some((flaw) => flaw.breaks.includes("joystick"));

  const host = await startHost();
  const { client } = await startMcp(host.address, { cwd: project });
  try {
    if (joystickBroken) {
      const refused = (await client.callTool({ name: "c64_joystick", arguments: { port: 2, direction: "left" } })) as CallToolResult;
      const text = JSON.stringify(refused.content);
      assert.equal(refused.isError, true);
      assert.match(text, /not-implemented/);
      assert.doesNotMatch(text, /VICE|3\.\d+|#2202/, "the agent learns no VICE version");
      t.skip("this VICE has a flaw that breaks the joystick: c64_joystick is not implemented");
      return;
    }
    const first = await scenario(client);
    const second = await scenario(client);
    assert.deepEqual(second, first);
  } finally {
    await client.close();
    await host.stop();
  }
});
