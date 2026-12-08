// `c64-re-tools smoke`: an end-to-end check of a Host Runtime, local or remote.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isRefusal } from "../errors.ts";
import { TOKEN_REFUSED } from "../protocol/messages.ts";
import { ViceSessionClient } from "../host-client/vice-session.ts";

export interface SmokeStep {
  step: string;
  ok: boolean;
  text: string;
}

export interface SmokeOptions {
  env?: NodeJS.ProcessEnv;
  /** Check that a client without the token is refused, instead of the session steps. */
  expectRefused?: boolean;
}

const PNG_SIGNATURE = "89504e470d0a1a0a";
const LOAD_ADDRESS = 0xc000;
const PROGRAM = [0xde, 0xad, 0xbe, 0xef];

const text = (error: unknown) => (isRefusal(error) || error instanceof Error ? error.message : String(error));

/** A client with no token must be refused with the token message, and the host must start no emulator for it. */
async function checkRefused(env: NodeJS.ProcessEnv): Promise<SmokeStep[]> {
  const withoutToken = { ...env };
  delete withoutToken.C64RT_HOST_TOKEN;
  try {
    const client = await ViceSessionClient.open({ videoStandard: "pal", env: withoutToken });
    await client.close();
    return [{ step: "refused", ok: false, text: "the host accepted a client with no token" }];
  } catch (error) {
    if (text(error) === TOKEN_REFUSED.message) return [{ step: "refused", ok: true, text: "a client with no token was refused" }];
    return [{ step: "refused", ok: false, text: `the client failed, but not with the token refusal: ${text(error)}` }];
  }
}

/**
 * Starts a session, loads a small PRG, reads it back from memory, captures the
 * screen and stops the session. Stops at the first step that fails.
 */
export async function runSmoke(options: SmokeOptions = {}): Promise<SmokeStep[]> {
  const env = options.env ?? process.env;
  if (options.expectRefused) return checkRefused(env);
  const steps: SmokeStep[] = [];
  const fail = (step: string, error: unknown) => {
    steps.push({ step, ok: false, text: text(error) });
    return steps;
  };
  let client: ViceSessionClient;
  try {
    client = await ViceSessionClient.open({ videoStandard: "pal", env });
    steps.push({ step: "start", ok: true, text: "a VICE session started" });
  } catch (error) {
    return fail("start", error);
  }
  const scratch = mkdtempSync(join(tmpdir(), "c64-re-tools-smoke-"));
  try {
    writeFileSync(join(scratch, "smoke.prg"), Buffer.from([LOAD_ADDRESS & 0xff, LOAD_ADDRESS >> 8, ...PROGRAM]));
    try {
      const loaded = await client.programLoad({ path: "smoke.prg", root: scratch });
      if (loaded.loadAddress !== LOAD_ADDRESS || loaded.size !== PROGRAM.length) throw new Error(`the host loaded ${loaded.size} bytes at ${loaded.loadAddress}`);
      steps.push({ step: "load", ok: true, text: `a PRG loaded at $${LOAD_ADDRESS.toString(16)}` });
    } catch (error) {
      return fail("load", error);
    }
    try {
      const read = await client.memoryRead({ address: LOAD_ADDRESS, size: PROGRAM.length, space: "c64", view: "ram" });
      const expected = Buffer.from(PROGRAM).toString("hex");
      if (read.data !== expected) throw new Error(`memory has ${read.data}, not ${expected}`);
      steps.push({ step: "memory", ok: true, text: "the memory holds the loaded bytes" });
    } catch (error) {
      return fail("memory", error);
    }
    try {
      const shot = await client.screenCapture();
      if (Buffer.from(shot.png, "base64").subarray(0, 8).toString("hex") !== PNG_SIGNATURE) throw new Error("the screenshot is not a PNG image");
      steps.push({ step: "screenshot", ok: true, text: `a ${shot.width}x${shot.height} screenshot` });
    } catch (error) {
      return fail("screenshot", error);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    try {
      await client.close();
      if (steps.every((step) => step.ok)) steps.push({ step: "stop", ok: true, text: "the session stopped" });
    } catch (error) {
      steps.push({ step: "stop", ok: false, text: text(error) });
    }
  }
  return steps;
}

export function formatSmoke(steps: readonly SmokeStep[]): string {
  return steps.map((step) => `${step.ok ? "ok  " : "FAIL"} ${step.step}: ${step.text}`).join("\n");
}
