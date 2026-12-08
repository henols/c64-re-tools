import assert from "node:assert/strict";
import { after, test } from "node:test";

import { startHostServer, type HostServer } from "../../../src/host/server.ts";
import { formatDoctor, runDoctor } from "../../../src/cli/doctor.ts";

const servers: HostServer[] = [];
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

async function serve(options: { vice?: { version: string; revision?: number } }): Promise<string> {
  const server = await startHostServer({
    port: 0,
    createViceSession: async () => {
      throw new Error("doctor must not start a VICE session");
    },
    ...options,
  });
  servers.push(server);
  return `127.0.0.1:${server.port}`;
}

test("doctor passes and starts no session", async () => {
  const host = await serve({ vice: { version: "3.10", revision: 46000 } });
  const lines = await runDoctor({ env: { C64RT_HOST: host } });
  assert.deepEqual(lines.map((line) => line.ok), [true, true, true]);
  assert.match(formatDoctor(lines), /VICE 3\.10 r46000/);
});

test("doctor names an unreachable host", async () => {
  const host = await serve({});
  const server = servers.pop()!;
  await server.close();
  const lines = await runDoctor({ env: { C64RT_HOST: host } });
  assert.equal(lines[0]!.ok, false);
  assert.match(lines[0]!.text, new RegExp(host.replace(".", "\\.")));
});

test("doctor fails a VICE that is too old", async () => {
  const host = await serve({ vice: { version: "3.9" } });
  const lines = await runDoctor({ env: { C64RT_HOST: host } });
  assert.equal(lines[2]!.ok, false);
  assert.match(lines[2]!.text, /too old/);
});

test("doctor fails a host that does not tell its VICE", async () => {
  const host = await serve({});
  const lines = await runDoctor({ env: { C64RT_HOST: host } });
  assert.equal(lines[2]!.ok, false);
});
