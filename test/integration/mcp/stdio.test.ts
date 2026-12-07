// c64-re-tools-mcp from this checkout over real stdio, against a real Host Runtime
// server with a stub session. Proves the MCP opens one session at start,
// passes the video standard, retries a host that was not up yet, and ends
// the session when the harness closes it.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { startHostServer, type HostServer, type ViceSessionFactory } from "../../../src/host/server.ts";
import { freePort } from "../../../src/host/vice/process.ts";
import { debugTools } from "../../../src/mcp/tools/debug.ts";
import { executionTools } from "../../../src/mcp/tools/execution.ts";
import { inputTools } from "../../../src/mcp/tools/input.ts";
import { machineTools } from "../../../src/mcp/tools/machine.ts";
import { mediaTools } from "../../../src/mcp/tools/media.ts";
import { memoryTools } from "../../../src/mcp/tools/memory.ts";
import { videoTools } from "../../../src/mcp/tools/video.ts";
import { startMcp, waitFor } from "../../kit.ts";

/** Every tool of the tool groups: the MCP server registers each one. The server tests pin which tools the groups have. */
const TOOLS = [...machineTools, ...executionTools, ...debugTools, ...memoryTools, ...videoTools, ...inputTools, ...mediaTools].map((tool) => tool.name).sort();

interface StubState {
  opened: string[];
  closed: number;
  received?: Buffer[];
}

function stub(state: StubState): ViceSessionFactory {
  return async ({ videoStandard }) => {
    state.opened.push(videoStandard);
    return {
      async handle(op, params, attachments) {
        if (op === "warp") return { enabled: (params as { enabled: boolean }).enabled } as never;
        if (op === "programLoad") {
          state.received = attachments ?? [];
          return { state: "stopped", loadAddress: 0x0801, size: (attachments?.[0]?.length ?? 2) - 2 } as never;
        }
        throw new Error("not in this stub");
      },
      async close() {
        state.closed++;
      },
    };
  };
}

const servers: HostServer[] = [];
// A test that fails before its close still ends its MCP process, or the run waits for it.
const clients: Client[] = [];
after(async () => {
  await Promise.all(clients.map((client) => client.close()));
  await Promise.all(servers.map((server) => server.close()));
});

async function mcp(port: number, env: Record<string, string> = {}, cwd?: string): Promise<Client> {
  const { client } = await startMcp(`127.0.0.1:${port}`, { env, stderr: "ignore", ...(cwd === undefined ? {} : { cwd }) });
  clients.push(client);
  return client;
}

/** One call that needs the session: warp mode off. */
async function call(client: Client): Promise<CallToolResult> {
  return (await client.callTool({ name: "c64_warp", arguments: { enabled: false } })) as CallToolResult;
}

test("the MCP opens one session at start and closes it when the harness disconnects", async () => {
  const state: StubState = { opened: [], closed: 0 };
  const server = await startHostServer({ port: 0, createViceSession: stub(state) });
  servers.push(server);
  const client = await mcp(server.port, { C64RT_VIDEO: "ntsc" });
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), TOOLS);
  assert.deepEqual((await call(client)).structuredContent, { enabled: false });
  await call(client);
  assert.deepEqual(state.opened, ["ntsc"], "one MCP process must own exactly one session");
  await client.close();
  await waitFor(() => state.closed === 1, "the session closed");
});

test("a host that starts after the MCP is used on the next tool call", async () => {
  const port = await freePort();
  const client = await mcp(port);
  const first = await call(client);
  assert.equal(first.isError, true);
  assert.equal(JSON.parse((first.content[0] as { text: string }).text).error.code, "machine-unavailable");

  const state: StubState = { opened: [], closed: 0 };
  servers.push(await startHostServer({ port, createViceSession: stub(state) }));
  assert.equal((await call(client)).isError, undefined);
  assert.equal(state.opened.length, 1);
  await client.close();
  await waitFor(() => state.closed === 1, "the session closed");
});

test("after the host comes back, the next call opens a new session", async () => {
  const port = await freePort();
  const code = (result: CallToolResult) => (result.isError === true ? JSON.parse((result.content[0] as { text: string }).text).error.code : "ok");
  const host = async (state: StubState) => {
    const server = await startHostServer({ port, createViceSession: stub(state) });
    servers.push(server);
    return server;
  };

  // The session that the MCP opens at start served no call: after a host restart the next call goes on without a word.
  const first: StubState = { opened: [], closed: 0 };
  const server = await host(first);
  const client = (await startMcp(`127.0.0.1:${port}`, { stderr: "inherit" })).client;
  clients.push(client);
  try {
    await waitFor(() => first.opened.length === 1, "the session opened at start");
    await server.close();
    const second: StubState = { opened: [], closed: 0 };
    await host(second);
    assert.equal(code(await call(client)), "ok");
    assert.equal(second.opened.length, 1);
  } finally {
    await client.close();
  }
});

test("a bad C64RT_VIDEO is reported to the caller", async () => {
  const state: StubState = { opened: [], closed: 0 };
  const server = await startHostServer({ port: 0, createViceSession: stub(state) });
  servers.push(server);
  const client = await mcp(server.port, { C64RT_VIDEO: "secam" });
  const result = await call(client);
  assert.equal(JSON.parse((result.content[0] as { text: string }).text).error.code, "installation-incomplete");
  assert.equal(state.opened.length, 0);
  await client.close();
});

test("the MCP reads a file by its absolute path, and only its bytes reach the host", async () => {
  const project = mkdtempSync(join(tmpdir(), "c64-re-tools-project-"));
  try {
    mkdirSync(join(project, "build"));
    const prg = Buffer.from([0x01, 0x08, 0xa9, 0x00, 0x60]);
    writeFileSync(join(project, "build", "game.prg"), prg);
    const state: StubState = { opened: [], closed: 0 };
    const server = await startHostServer({ port: 0, createViceSession: stub(state) });
    servers.push(server);
    const client = await mcp(server.port, {}, project);
    const result = (await client.callTool({ name: "c64_program_load", arguments: { path: join(project, "build", "game.prg") } })) as CallToolResult;
    assert.deepEqual(result.structuredContent, { state: "stopped", loadAddress: "$0801", size: 3 });
    assert.deepEqual(state.received, [prg]);
    const missing = (await client.callTool({ name: "c64_program_load", arguments: { path: join(project, "build", "none.prg") } })) as CallToolResult;
    assert.equal(JSON.parse((missing.content[0] as { text: string }).text).error.code, "not-found");
    await client.close();
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

