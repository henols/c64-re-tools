// Real-VICE checks for execution control, reset and warp (src/host/vice/session.ts).

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { WireFailure } from "@henols/c64-core/protocol/messages.ts";
import { ProcessSupervisor } from "@henols/c64-core/native/processes.ts";
import { viceSessionFactory } from "@henols/vice-host/vice/session.ts";
import type { ViceSessionHandle } from "@henols/vice-host/server.ts";
import { liveEnv, liveLog, liveSkip } from "./live.ts";

let session: ViceSessionHandle;
before(async () => {
  if (liveSkip !== false) return;
  const supervisor = new ProcessSupervisor();
  supervisor.installExitGuard();
  session = await viceSessionFactory({ supervisor, env: liveEnv(), log: liveLog })({ videoStandard: "pal" });
});
after(async () => {
  await session?.close();
});

test("pause stops with a pc, status agrees, and resume runs again", { skip: liveSkip, timeout: 60_000 }, async () => {
  const paused = await session.handle("execution", { action: "pause", space: "c64" });
  assert.equal(paused.state, "stopped");
  assert.ok(paused.pc !== undefined);
  const status = await session.handle("status", {});
  assert.deepEqual(status, { state: "stopped", videoStandard: "pal", warp: false, window: false, cartridge: false, pc: paused.pc, space: "c64" });
  // A stopped CPU does not move between reads.
  assert.equal((await session.handle("registersGet", { space: "c64" })).pc, paused.pc);
  assert.deepEqual(await session.handle("execution", { action: "resume", space: "c64" }), { state: "running" });
  assert.deepEqual(await session.handle("status", {}), { state: "running", videoStandard: "pal", warp: false, window: false, cartridge: false });
});

test("a hard reset without run stops at the KERNAL reset entry", { skip: liveSkip, timeout: 60_000 }, async () => {
  assert.deepEqual(await session.handle("reset", { mode: "hard", run: false }), { state: "stopped", pc: 0xfce2 });
  const status = await session.handle("status", {});
  assert.equal(status.state, "stopped");
  assert.equal(status.pc, 0xfce2, "the stock KERNAL reset vector points at $fce2");
});

test("step and next execute from the reset entry deterministically", { skip: liveSkip, timeout: 60_000 }, async () => {
  await session.handle("reset", { mode: "hard", run: false });
  // $fce2: LDX #$ff; SEI; TXS; CLD; JSR $fd02 ...
  const one = await session.handle("execution", { action: "step", count: 1, space: "c64" });
  assert.deepEqual(one, { state: "stopped", pc: 0xfce4, executed: 1 });
  assert.equal((await session.handle("registersGet", { space: "c64" })).x, 0xff);
  const three = await session.handle("execution", { action: "step", count: 3, space: "c64" });
  assert.deepEqual(three, { state: "stopped", pc: 0xfce7, executed: 3 });
  // $fce7 is JSR $fd02; next runs the whole subroutine.
  const next = await session.handle("execution", { action: "next", count: 1, space: "c64" });
  assert.deepEqual(next, { state: "stopped", pc: 0xfcea, executed: 1 });
  // Same again after another reset: same results.
  await session.handle("reset", { mode: "hard", run: false });
  assert.deepEqual(await session.handle("execution", { action: "step", count: 4, space: "c64" }), { state: "stopped", pc: 0xfce7, executed: 4 });
});

test("warp turns on and off and keeps the run state", { skip: liveSkip, timeout: 60_000 }, async () => {
  await session.handle("execution", { action: "resume", space: "c64" });
  assert.deepEqual(await session.handle("warp", { enabled: true }), { enabled: true });
  assert.deepEqual(await session.handle("status", {}), { state: "running", videoStandard: "pal", warp: true, window: false, cartridge: false });
  await session.handle("execution", { action: "pause", space: "c64" });
  await session.handle("warp", { enabled: false });
  const status = await session.handle("status", {});
  assert.equal(status.warp, false);
  assert.equal(status.state, "stopped");
});

test("stepping the drive CPU is refused with the reason", { skip: liveSkip, timeout: 60_000 }, async () => {
  for (const action of ["step", "next", "until-return"] as const) {
    await assert.rejects(
      session.handle("execution", { action, space: "drive8", ...(action === "until-return" ? {} : { count: 1 }) }),
      (error: unknown) => error instanceof WireFailure && error.code === "unsupported-in-space" && /single instruction/.test(error.message),
    );
  }
});

test("run-until with a drive8 address tells when the drive executes it, and where the drive stopped", { skip: liveSkip, timeout: 60_000 }, async () => {
  await session.handle("reset", { mode: "hard", run: true });
  await session.handle("execution", { action: "advance-frames", count: 100, space: "c64" });
  // The idle drive runs its ROM main loop; stop when it comes to this address again.
  const { pc } = await session.handle("registersGet", { space: "drive8" });
  const reached = await session.handle("runUntil", { target: { kind: "address", address: pc, space: "drive8" }, timeoutFrames: 100 });
  assert.equal(reached.reached, true, JSON.stringify(reached));
  assert.equal(reached.stopReason, "target");
  // The drive catches up with the computer's clock before the machine stops, so it can stop a few
  // instructions after the target. pc is where it stopped.
  assert.equal(reached.pc, (await session.handle("registersGet", { space: "drive8" })).pc);
});

test("a drive8 breakpoint that stops a c64 run gives the drive's pc and space drive8", { skip: liveSkip, timeout: 60_000 }, async () => {
  await session.handle("reset", { mode: "hard", run: true });
  await session.handle("execution", { action: "advance-frames", count: 100, space: "c64" });
  const { pc } = await session.handle("registersGet", { space: "drive8" });
  const point = (await session.handle("breakpoint", { action: "add", address: pc, space: "drive8" })) as { id: number };
  try {
    const stopped = await session.handle("runUntil", { target: { kind: "address", address: 0xfffe, space: "c64" }, timeoutFrames: 100 });
    assert.equal(stopped.stopReason, "breakpoint", JSON.stringify(stopped));
    assert.equal(stopped.space, "drive8");
    assert.equal(stopped.pc, (await session.handle("registersGet", { space: "drive8" })).pc);
  } finally {
    await session.handle("breakpoint", { action: "remove", id: point.id });
  }
});

test("after a drive8 stop the computer's registers, frames and stopwatch behave as after any stop", { skip: liveSkip, timeout: 120_000 }, async () => {
  const driveStop = async () => {
    const { pc } = await session.handle("registersGet", { space: "drive8" });
    const reached = await session.handle("runUntil", { target: { kind: "address", address: pc, space: "drive8" }, timeoutFrames: 100 });
    assert.equal(reached.reached, true, JSON.stringify(reached));
  };
  await session.handle("reset", { mode: "hard", run: true });
  await session.handle("execution", { action: "advance-frames", count: 100, space: "c64" });

  // A drive checkpoint stops VICE inside the drive CPU, with the computer's CPU in the middle of an
  // instruction. The stop is completed first, so a register write is not lost.
  await driveStop();
  await session.handle("memoryWrite", { address: 0xc000, data: "a9004c02c0", space: "c64", view: "cpu" }); // LDA #$00 / JMP $c002
  await session.handle("registersSet", { space: "c64", values: { pc: 0xc000, a: 0x33 } });
  const stepped = await session.handle("execution", { action: "step", space: "c64", count: 1 });
  assert.equal(stepped.pc, 0xc002, "the pc written after a drive stop is where the computer goes on");
  assert.equal((await session.handle("registersGet", { space: "c64" })).a, 0);

  // Without completing the stop, the first frame count ended one frame early, and the stopwatch
  // read the drive's clock (the text monitor's default device became drive 8).
  await driveStop();
  await session.handle("timing", { action: "start" });
  await session.handle("execution", { action: "advance-frames", count: 10, space: "c64" });
  const { cycles } = (await session.handle("timing", { action: "read" })) as { cycles: string };
  assert.ok(Math.abs(Number(cycles) - 10 * 19656) < 10, `10 PAL frames after a drive stop took ${cycles} cycles`);

  // Text-monitor work for the computer still acts on the computer after a drive stop.
  await driveStop();
  const [instruction] = (await session.handle("disassemble", { address: 0xc000, count: 1, space: "c64", view: "cpu" })).instructions;
  assert.equal(instruction!.text, "LDA #$00");
});

test("a breakpoint that stops next or until-return is in the result, and the next run is not disturbed", { skip: liveSkip, timeout: 120_000 }, async () => {
  await session.handle("execution", { action: "pause", space: "c64" });
  // $c000 SEI, JSR $c010, JMP $c001; $c010 NOP, NOP, RTS.
  await session.handle("memoryWrite", { address: 0xc000, data: "782010c04c01c0", space: "c64", view: "cpu" });
  await session.handle("memoryWrite", { address: 0xc010, data: "eaea60", space: "c64", view: "cpu" });
  await session.handle("registersSet", { space: "c64", values: { pc: 0xc001 } });
  const point = await session.handle("breakpoint", { action: "add", address: 0xc011, space: "c64" });
  const next = await session.handle("execution", { action: "next", count: 1, space: "c64" });
  assert.deepEqual({ pc: next.pc, stopReason: next.stopReason, pointId: next.pointId }, { pc: 0xc011, stopReason: "breakpoint", pointId: (point as { id: number }).id });
  await session.handle("breakpoint", { action: "remove", id: (point as { id: number }).id });
  // VICE still has the rest of the next: the run takes that stop as its end and goes on.
  const run = await session.handle("execution", { action: "advance-frames", count: 3, space: "c64" });
  assert.deepEqual({ stopReason: run.stopReason, advancedFrames: run.advancedFrames }, { stopReason: "frames", advancedFrames: 3 });

  await session.handle("registersSet", { space: "c64", values: { pc: 0xc010 } });
  const again = await session.handle("breakpoint", { action: "add", address: 0xc011, space: "c64" });
  const back = await session.handle("execution", { action: "until-return", space: "c64" });
  assert.deepEqual({ pc: back.pc, stopReason: back.stopReason }, { pc: 0xc011, stopReason: "breakpoint" });
  await session.handle("breakpoint", { action: "remove", id: (again as { id: number }).id });
  const after = await session.handle("execution", { action: "advance-frames", count: 3, space: "c64" });
  assert.equal(after.stopReason, "frames");
});

test("a long step in warp ends before the result, so the next run is not disturbed", { skip: liveSkip, timeout: 120_000 }, async () => {
  await session.handle("reset", { mode: "hard", run: true });
  await session.handle("execution", { action: "advance-frames", count: 150, space: "c64" });
  await session.handle("warp", { enabled: true });
  try {
    for (const action of ["step", "next", "step", "next"] as const) {
      assert.equal((await session.handle("execution", { action, count: 3000, space: "c64" })).executed, 3000);
      const run = await session.handle("execution", { action: "advance-frames", count: 3, space: "c64" });
      assert.deepEqual({ stopReason: run.stopReason, advancedFrames: run.advancedFrames }, { stopReason: "frames", advancedFrames: 3 });
    }
  } finally {
    await session.handle("warp", { enabled: false });
  }
});
