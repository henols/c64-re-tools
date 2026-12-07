// Real-VICE checks for screen capture: the visible frame, and that it follows
// what the C64 draws.

import assert from "node:assert/strict";
import { after, test } from "node:test";

import { ProcessSupervisor } from "@henols/c64-core/native/processes.ts";
import type { ViceSessionHandle } from "@henols/vice-host/server.ts";
import { viceSessionFactory } from "@henols/vice-host/vice/session.ts";
import type { VideoStandard } from "@henols/c64-core/protocol/messages.ts";
import { readPng } from "@henols/c64-core/graphics.testkit.ts";
import { liveEnv, liveLog, liveSkip } from "./live.ts";

const sessions: ViceSessionHandle[] = [];
after(async () => {
  await Promise.all(sessions.map((session) => session.close()));
});

async function open(videoStandard: VideoStandard): Promise<ViceSessionHandle> {
  const supervisor = new ProcessSupervisor();
  supervisor.installExitGuard();
  const session = await viceSessionFactory({ supervisor, env: liveEnv(), log: liveLog })({ videoStandard });
  sessions.push(session);
  return session;
}

async function capture(session: ViceSessionHandle) {
  const shot = await session.handle("screenCapture", {});
  return { ...shot, image: readPng(Buffer.from(shot.png, "base64")) };
}

test("a PAL capture is the 384x272 bordered frame and follows the border colour", { skip: liveSkip, timeout: 90_000 }, async () => {
  const session = await open("pal");
  await session.handle("reset", { mode: "hard", run: true });
  const deadline = Date.now() + 20_000;
  // After the KERNAL draws the start screen: light blue border (14), blue window (6).
  let shot = await capture(session);
  while (shot.image.pixels[36 * 384 + 32] !== 6 && Date.now() < deadline) shot = await capture(session);
  assert.equal(shot.width, 384);
  assert.equal(shot.height, 272);
  assert.equal(shot.image.pixels[0], 14, "border");
  assert.equal(shot.image.pixels[36 * 384 + 32], 6, "window");
  assert.equal(shot.image.pixels[35 * 384 + 31], 14, "the pixel before the window is border");

  // Turn the border red; the next drawn frame shows it.
  await session.handle("execution", { action: "pause", space: "c64" });
  await session.handle("memoryWrite", { address: 0xd020, data: "02", space: "c64", view: "cpu" });
  await session.handle("execution", { action: "resume", space: "c64" });
  shot = await capture(session);
  while (shot.image.pixels[0] !== 2 && Date.now() < deadline + 10_000) shot = await capture(session);
  assert.equal(shot.image.pixels[0], 2);
  assert.deepEqual(shot.image.palette[2]!.length, 3);
  assert.equal((await session.handle("status", {})).state, "running");
});

test("an NTSC capture is 384x247", { skip: liveSkip, timeout: 90_000 }, async () => {
  const session = await open("ntsc");
  const shot = await capture(session);
  assert.equal(shot.width, 384);
  assert.equal(shot.height, 247);
});

test("a baseline matches the same screen and finds a border change", { skip: liveSkip, timeout: 90_000 }, async () => {
  const session = await open("pal");
  await session.handle("runUntil", { target: { kind: "address", address: 0xe5cd, space: "c64" }, timeoutFrames: 500 });
  await session.handle("execution", { action: "advance-frames", count: 2, space: "c64" });
  const baseline = readPng(Buffer.from((await session.handle("screenCapture", { baseline: "ready" })).png, "base64"));
  await session.handle("execution", { action: "advance-frames", count: 1, space: "c64" });
  const same = await session.handle("screenCompare", { baseline: "ready", maxMismatchRatio: 0, mask: [{ x: 32, y: 36, width: 320, height: 200 }], includeDiff: false });
  assert.deepEqual(same, { match: true, mismatchingPixels: 0, comparedPixels: 384 * 272 - 320 * 200, mismatchRatio: 0 }, "the border alone is stable (the cursor blinks inside)");

  await session.handle("memoryWrite", { address: 0xd020, data: "02", space: "c64", view: "cpu" });
  await session.handle("execution", { action: "advance-frames", count: 2, space: "c64" });
  const changed = await session.handle("screenCompare", { baseline: "ready", maxMismatchRatio: 0, mask: [{ x: 32, y: 36, width: 320, height: 200 }], includeDiff: true });
  assert.equal(changed.match, false);
  // Every pixel outside the mask that showed the old border colour now differs.
  let border = 0;
  for (let y = 0; y < 272; y++) {
    for (let x = 0; x < 384; x++) {
      const masked = x >= 32 && x < 352 && y >= 36 && y < 236;
      if (!masked && baseline.pixels[y * 384 + x] === baseline.pixels[0]) border++;
    }
  }
  assert.equal(changed.mismatchingPixels, border);
  assert.deepEqual(changed.bounds, { x: 0, y: 0, width: 384, height: 272 });
  const diff = readPng(Buffer.from(changed.diffPng!, "base64"));
  assert.deepEqual(diff.palette[diff.pixels[0]!], [255, 0, 255], "a border pixel is marked");
  assert.deepEqual(await session.handle("screenBaselines", {}), { baselines: ["ready"] });
});
