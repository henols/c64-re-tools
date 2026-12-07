import assert from "node:assert/strict";
import { after, test } from "node:test";

import { startHostServer, type HostServer } from "../../../src/host/server.ts";
import { formatDoctor, runDoctor } from "../../../src/cli/doctor.ts";

const servers: HostServer[] = [];
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

async function serve(options: { token?: string; vice?: { version: string; revision?: number } }): Promise<string> {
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

test("doctor passes with the right token and starts no session", async () => {
  const host = await serve({ token: "secret", vice: { version: "3.10", revision: 46000 } });
  const lines = await runDoctor({ env: { C64RT_HOST: host, C64RT_HOST_TOKEN: "secret" } });
  assert.deepEqual(lines.map((line) => line.ok), [true, true, true, true]);
  assert.match(formatDoctor(lines), /VICE 3\.10 r46000/);
  assert.ok(!formatDoctor(lines).includes("secret"));
});

test("doctor refuses a wrong token and does not print it", async () => {
  const host = await serve({ token: "secret", vice: { version: "3.10", revision: 46000 } });
  const lines = await runDoctor({ env: { C64RT_HOST: host, C64RT_HOST_TOKEN: "guess-123" } });
  assert.deepEqual(lines.map((line) => [line.step, line.ok]), [["reach", true], ["auth", false], ["protocol", false], ["vice", false]]);
  assert.ok(!formatDoctor(lines).includes("guess-123") && !formatDoctor(lines).includes("secret"));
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
  assert.equal(lines[3]!.ok, false);
  assert.match(lines[3]!.text, /too old/);
});

test("doctor fails a host that does not tell its VICE", async () => {
  const host = await serve({});
  const lines = await runDoctor({ env: { C64RT_HOST: host } });
  assert.equal(lines[3]!.ok, false);
});
