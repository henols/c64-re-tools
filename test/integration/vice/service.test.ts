// Against real VICE: the service duties. A client that disconnects leaves no
// VICE behind, a stop signal stops every VICE, and the smoke command passes
// with the token and shows that a client with no token is refused.
// Opt-in with C64RT_LIVE_VICE=/absolute/path/to/x64sc.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import { ViceSessionClient } from "../../../src/host-client/vice-session.ts";
import { runSmoke } from "../../../src/cli/smoke.ts";
import { waitFor } from "../../kit.ts";
import { LIVE_VICE, liveEnv, liveSkip, startHost, stopHosts, viceChildren } from "./live.ts";

after(stopHosts);

test("a client that disconnects leaves no VICE, and a stop signal stops all of them", { skip: liveSkip, timeout: 120_000 }, async () => {
  const host = await startHost({ ...liveEnv(), C64RT_HOST_TOKEN: "secret" });
  const env = { ...process.env, C64RT_HOST: host.address, C64RT_HOST_TOKEN: "secret" };
  const first = await ViceSessionClient.open({ videoStandard: "pal", env });
  const second = await ViceSessionClient.open({ videoStandard: "pal", env });
  assert.equal(viceChildren(host.process.pid!).length, 2);
  await first.close();
  await waitFor(() => viceChildren(host.process.pid!).length === 1, "VICE exit after a client closed", 20_000);
  assert.ok(second);
  const code = await host.stop();
  if (process.platform !== "win32") assert.equal(code, 0);
  assert.equal(viceChildren(host.process.pid!).length, 0);
});

test("the smoke command passes with the token, and a client with no token is refused", { skip: liveSkip, timeout: 120_000 }, async () => {
  const host = await startHost({ ...liveEnv(), C64RT_HOST_TOKEN: "secret" });
  const env = { ...process.env, C64RT_HOST: host.address, C64RT_HOST_TOKEN: "secret" };
  const steps = await runSmoke({ env });
  assert.ok(steps.every((step) => step.ok), JSON.stringify(steps));
  const refused = await runSmoke({ env, expectRefused: true });
  assert.ok(refused.every((step) => step.ok), JSON.stringify(refused));
});

test("a ROM that a client gives replaces the KERNAL of its session only", { skip: liveSkip, timeout: 120_000 }, async () => {
  const host = await startHost(liveEnv());
  const env = { ...process.env, C64RT_HOST: host.address };
  const romDirectory = join(dirname(dirname(LIVE_VICE!)), "share", "vice", "C64");
  const kernal = readdirSync(romDirectory).find((name) => name.startsWith("kernal-"))!;
  const bytes = readFileSync(join(romDirectory, kernal));
  const marker = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const patched = Buffer.from(bytes);
  marker.copy(patched, 0x1100);
  const project = mkdtempSync(join(tmpdir(), "c64rt-rom-"));
  try {
    writeFileSync(join(project, "kernal.bin"), patched);
    const read = async (client: ViceSessionClient) => (await client.memoryRead({ address: 0xf100, size: 4, space: "c64", view: "cpu" })).data;
    const plain = await ViceSessionClient.open({ videoStandard: "pal", env });
    const custom = await ViceSessionClient.open({ videoStandard: "pal", env });
    assert.notEqual(await read(custom), marker.toString("hex"));
    assert.deepEqual(await custom.romSet({ kind: "kernal", path: "kernal.bin", root: project }), { state: "running" });
    assert.equal(await read(custom), marker.toString("hex"));
    assert.notEqual(await read(plain), marker.toString("hex"), "another session keeps its own KERNAL");
    assert.equal(viceChildren(host.process.pid!).length, 2, "the old VICE of the session is gone");
    await plain.close();
    await custom.close();
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
