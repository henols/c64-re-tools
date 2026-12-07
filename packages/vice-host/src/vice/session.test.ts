import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, test } from "node:test";

import { WireFailure } from "@henols/c64-core/protocol/messages.ts";
import { Command } from "./binary-monitor.ts";
import { FakeVice } from "./fake-vice.testkit.ts";
import { readPng } from "@henols/c64-core/graphics.testkit.ts";
import { driveEntry, entriesSince, ViceSession, type SessionOptions } from "./session.ts";

const fakes: FakeVice[] = [];
const processes: Array<{ stop(): Promise<void> }> = [];
// Stop every fake, so a failed assertion reports instead of leaving sockets that keep the run alive.
after(async () => {
  await Promise.all(processes.map((process) => process.stop()));
  for (const fake of fakes) fake.close();
});

async function startSession(options: SessionOptions = {}, log: (line: string) => void = () => {}) {
  const fake = new FakeVice();
  fakes.push(fake);
  const process = await fake.start();
  processes.push(process);
  const session = await ViceSession.start(process, "pal", log, options);
  fake.commands.length = 0;
  fake.textCommands.length = 0;
  return { fake, session, process };
}

/** The smallest CRT that the media check takes: a 64-byte header, then a CHIP packet. */
function minimalCrt(): Buffer {
  const header = Buffer.alloc(0x40);
  header.write("C64 CARTRIDGE   ", 0, "latin1");
  header.writeUInt32BE(0x40, 0x10);
  const chip = Buffer.alloc(0x10 + 0x2000);
  chip.write("CHIP", 0, "latin1");
  chip.writeUInt32BE(chip.length, 4);
  chip.writeUInt16BE(0x8000, 0x0c);
  chip.writeUInt16BE(0x2000, 0x0e);
  return Buffer.concat([header, chip]);
}

const failsWith = (code: string, message?: RegExp) => (error: unknown) =>
  error instanceof WireFailure && error.code === code && (message === undefined || message.test(error.message));

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("setup leaves the machine running", async () => {
  const { fake, session } = await startSession();
  assert.equal(fake.running, true);
  await session.close();
});

test("status reads warp from VICE, reports no pc while running and keeps it running", async () => {
  const { fake, session } = await startSession();
  fake.warp = true;
  assert.deepEqual(await session.handle("status", {}), { state: "running", videoStandard: "pal", warp: true, window: false, cartridge: false });
  assert.deepEqual(fake.textCommands, ["warp"]);
  assert.equal(fake.running, true);
  await session.close();
});

test("a breakpoint that stops the machine while status reads warp is reported as stopped with its pc", async () => {
  const { fake, session } = await startSession();
  fake.stopsAtNextCommand = { pc: 0x2100 };
  assert.deepEqual(await session.handle("status", {}), { state: "stopped", videoStandard: "pal", warp: false, window: false, cartridge: false, pc: 0x2100, space: "c64" });
  assert.equal(fake.running, false);
  await session.close();
});

test("a read while running pauses, reads and resumes", async () => {
  const { fake, session } = await startSession();
  const result = await session.handle("memoryRead", { address: 0x1000, size: 4, space: "c64", view: "cpu" });
  assert.deepEqual(result, { address: 0x1000, data: "00010203" });
  // The ping reads every earlier event before the session decides to resume.
  assert.deepEqual(fake.commands, [Command.memoryGet, Command.ping, Command.exit]);
  assert.equal(fake.running, true);
  await session.close();
});

test("the cpu view sees ROM where the ram view sees RAM", async () => {
  const { session } = await startSession();
  const cpu = await session.handle("memoryRead", { address: 0xe000, size: 2, space: "c64", view: "cpu" });
  const ram = await session.handle("memoryRead", { address: 0xe000, size: 2, space: "c64", view: "ram" });
  assert.equal(cpu.data, "e0e0");
  assert.equal(ram.data, "0001");
  await session.close();
});

test("a read while stopped leaves the machine stopped and status reports the pc", async () => {
  const { fake, session } = await startSession();
  fake.stopSpontaneously(0x2100);
  await waitFor(() => !fake.running);
  fake.commands.length = 0;
  // The first read may race the breakpoint's stopped event; it must still not resume.
  const registers = await session.handle("registersGet", { space: "c64" });
  assert.deepEqual(registers, {
    pc: 0x2100,
    a: 0x42,
    x: 3,
    y: 0,
    sp: 0xf9,
    flags: { n: true, v: false, b: false, d: false, i: true, z: false, c: true },
  });
  assert.ok(!fake.commands.includes(Command.exit), "a read must not resume a machine a breakpoint stopped");
  assert.equal(fake.running, false);
  assert.deepEqual(await session.handle("status", {}), { state: "stopped", videoStandard: "pal", warp: false, window: false, cartridge: false, pc: 0x2100, space: "c64" });
  await session.close();
});

test("a refused read keeps the machine running", async () => {
  const { fake, session } = await startSession();
  await assert.rejects(session.handle("memoryRead", { address: 0, size: 1, space: "drive8", view: "ram" }), failsWith("unsupported-in-space"));
  assert.equal(fake.running, true);
  await session.close();
});

test("concurrent operations run one at a time", async () => {
  const { fake, session } = await startSession();
  await Promise.all([
    session.handle("memoryRead", { address: 0, size: 1, space: "c64", view: "cpu" }),
    session.handle("registersGet", { space: "c64" }),
    session.handle("memoryRead", { address: 1, size: 1, space: "c64", view: "ram" }),
  ]);
  const observe = (command: number) => [command, Command.ping, Command.exit];
  assert.deepEqual(fake.commands, [...observe(Command.memoryGet), ...observe(Command.registersGet), ...observe(Command.memoryGet)]);
  await session.close();
});

test("pause stops with the pc and resume runs again", async () => {
  const { fake, session } = await startSession();
  assert.deepEqual(await session.handle("execution", { action: "pause", space: "c64" }), { state: "stopped", pc: 0xe5cf });
  assert.equal(fake.running, false);
  // Pausing a stopped machine changes nothing.
  assert.deepEqual(await session.handle("execution", { action: "pause", space: "c64" }), { state: "stopped", pc: 0xe5cf });
  assert.deepEqual(await session.handle("execution", { action: "resume", space: "c64" }), { state: "running" });
  assert.equal(fake.running, true);
  assert.equal((await session.handle("status", {})).state, "running");
  await session.close();
});

test("step and next pause a running machine first and report the new pc", async () => {
  const { fake, session } = await startSession();
  assert.deepEqual(await session.handle("execution", { action: "step", count: 3, space: "c64" }), {
    state: "stopped",
    pc: 0xe5d2,
    executed: 3,
  });
  // The opcode at the pc tells whether a JAM holds the CPU.
  assert.deepEqual(fake.commands.slice(0, 4), [Command.ping, Command.registersGet, Command.memoryGet, Command.advanceInstructions]);
  fake.stepTo = 0x2000;
  assert.deepEqual(await session.handle("execution", { action: "next", count: 1, space: "c64" }), {
    state: "stopped",
    pc: 0x2000,
    executed: 1,
  });
  assert.equal(fake.running, false);
  await session.close();
});

test("until-return waits for the routine to return", async () => {
  const { fake, session } = await startSession();
  await session.handle("execution", { action: "pause", space: "c64" });
  fake.returnTo = 0x1980;
  const result = session.handle("execution", { action: "until-return", space: "c64" });
  await waitFor(() => fake.running);
  fake.completeReturn();
  assert.deepEqual(await result, { state: "stopped", pc: 0x1980 });
  await session.close();
});

test("until-return that never returns stops the machine and reports the limit", async () => {
  const { fake, session } = await startSession({ untilReturnLimitMs: 50 });
  await assert.rejects(session.handle("execution", { action: "until-return", space: "c64" }), (error: unknown) => {
    assert.ok(failsWith("limit-exceeded")(error));
    assert.match((error as Error).message, /stopped at \$[0-9a-f]{4}/);
    return true;
  });
  assert.equal(fake.running, false);
  assert.equal((await session.handle("status", {})).state, "stopped");
  await session.close();
});

test("stepping drive8 is refused", async () => {
  const { session } = await startSession();
  await assert.rejects(session.handle("execution", { action: "step", count: 1, space: "drive8" }), failsWith("unsupported-in-space"));
  await session.close();
});

test("a reset without run stops at the reset vector and leaves no checkpoint", async () => {
  const { fake, session } = await startSession();
  assert.deepEqual(await session.handle("reset", { mode: "hard", run: false }), { state: "stopped", pc: 0xfce2 });
  assert.equal(fake.running, false);
  assert.equal(fake.registers.PC, 0xfce2);
  assert.equal(fake.checkpoints.size, 0);
  assert.deepEqual(await session.handle("status", {}), { state: "stopped", videoStandard: "pal", warp: false, window: false, cartridge: false, pc: 0xfce2, space: "c64" });
  await session.close();
});

test("a reset with run leaves the machine running", async () => {
  const { fake, session } = await startSession();
  assert.deepEqual(await session.handle("reset", { mode: "soft", run: true }), { state: "running" });
  assert.equal(fake.running, true);
  await session.close();
});

test("warp is set through VICE and keeps the run state", async () => {
  const { fake, session } = await startSession();
  assert.deepEqual(await session.handle("warp", { enabled: true }), { enabled: true });
  assert.equal(fake.warp, true);
  assert.equal(fake.running, true);
  assert.equal((await session.handle("status", {})).warp, true);
  await session.handle("execution", { action: "pause", space: "c64" });
  await session.handle("warp", { enabled: false });
  assert.equal(fake.running, false, "warp must not resume a stopped machine");
  await session.close();
});

test("a VICE crash fails the operation and every later one with machine-state-lost", async () => {
  const { session, process } = await startSession();
  process.crash();
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(session.handle("registersGet", { space: "c64" }), failsWith("machine-state-lost"));
  }
  await session.close();
});

test("a VICE that ends by itself is stopped at once, before its session closes", async () => {
  const { session, process } = await startSession();
  process.crash();
  await waitFor(() => process.stopCount === 1);
  await session.close();
});

test("a VICE that drops its monitor but runs on is stopped at once and the session is lost", async () => {
  const { session, process } = await startSession();
  process.dropMonitor();
  await waitFor(() => process.stopCount === 1);
  await assert.rejects(session.handle("registersGet", { space: "c64" }), failsWith("machine-state-lost"));
  await session.close();
});

/** Short monitor time limits, so a held VICE is noticed quickly. */
function shortLimits(process: { monitor: { defaultTimeoutMs: number }; text: { defaultTimeoutMs: number } }): void {
  process.monitor.defaultTimeoutMs = 100;
  process.text.defaultTimeoutMs = 100;
}

/** The refusal of a held headless VICE: it names no window. */
const held = (error: unknown) =>
  failsWith("machine-unavailable")(error) && /does not take commands now/.test((error as Error).message) && !/window/i.test((error as Error).message);

/** Retries a read until the session takes commands again. */
async function untilTakesCommands(session: ViceSession): Promise<void> {
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      await session.handle("registersGet", { space: "c64" });
      return;
    } catch (error) {
      if (!held(error) || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

test("a VICE paused in its window: the operation says so, later ones fail at once and send nothing, and the machine runs again as before", async () => {
  const { fake, session, process } = await startSession();
  shortLimits(process);
  fake.pauseUi();
  await assert.rejects(session.handle("memoryRead", { address: 0x1000, size: 1, space: "c64", view: "cpu" }), held);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const sent = fake.commands.length;
  const started = Date.now();
  await assert.rejects(session.handle("registersGet", { space: "c64" }), held);
  assert.ok(Date.now() - started < 50, "no wait for a held VICE");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fake.commands.length, sent, "nothing is sent to a held VICE");
  assert.equal(fake.running, true, "nothing has run yet");

  fake.resumeUi();
  await untilTakesCommands(session);
  // The queued read stopped the machine once VICE went on; the session resumed it.
  assert.equal(fake.running, true);
  assert.equal((await session.handle("status", {})).state, "running");
  await session.close();
});

test("a held text command does not leave the machine stopped once VICE goes on", async () => {
  const { fake, session, process } = await startSession();
  shortLimits(process);
  fake.pauseUi();
  await assert.rejects(session.handle("disassemble", { address: 0xe5cf, count: 2, space: "c64", view: "cpu" }), held);
  fake.resumeUi();
  await untilTakesCommands(session);
  assert.equal(fake.running, true);
  await session.close();
});

test("a held VICE whose text commands run later than the time limit still gets its run state back", async () => {
  const { fake, session, process } = await startSession();
  shortLimits(process);
  fake.pauseUi();
  await assert.rejects(session.handle("disassemble", { address: 0xe5cf, count: 2, space: "c64", view: "cpu" }), held);
  fake.resumeUi(400);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(session.handle("registersGet", { space: "c64" }), held);
  await untilTakesCommands(session);
  assert.equal(fake.running, true);
  assert.equal((await session.handle("status", {})).state, "running");
  await session.close();
});

test("a step that does not end is named, and the session takes commands again once VICE answers", async () => {
  const { fake, session } = await startSession({ stepLimitMs: 100 });
  fake.stepHangs = true;
  const notEnded = (error: unknown) =>
    failsWith("machine-unavailable")(error) && /the next of 2 instructions did not end in 0.1 seconds/.test((error as Error).message) && !/window/i.test((error as Error).message);
  await assert.rejects(session.handle("execution", { action: "next", count: 2, space: "c64" }), notEnded);
  fake.stepHangs = false;
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      await session.handle("registersGet", { space: "c64" });
      break;
    } catch (error) {
      if (!notEnded(error) || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  assert.equal(fake.running, true, "it ran before the step");
  await session.close();
});

test("a machine that was stopped stays stopped once a held VICE goes on", async () => {
  const { fake, session, process } = await startSession();
  shortLimits(process);
  fake.stopSpontaneously(0x2100);
  await waitFor(() => !fake.running);
  await session.handle("status", {});
  fake.commands.length = 0;
  fake.pauseUi();
  await assert.rejects(session.handle("memoryRead", { address: 0, size: 1, space: "c64", view: "cpu" }), held);
  fake.resumeUi();
  await untilTakesCommands(session);
  assert.equal(fake.running, false);
  assert.ok(!fake.commands.includes(Command.exit), "a stopped machine is never resumed");
  assert.equal((await session.handle("status", {})).state, "stopped");
  await session.close();
});

test("closing drops queued work and stops VICE", async () => {
  const { session, process } = await startSession();
  const queued = session.handle("memoryRead", { address: 0, size: 1, space: "c64", view: "cpu" });
  const closing = session.close();
  await assert.rejects(queued, failsWith("machine-unavailable"));
  await closing;
  assert.equal(process.stopCount, 1);
});

test("writes need a stopped CPU and never pause it themselves", async () => {
  const { fake, session } = await startSession();
  await assert.rejects(session.handle("memoryWrite", { address: 0x2000, data: "a9", space: "c64", view: "cpu" }), failsWith("machine-running"));
  await assert.rejects(session.handle("registersSet", { space: "c64", values: { a: 1 } }), failsWith("machine-running"));
  assert.equal(fake.running, true);
  assert.equal(fake.ram[0x2000], 0x00);
  await session.close();
});

test("a memory write lands in the selected space and the CPU stays stopped", async () => {
  const { fake, session } = await startSession();
  await session.handle("execution", { action: "pause", space: "c64" });
  assert.deepEqual(await session.handle("memoryWrite", { address: 0x2000, data: "a9008d20d0", space: "c64", view: "cpu" }), {
    address: 0x2000,
    bytesWritten: 5,
  });
  assert.deepEqual([...fake.ram.subarray(0x2000, 0x2005)], [0xa9, 0x00, 0x8d, 0x20, 0xd0]);
  await session.handle("memoryWrite", { address: 0x0300, data: "ff", space: "drive8", view: "cpu" });
  assert.equal(fake.drive[0x0300], 0xff);
  assert.equal(fake.running, false);
  await session.close();
});

test("a register write sets only the named registers and merges flags", async () => {
  const { fake, session } = await startSession();
  await session.handle("execution", { action: "pause", space: "c64" });
  const after = await session.handle("registersSet", { space: "c64", values: { pc: 0x2100, x: 7, flags: { z: true, c: false } } });
  // FL was %10100101 (n, i, c); z set and c cleared gives n, i, z.
  assert.deepEqual(after, {
    pc: 0x2100,
    a: 0x42,
    x: 7,
    y: 0,
    sp: 0xf9,
    flags: { n: true, v: false, b: false, d: false, i: true, z: true, c: false },
  });
  assert.equal(fake.registers.FL, 0b1010_0110);
  assert.equal(fake.running, false);
  await session.close();
});

test("a program load stops the machine and loads at the PRG's own address", async () => {
  const { fake, session } = await startSession();
  const prg = Buffer.from([0x00, 0xc0, 0xa9, 0x01, 0x60]);
  assert.deepEqual(await session.handle("programLoad", {}, [prg]), { state: "stopped", loadAddress: 0xc000, size: 3 });
  assert.deepEqual([...fake.ram.subarray(0xc000, 0xc003)], [0xa9, 0x01, 0x60]);
  assert.equal(fake.running, false);
  await session.close();
});

test("a program load with an address skips the PRG's own address", async () => {
  const { fake, session } = await startSession();
  const prg = Buffer.from([0x00, 0xc0, 0xa9, 0x01, 0x60]);
  assert.deepEqual(await session.handle("programLoad", { address: 0x2000 }, [prg]), { state: "stopped", loadAddress: 0x2000, size: 3 });
  assert.deepEqual([...fake.ram.subarray(0x2000, 0x2003)], [0xa9, 0x01, 0x60]);
  await session.close();
});

test("a program that is too short or runs past $ffff is refused before VICE sees it", async () => {
  const { fake, session } = await startSession();
  await assert.rejects(session.handle("programLoad", {}, [Buffer.from([0x00, 0xc0])]), failsWith("invalid-input"));
  await assert.rejects(session.handle("programLoad", {}, [Buffer.from([0xff, 0xff, 1, 2])]), failsWith("invalid-input"));
  assert.deepEqual(fake.textCommands, []);
  assert.equal(fake.running, true);
  await session.close();
});

test("a program, autostart or disk operation without exactly one file is refused before VICE sees it", async () => {
  const { fake, session } = await startSession();
  const file = Buffer.from([0x00, 0xc0, 0x60]);
  await assert.rejects(session.handle("programLoad", {}, []), failsWith("invalid-input"));
  await assert.rejects(session.handle("autostart", { type: "prg", index: 0, run: true }, []), failsWith("invalid-input"));
  await assert.rejects(session.handle("diskAttach", { type: "d64" }, [file, file]), failsWith("invalid-input"));
  assert.deepEqual([fake.commands, fake.textCommands], [[], []]);
  assert.equal(fake.running, true);
  await session.close();
});

test("autostart stages the bytes with their type and leaves the machine running", async () => {
  const { fake, session } = await startSession();
  await session.handle("execution", { action: "pause", space: "c64" });
  const image = Buffer.alloc(174848, 0x11);
  assert.deepEqual(await session.handle("autostart", { type: "d64", index: 2, run: false }, [image]), { state: "running" });
  assert.equal(fake.autostarts.length, 1);
  assert.match(fake.autostarts[0]!.file, /\.d64$/);
  assert.equal(fake.autostarts[0]!.run, false);
  assert.equal(fake.autostarts[0]!.index, 2);
  assert.ok(fake.autostarts[0]!.bytes.equals(image));
  assert.equal(fake.running, true);
  await session.close();
});

test("an autostart index of a DEL entry or past the last entry is refused before VICE sees it", async () => {
  const listed: string[] = [];
  const entries = [
    { name: "GAME", type: "prg" as const, blocks: 10, closed: true, locked: false },
    { name: "----------------", type: "del" as const, blocks: 0, closed: true, locked: false },
  ];
  const { fake, session } = await startSession({
    directory: async (type) => {
      listed.push(type);
      return entries;
    },
  });
  const image = Buffer.alloc(174848, 0x11);
  // The session gets the VICE index: the caller's index plus 1.
  await assert.rejects(session.handle("autostart", { type: "d64", index: 2, run: true }, [image]), (error: WireFailure) => error.code === "invalid-input" && /entry 1 \(----------------\) is a DEL entry/.test(error.message));
  await assert.rejects(session.handle("autostart", { type: "d64", index: 3, run: true }, [image]), (error: WireFailure) => error.code === "invalid-input" && /2 directory entries, so index 2 selects no entry/.test(error.message));
  // An image that is not of its type never reaches VICE.
  await assert.rejects(session.handle("autostart", { type: "g64", index: 0, run: true }, [image]), (error: unknown) => error instanceof WireFailure && error.code === "media-error" && /does not start with "GCR-1541"/.test(error.message));
  await assert.rejects(session.handle("autostart", { type: "crt", index: 0, run: true }, [Buffer.alloc(16, 0x55)]), (error: unknown) => error instanceof WireFailure && error.code === "media-error");
  assert.equal(fake.autostarts.length, 0);
  await session.handle("autostart", { type: "d64", index: 1, run: true }, [image]);
  await session.handle("autostart", { type: "d64", index: 0, run: true }, [image]);
  await session.handle("autostart", { type: "prg", index: 0, run: true }, [Buffer.from([0x01, 0x08, 0x60])]);
  assert.deepEqual(fake.autostarts.map((autostart) => autostart.index), [1, 0, 0]);
  assert.deepEqual(listed, ["d64", "d64", "d64"], "only a disk image with an index is listed");
  await session.close();
});

test("an autostart of another file detaches the cartridge that an autostart attached, and status names it until then", async () => {
  const { fake, session } = await startSession();
  await session.handle("autostart", { type: "prg", index: 0, run: true }, [Buffer.from([0x01, 0x08, 0x60])]);
  assert.equal(fake.cartridgeDetaches, 0, "no cartridge, no detach");
  await session.handle("autostart", { type: "crt", index: 0, run: true }, [minimalCrt()]);
  assert.equal((await session.handle("status", {})).cartridge, true);
  await session.handle("reset", { mode: "hard", run: true });
  assert.equal((await session.handle("status", {})).cartridge, true, "a reset keeps the cartridge");
  await session.handle("autostart", { type: "prg", index: 0, run: true }, [Buffer.from([0x01, 0x08, 0x60])]);
  assert.equal(fake.cartridgeDetaches, 1);
  assert.equal((await session.handle("status", {})).cartridge, false);
  await session.close();
});

test("an autostart after which VICE stays in the monitor is resumed", async () => {
  const { fake, session } = await startSession();
  fake.autostartStaysInMonitor = true;
  assert.deepEqual(await session.handle("autostart", { type: "prg", index: 0, run: true }, [Buffer.from([0x01, 0x08, 0x60])]), { state: "running" });
  assert.equal(fake.running, true);
  assert.equal(fake.commands.at(-1), Command.exit);
  assert.equal((await session.handle("status", {})).state, "running");
  await session.close();
});

test("a running reset after which VICE stays in the monitor without an event is resumed", async () => {
  const { fake, session } = await startSession();
  await session.handle("execution", { action: "pause", space: "c64" });
  fake.resetStaysInMonitor = true;
  assert.deepEqual(await session.handle("reset", { mode: "hard", run: true }), { state: "running" });
  assert.equal(fake.running, true);
  assert.equal((await session.handle("status", {})).state, "running");
  await session.close();
});

test("a disk attach keeps the run state; an image VICE refuses is a media error", async () => {
  const { fake, session } = await startSession();
  assert.deepEqual(await session.handle("diskAttach", { type: "d64" }, [Buffer.alloc(174848)]), { attached: true });
  assert.equal(fake.attached.length, 1);
  assert.equal(fake.running, true);
  await assert.rejects(session.handle("diskAttach", { type: "d64" }, [Buffer.alloc(100)]), failsWith("media-error"));
  assert.equal(fake.running, true, "a refused attach must not leave the machine stopped");
  await session.close();
});

test("a disk attach takes the stop lines of a checkpoint that hit meanwhile; other text is refused", async () => {
  const { fake, session } = await startSession();
  fake.textPreamble = "#1 (Stop on  exec c000)  101/$065,  20/$14\n.C:c000  A9 01       LDA #$01       - A:00 X:00 Y:00 SP:f3 ..-.....   1000000\n";
  assert.deepEqual(await session.handle("diskAttach", { type: "d64" }, [Buffer.alloc(174848)]), { attached: true });
  assert.equal(fake.attached.length, 1);
  fake.textAnswer = (line) => (line.startsWith("attach ") ? "Unit 8: something new\n" : undefined);
  await assert.rejects(session.handle("diskAttach", { type: "d64" }, [Buffer.alloc(174848)]), failsWith("operation-failed"));
  await session.close();
});

test("a stopwatch, warp, memory map or profiler answer in an unknown form fails the operation and keeps the run state", async () => {
  const { fake, session } = await startSession();
  const unknownForm = (error: unknown) => failsWith("operation-failed")(error) && /does not read/.test((error as Error).message);
  fake.textAnswer = (line) => (line === "stopwatch" ? "Stopwatch: n/a\n" : undefined);
  await assert.rejects(session.handle("timing", { action: "read" }), unknownForm);
  fake.textAnswer = (line) => (line === "warp" ? "Warp: maybe\n" : undefined);
  await assert.rejects(session.handle("status", {}), unknownForm);
  fake.textAnswer = (line) => (line === "warp on" ? "Unknown command.\n" : undefined);
  await assert.rejects(session.handle("warp", { enabled: true }), unknownForm);
  fake.textAnswer = (line) => (line === "mmzap" ? "Disabled. configure with --enable-cpuhistory and recompile.\n" : undefined);
  await assert.rejects(session.handle("memmap", { action: "clear" }), unknownForm);
  assert.equal(fake.running, true);
  fake.textAnswer = undefined;
  assert.equal((await session.handle("status", {})).state, "running");
  await session.close();
});

test("a profiler that VICE starts fresh is taken", async () => {
  const fake = new FakeVice();
  fakes.push(fake);
  fake.textAnswer = (line) => (line === "profile on" ? "Profiling started.\n" : undefined);
  const process = await fake.start();
  processes.push(process);
  const session = await ViceSession.start(process, "pal");
  assert.equal(fake.running, true);
  await session.close();
  const refusing = new FakeVice();
  fakes.push(refusing);
  refusing.textAnswer = (line) => (line === "profile on" ? "Profiling is not available.\n" : undefined);
  const refused = await refusing.start();
  processes.push(refused);
  await assert.rejects(ViceSession.start(refused, "pal"), /does not read/);
});

test("a staged program, disk or autostart file is removed once VICE no longer reads it", async () => {
  const { fake, session } = await startSession();
  const quotedPath = (command: string | undefined) => /"([^"]+)"/.exec(command ?? "")![1]!;
  await session.handle("programLoad", {}, [Buffer.from([0x00, 0xc0, 0x60])]);
  assert.equal(existsSync(quotedPath(fake.textCommands.find((command) => command.startsWith("load ")))), false);

  await session.handle("diskAttach", { type: "d64" }, [Buffer.alloc(174848)]);
  const first = quotedPath(fake.textCommands.filter((command) => command.startsWith("attach ")).at(-1));
  assert.equal(existsSync(first), true, "VICE reads the attached image from its file");
  await assert.rejects(session.handle("diskAttach", { type: "d64" }, [Buffer.alloc(100)]), failsWith("media-error"));
  assert.equal(existsSync(first), true, "a refused image does not replace the attached one");
  await session.handle("diskAttach", { type: "d64" }, [Buffer.alloc(174848)]);
  const second = quotedPath(fake.textCommands.filter((command) => command.startsWith("attach ")).at(-1));
  assert.deepEqual([existsSync(first), existsSync(second)], [false, true]);

  await session.handle("autostart", { type: "prg", index: 0, run: true }, [Buffer.from([0x01, 0x08, 0x60])]);
  await session.handle("autostart", { type: "prg", index: 0, run: true }, [Buffer.from([0x01, 0x08, 0x60])]);
  assert.deepEqual(
    fake.autostarts.map((start) => existsSync(start.file)),
    [false, true],
  );
  assert.equal(existsSync(second), true, "an autostart does not replace the attached disk file");

  // An autostarted disk stays in drive 8 and a cartridge in the port: a program autostart removes neither.
  await session.handle("autostart", { type: "d64", index: 0, run: true }, [Buffer.alloc(174848)]);
  const disk = fake.autostarts.at(-1)!.file;
  assert.equal(existsSync(second), false, "the autostarted disk replaces the attached one in drive 8");
  await session.handle("autostart", { type: "crt", index: 0, run: true }, [minimalCrt()]);
  const cartridge = fake.autostarts.at(-1)!.file;
  assert.deepEqual([existsSync(disk), existsSync(cartridge)], [true, true]);
  await session.handle("autostart", { type: "prg", index: 0, run: true }, [Buffer.from([0x01, 0x08, 0x60])]);
  assert.deepEqual([existsSync(disk), existsSync(cartridge)], [true, false], "the detached cartridge goes, the disk in drive 8 stays");
  await session.close();
});

test("the session releases both joysticks at start", async () => {
  const { fake, session } = await startSession();
  assert.deepEqual(fake.joyport, [0x1f, 0x1f]);
  await session.close();
});

test("joystick states set active-low lines on the right port and are held", async () => {
  const { fake, session } = await startSession();
  assert.deepEqual(await session.handle("joystick", { port: 2, direction: "up-left", fire: true }), { port: 2, direction: "up-left", fire: true });
  assert.deepEqual(fake.joyport, [0x1f, 0x1f & ~(0x01 | 0x04 | 0x10)]);
  await session.handle("joystick", { port: 1, direction: "down-right", fire: false });
  assert.deepEqual(fake.joyport, [0x1f & ~(0x02 | 0x08), 0x0a]);
  assert.equal(fake.running, true);
  await session.close();
});

test("an autostart centres the held joysticks first and names them", async () => {
  const { fake, session } = await startSession();
  const prg = Buffer.from([0x01, 0x08, 0x60]);
  assert.deepEqual(await session.handle("autostart", { type: "prg", index: 0, run: true }, [prg]), { state: "running" }, "nothing held, nothing named");
  await session.handle("joystick", { port: 1, direction: "right", fire: false });
  await session.handle("joystick", { port: 2, direction: "center", fire: true });
  assert.deepEqual(await session.handle("autostart", { type: "prg", index: 0, run: true }, [prg]), { state: "running", joysticksCentred: [1, 2] });
  assert.deepEqual(fake.joyport, [0x1f, 0x1f]);
  await session.close();
});

test("a tool that a known VICE flaw breaks is not implemented for the caller, and the host console names the flaw", async () => {
  const logged: string[] = [];
  const { fake, session } = await startSession({ flaws: [{ text: "VICE 3.10 holds bits 5-7 low (VICE bug #2202).", breaks: ["joystick", "tape", "keyboard"] }] }, (line) => logged.push(line));
  const ports = [...fake.joyport];
  const joystick = await session.handle("joystick", { port: 2, direction: "up", fire: false }).catch((error: Error & { code: string }) => error);
  assert.equal((joystick as { code: string }).code, "not-implemented");
  assert.match((joystick as Error).message, /^Joystick input is not implemented in this setup\. .*Give this message to the user\.$/);
  assert.doesNotMatch((joystick as Error).message, /VICE|3\.10|#2202/, "the caller learns no VICE version");
  assert.deepEqual(fake.joyport, ports, "no joystick reached VICE");
  await assert.rejects(session.handle("autostart", { type: "tap", index: 0, run: true }, [Buffer.from("C64-TAPE-RAW")]), { code: "not-implemented", message: /^The load of a tape image is not implemented in this setup\./ });
  assert.match(logged.join("\n"), /c64_joystick was used, and this VICE does not support it\. VICE 3\.10 holds bits 5-7 low/);
  assert.match(logged.join("\n"), /c64_autostart of a tape image was used, and this VICE does not support it\./);
  const dumps = fake.commands.filter((command) => command === Command.dump).length;
  await assert.rejects(session.handle("press", { taps: [{ keys: [4], restore: false }], frames: 3 }), { code: "not-implemented", message: /^Keys of the keyboard matrix are not implemented in this setup./ });
  assert.equal(fake.commands.filter((command) => command === Command.dump).length, dumps, "no key reached VICE");
  assert.match(logged.join("\n"), /c64_press was used, and this VICE does not support it\./);
  assert.deepEqual(await session.handle("keyboard", { data: "52" }), { queuedBytes: 1 }, "the keyboard works");
  assert.deepEqual(await session.handle("autostart", { type: "prg", index: 0, run: true }, [Buffer.from([0x01, 0x08, 0x60])]), { state: "running" }, "a PRG loads");
  await session.close();
  const plain = await startSession({ flaws: [] });
  assert.deepEqual(await plain.session.handle("joystick", { port: 2, direction: "center", fire: true }), { port: 2, direction: "center", fire: true });
  await plain.session.close();
});

test("keyboard bytes are fed in chunks VICE accepts and keep the run state", async () => {
  const { fake, session } = await startSession();
  const text = Buffer.alloc(600, 0x41);
  assert.deepEqual(await session.handle("keyboard", { data: text.toString("hex") }), { queuedBytes: 600 });
  assert.equal(fake.keyboard.length, 600);
  assert.equal(fake.commands.filter((command) => command === Command.keyboardFeed).length, 3);
  assert.equal(fake.running, true);
  await session.close();
});

test("a screen capture is the visible frame as PNG and keeps the run state", async () => {
  const { fake, session } = await startSession();
  fake.ram[0xd020] = 2;
  fake.ram[0xd021] = 6;
  const shot = await session.handle("screenCapture", {});
  assert.equal(shot.width, 384);
  assert.equal(shot.height, 272);
  const png = readPng(Buffer.from(shot.png, "base64"));
  assert.equal(png.pixels[0], 2, "top-left is border");
  assert.equal(png.pixels[36 * 384 + 32], 6, "the display window starts 32 pixels in and 36 down");
  assert.equal(fake.running, true);
  await session.close();
});

test("breakpoints get session ids, a condition, and a full lifecycle", async () => {
  const { fake, session } = await startSession();
  const added = await session.handle("breakpoint", {
    action: "add",
    address: 0x2100,
    space: "c64",
    condition: { kind: "register", register: "a", operator: "eq", value: 66 },
  });
  assert.deepEqual(added, { id: 1, address: 0x2100, space: "c64", enabled: true, condition: { kind: "register", register: "a", operator: "eq", value: 66 } });
  const [checkpoint] = [...fake.checkpoints.values()];
  assert.equal(checkpoint!.operation, 0x04);
  assert.equal(checkpoint!.condition, "(A == $42)");
  assert.deepEqual(await session.handle("breakpoint", { action: "disable", id: 1 }), { ...added, enabled: false });
  assert.equal(checkpoint!.enabled, false);
  assert.deepEqual(await session.handle("breakpoint", { action: "list" }), { breakpoints: [{ ...added, enabled: false }] });
  assert.deepEqual(await session.handle("breakpoint", { action: "remove", id: 1 }), { removed: true, id: 1 });
  assert.equal(fake.checkpoints.size, 0);
  assert.deepEqual(await session.handle("breakpoint", { action: "list" }), { breakpoints: [] });
  await assert.rejects(session.handle("breakpoint", { action: "enable", id: 1 }), failsWith("not-found"));
  assert.equal(fake.running, true);
  await session.close();
});

test("watchpoints cover their range with the right access and share the id counter", async () => {
  const { fake, session } = await startSession();
  await session.handle("breakpoint", { action: "add", address: 0x1000, space: "c64" });
  const watch = await session.handle("watchpoint", { action: "add", address: 0xc020, size: 2, access: "write", space: "c64" });
  assert.deepEqual(watch, { id: 2, address: 0xc020, size: 2, access: "write", space: "c64", enabled: true });
  const checkpoint = [...fake.checkpoints.values()].find((candidate) => candidate.operation === 0x02)!;
  assert.deepEqual([checkpoint.start, checkpoint.end], [0xc020, 0xc021]);
  await session.handle("watchpoint", { action: "add", address: 0xd012, size: 1, access: "read-write", space: "c64" });
  assert.ok([...fake.checkpoints.values()].some((candidate) => candidate.operation === 0x03));
  // A watchpoint id is not a breakpoint id.
  await assert.rejects(session.handle("breakpoint", { action: "remove", id: 2 }), failsWith("not-found"));
  assert.equal((await session.handle("watchpoint", { action: "list" }) as { watchpoints: unknown[] }).watchpoints.length, 2);
  assert.deepEqual(await session.handle("watchpoint", { action: "remove", id: 2 }), { removed: true, id: 2 });
  assert.equal((await session.handle("watchpoint", { action: "list" }) as { watchpoints: unknown[] }).watchpoints.length, 1);
  await session.close();
});

test("a raster condition outside the session's video standard is refused", async () => {
  const { fake, session } = await startSession();
  await assert.rejects(
    session.handle("breakpoint", { action: "add", address: 0x1000, space: "c64", condition: { kind: "raster", line: 312 } }),
    failsWith("invalid-input"),
  );
  await assert.rejects(
    session.handle("breakpoint", { action: "add", address: 0x1000, space: "c64", condition: { kind: "raster", line: 0, cycle: 63 } }),
    failsWith("invalid-input"),
  );
  await assert.rejects(
    session.handle("watchpoint", {
      action: "add",
      address: 0x1000,
      size: 1,
      access: "write",
      space: "drive8",
      condition: { kind: "memory", address: 0x10, operator: "eq", value: 1, space: "drive8", view: "cpu" },
    }),
    failsWith("unsupported-in-space"),
  );
  assert.equal(fake.checkpoints.size, 0, "a refused condition leaves no checkpoint behind");
  await session.close();
});

/** The internal frame clock: the exec checkpoint over all of memory. */
function clockOf(fake: FakeVice) {
  return [...fake.checkpoints.values()].find((checkpoint) => checkpoint.start === 0 && checkpoint.end === 0xffff && checkpoint.operation === 0x04);
}

test("advance-frames without a count is refused and leaves the machine running", async () => {
  const { fake, session } = await startSession();
  await assert.rejects(session.handle("execution", { action: "advance-frames", space: "c64" }), failsWith("invalid-input"));
  assert.equal(fake.running, true);
  assert.deepEqual(fake.commands, []);
  await session.close();
});

test("an advance-frames anchor outside the frame is refused", async () => {
  const { fake, session } = await startSession();
  await assert.rejects(session.handle("execution", { action: "advance-frames", count: 1, space: "c64", anchor: { line: 312, cycle: 0 } }), /lines 0-311 and cycles 0-62/);
  await assert.rejects(session.handle("execution", { action: "advance-frames", count: 1, space: "c64", anchor: { line: 0, cycle: 63 } }), failsWith("invalid-input"));
  assert.deepEqual(fake.commands, []);
  await session.close();
});

test("advance-frames counts two clock stops per frame and removes the clock", async () => {
  const { fake, session } = await startSession();
  let stops = 0;
  fake.onResume = (vice) => {
    stops++;
    return { pc: 0x1000 + stops, hits: [clockOf(vice)!.number] };
  };
  assert.deepEqual(await session.handle("execution", { action: "advance-frames", count: 3, space: "c64" }), {
    state: "stopped",
    pc: 0x1006,
    space: "c64",
    advancedFrames: 3,
    stopReason: "frames",
  });
  assert.equal(stops, 6);
  assert.equal(fake.checkpoints.size, 0, "the frame clock is gone");
  // Arming half a frame from line 100 (PAL: line 256), then the window from line 100, cycle 20.
  const expressions = fake.conditions.map(([, expression]) => expression);
  assert.equal(expressions[0], "(RL == $100) || (RL == $101) || (RL == $102) || (RL == $103)");
  assert.equal(expressions[1], "((RL == $64) && (CY >= $14)) || (RL == $65) || (RL == $66) || (RL == $67)");
  assert.equal(expressions.length, 6);
  assert.equal(fake.running, false);
  await session.close();
});

test("run-until stops at its target and removes both checkpoints", async () => {
  const { fake, session } = await startSession();
  let stops = 0;
  fake.onResume = (vice) => {
    stops++;
    if (stops < 4) return { pc: 0x1000, hits: [clockOf(vice)!.number] };
    const target = [...vice.checkpoints.values()].find((checkpoint) => checkpoint.start === 0xc00b)!;
    return { pc: 0xc00b, hits: [target.number] };
  };
  assert.deepEqual(await session.handle("runUntil", { target: { kind: "address", address: 0xc00b, space: "c64" }, timeoutFrames: 10 }), {
    reached: true,
    stopReason: "target",
    state: "stopped",
    pc: 0xc00b,
    space: "c64",
  });
  assert.equal(fake.checkpoints.size, 0);
  await session.close();
});

test("run-until times out after its frames, and reports a user breakpoint", async () => {
  const { fake, session } = await startSession();
  fake.onResume = (vice) => ({ pc: 0x1000, hits: [clockOf(vice)!.number] });
  const timeout = await session.handle("runUntil", { target: { kind: "address", address: 0xc0ff, space: "c64" }, timeoutFrames: 2 });
  assert.deepEqual(timeout, { reached: false, stopReason: "timeout", state: "stopped", pc: 0x1000, space: "c64" });

  await session.handle("watchpoint", { action: "add", address: 0x3000, size: 1, access: "write", space: "c64" });
  await session.handle("breakpoint", { action: "add", address: 0x2000, space: "c64" });
  fake.onResume = (vice) => {
    const user = [...vice.checkpoints.values()].find((checkpoint) => checkpoint.start === 0x2000)!;
    return { pc: 0x2000, hits: [user.number, clockOf(vice)!.number] };
  };
  const byBreakpoint = await session.handle("runUntil", { target: { kind: "address", address: 0xc0ff, space: "c64" }, timeoutFrames: 2 });
  assert.deepEqual([byBreakpoint.stopReason, byBreakpoint.pointId], ["breakpoint", 2]);
  const advanced = await session.handle("execution", { action: "advance-frames", count: 5, space: "c64" });
  assert.deepEqual(advanced, { state: "stopped", pc: 0x2000, space: "c64", advancedFrames: 0, stopReason: "breakpoint", pointId: 2 });
  await session.close();
});

test("press holds the keys of each tap for its frames, then releases them, and the machine runs again", async () => {
  const { fake, session } = await startSession();
  // The matrix at each stop of the frame clock: two stops per frame.
  const seen: number[][] = [];
  fake.onResume = (vice) => {
    const clock = clockOf(vice);
    if (clock === undefined) return undefined;
    seen.push([...vice.matrix]);
    return { pc: 0x1000, hits: [clock.number] };
  };
  const f1 = [0x10, 0, 0, 0, 0, 0, 0, 0];
  const shiftCbm = [0, 0x80, 0, 0, 0, 0, 0, 0x20];
  const none = [0, 0, 0, 0, 0, 0, 0, 0];
  assert.deepEqual(await session.handle("press", { taps: [{ keys: [4], restore: false }, { keys: [15, 61], restore: true }], frames: 2 }), { taps: 2, state: "running" });
  assert.deepEqual(fake.matrices, [f1, none, shiftCbm, none]);
  assert.deepEqual(seen, [...Array(4).fill(f1), ...Array(4).fill(none), ...Array(4).fill(shiftCbm), ...Array(4).fill(none)]);
  assert.equal(fake.nmis, 1, "RESTORE of the second tap");
  assert.equal(fake.running, true);
  assert.equal(fake.checkpoints.size, 0, "the frame clock is gone");
  // A stopped machine stays stopped.
  await session.handle("execution", { action: "pause", space: "c64" });
  assert.deepEqual(await session.handle("press", { taps: [{ keys: [], restore: true }], frames: 1 }), { taps: 1, state: "stopped" });
  assert.equal(fake.nmis, 2);
  assert.equal(fake.running, false);
  await session.close();
});

test("a breakpoint ends a press early: all keys go up, and the machine stays stopped", async () => {
  const { fake, session } = await startSession();
  await session.handle("breakpoint", { action: "add", address: 0x2000, space: "c64" });
  let stops = 0;
  fake.onResume = (vice) => {
    const clock = clockOf(vice);
    if (clock === undefined) return undefined;
    stops++;
    const user = [...vice.checkpoints.values()].find((checkpoint) => checkpoint.start === 0x2000)!;
    // The second frame of the hold of the first tap runs into the breakpoint.
    return stops === 3 ? { pc: 0x2000, hits: [user.number] } : { pc: 0x1000, hits: [clock.number] };
  };
  const result = await session.handle("press", { taps: [{ keys: [63], restore: false }, { keys: [4], restore: false }], frames: 2 });
  assert.deepEqual(result, { taps: 0, state: "stopped", stopReason: "breakpoint", pc: 0x2000, space: "c64", pointId: 1 });
  assert.deepEqual(fake.matrices, [[0, 0, 0, 0, 0, 0, 0, 0x80], [0, 0, 0, 0, 0, 0, 0, 0]], "STOP went down and up, F1 never");
  assert.equal(fake.running, false);
  await session.close();
});

test("press at the reset stop is refused until an instruction ran", async () => {
  const { fake, session } = await startSession();
  await session.handle("reset", { mode: "hard", run: false });
  await assert.rejects(session.handle("press", { taps: [{ keys: [4], restore: false }], frames: 1 }), failsWith("operation-failed", /reset stop of c64_reset.*Step one instruction/));
  assert.equal(fake.commands.filter((command) => command === Command.dump).length, 0, "no key reached VICE");
  await session.close();
});

test("a snapshot of a layout that c64-re-tools does not know is not changed: press is not implemented, and the host console tells why", async () => {
  const logged: string[] = [];
  const { fake, session } = await startSession({}, (line) => logged.push(line));
  fake.keyboardVersion = { major: 1, minor: 2 };
  await assert.rejects(session.handle("press", { taps: [{ keys: [4], restore: false }], frames: 1 }), failsWith("not-implemented", /^Keys of the keyboard matrix are not implemented in this setup./));
  assert.equal(fake.undumps.length, 0, "the machine was not restored");
  assert.match(logged.join("\n"), /c64_press was used, and this VICE writes snapshots that c64-re-tools does not know: the snapshot has KEYBOARD 1\.2/);
  await session.close();
});

test("a stop on a JAM opcode is a jam; another unexplained stop is an error", async () => {
  const { fake, session } = await startSession();
  fake.ram[0x3000] = 0x02;
  fake.onResume = () => ({ pc: 0x3000, hits: [] });
  assert.deepEqual(await session.handle("runUntil", { target: { kind: "address", address: 0xc0ff, space: "c64" }, timeoutFrames: 2 }), {
    reached: false,
    stopReason: "jam",
    state: "stopped",
    pc: 0x3000,
    space: "c64",
  });
  // The JAM holds the CPU: the next run is a jam at once, and a step is refused.
  fake.ram[0x3000] = 0xea;
  let resumes = 0;
  fake.onResume = () => {
    resumes++;
    return { pc: 0x3000, hits: [] };
  };
  assert.equal((await session.handle("execution", { action: "advance-frames", count: 1, space: "c64" })).stopReason, "jam");
  assert.equal(resumes, 0);
  await assert.rejects(session.handle("execution", { action: "step", count: 1, space: "c64" }), /The CPU is jammed/);
  assert.equal(fake.checkpoints.size, 0);
  await session.close();

  const other = await startSession();
  other.fake.ram[0x3000] = 0xea;
  other.fake.onResume = () => ({ pc: 0x3000, hits: [] });
  await assert.rejects(other.session.handle("execution", { action: "advance-frames", count: 1, space: "c64" }), failsWith("operation-failed"));
  assert.equal(other.fake.checkpoints.size, 0);
  await other.session.close();
});

test("a raster target the machine already stands in waits for its next pass", async () => {
  const { fake, session } = await startSession();
  // The machine stands at line 100, cycle 20: inside a target window that starts at line 99.
  const target = (vice: FakeVice) => [...vice.checkpoints.values()].find((checkpoint) => checkpoint.condition?.startsWith("((RL == $63)"))!;
  const clock = (vice: FakeVice) => [...vice.checkpoints.values()].find((checkpoint) => checkpoint !== target(vice))!;
  let stops = 0;
  fake.onResume = (vice) => {
    stops++;
    if (stops === 1) {
      assert.equal(target(vice).enabled, false, "deferred until the clock has armed");
      return { pc: 0x1000, hits: [clock(vice).number] };
    }
    assert.equal(target(vice).enabled, true);
    return { pc: 0x1001, hits: [target(vice).number] };
  };
  const result = await session.handle("runUntil", { target: { kind: "raster", line: 99 }, timeoutFrames: 3 });
  assert.equal(result.stopReason, "target");
  assert.equal(stops, 2);
  await assert.rejects(session.handle("runUntil", { target: { kind: "raster", line: 312 }, timeoutFrames: 3 }), failsWith("invalid-input"));
  await session.close();
});

test("a refused run-until target leaves a running machine running and sends VICE nothing", async () => {
  const { fake, session } = await startSession();
  await assert.rejects(session.handle("runUntil", { target: { kind: "raster", line: 312 }, timeoutFrames: 3 }), failsWith("invalid-input"));
  await assert.rejects(
    session.handle("runUntil", { target: { kind: "memory", address: 0x10, operator: "eq", value: 1, space: "drive8", view: "cpu" }, timeoutFrames: 3 }),
    failsWith("unsupported-in-space"),
  );
  await assert.rejects(
    session.handle("runUntil", { target: { kind: "address", address: 0xc000, space: "c64", condition: { kind: "raster", line: 0, cycle: 63 } }, timeoutFrames: 3 }),
    failsWith("invalid-input"),
  );
  assert.deepEqual(fake.commands, []);
  assert.equal(fake.running, true);
  assert.equal((await session.handle("status", {})).state, "running");
  await session.close();
});

/** The newest exec checkpoint over all of C64 memory: the one that completes a drive stop. */
function boundaryOf(fake: FakeVice) {
  return [...fake.checkpoints.values()].filter((checkpoint) => checkpoint.start === 0 && checkpoint.end === 0xffff && checkpoint.memspace === 0).at(-1);
}

test("a stop in the drive is completed at the computer's next instruction before a run reports it", async () => {
  const { fake, session } = await startSession();
  await session.handle("breakpoint", { action: "add", address: 0x0300, space: "drive8" });
  const drive = [...fake.checkpoints.values()].find((checkpoint) => checkpoint.memspace === 1)!;
  let stops = 0;
  fake.onResume = (vice) => {
    stops++;
    // The drive hits twice before the computer gets to its next instruction.
    if (stops <= 2) return { pc: 0x1234, hits: [drive.number] };
    return { pc: 0x1236, hits: [boundaryOf(vice)!.number] };
  };
  // The result gives the drive's pc: the computer's is $1236.
  assert.deepEqual(await session.handle("execution", { action: "advance-frames", count: 5, space: "c64" }), {
    state: "stopped",
    pc: (await session.handle("registersGet", { space: "drive8" })).pc,
    space: "drive8",
    advancedFrames: 0,
    stopReason: "breakpoint",
    pointId: 1,
  });
  assert.equal(stops, 3);
  assert.deepEqual([...fake.checkpoints.values()].map((checkpoint) => checkpoint.number), [drive.number], "only the user breakpoint is left");
  await session.close();
});

test("a stop in the drive while running is completed before the next command", async () => {
  const { fake, session } = await startSession();
  await session.handle("breakpoint", { action: "add", address: 0x0300, space: "drive8" });
  const drive = [...fake.checkpoints.values()].find((checkpoint) => checkpoint.memspace === 1)!;
  await session.handle("execution", { action: "pause", space: "c64" });
  fake.onResume = (vice) => (boundaryOf(vice) === undefined ? { pc: 0x1234, hits: [drive.number] } : { pc: 0x1236, hits: [boundaryOf(vice)!.number] });
  await session.handle("execution", { action: "resume", space: "c64" });
  await waitFor(() => !fake.running);
  // Let the session read the stop events before the next command.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal((await session.handle("registersGet", { space: "c64" })).pc, 0x1236);
  assert.equal(fake.checkpoints.size, 1);
  await session.close();
});

/** A session with a drive 8 breakpoint whose stop completes at $1236, one instruction after the drive stop at $1234. */
async function sessionWithDriveBreakpoint() {
  const { fake, session } = await startSession();
  await session.handle("breakpoint", { action: "add", address: 0x0300, space: "drive8" });
  const drive = [...fake.checkpoints.values()].find((checkpoint) => checkpoint.memspace === 1)!;
  fake.onResume = (vice) => (boundaryOf(vice) === undefined ? undefined : { pc: 0x1236, hits: [boundaryOf(vice)!.number] });
  fake.stopsAtNextCommand = { pc: 0x1234, checkpoint: drive.number };
  return { fake, session };
}

test("a stop in the drive that status sees first is completed before status reports the pc", async () => {
  const { fake, session } = await sessionWithDriveBreakpoint();
  assert.deepEqual(await session.handle("status", {}), {
    state: "stopped",
    videoStandard: "pal",
    warp: false,
    window: false,
    cartridge: false,
    // The drive's pc: the computer's is $1236.
    pc: (await session.handle("registersGet", { space: "drive8" })).pc,
    stopReason: "breakpoint",
    pointId: 1,
    space: "drive8",
  });
  assert.equal(fake.running, false);
  assert.equal(fake.checkpoints.size, 1, "only the user breakpoint is left");
  await session.close();
});

test("status names the breakpoint or the JAM that stopped the machine, until it runs again", async () => {
  const { fake, session } = await startSession();
  await session.handle("breakpoint", { action: "add", address: 0x2000, space: "c64" });
  const user = [...fake.checkpoints.values()].find((checkpoint) => checkpoint.start === 0x2000)!;
  fake.stopsAtNextCommand = { pc: 0x2000, checkpoint: user.number };
  const stopped = await session.handle("status", {});
  assert.deepEqual([stopped.state, stopped.pc, stopped.stopReason, stopped.pointId], ["stopped", 0x2000, "breakpoint", 1]);
  // The fake hits an exec checkpoint at the pc again when it resumes.
  await session.handle("registersSet", { space: "c64", values: { pc: 0x2100 } });
  await session.handle("execution", { action: "resume", space: "c64" });
  await session.handle("execution", { action: "pause", space: "c64" });
  const paused = await session.handle("status", {});
  assert.equal(paused.stopReason, undefined, "a pause is no stop reason");
  fake.ram[paused.pc!] = 0x02;
  assert.equal((await session.handle("status", {})).stopReason, "jam", "a JAM opcode at the pc");
  await session.close();
});

test("a stop in the drive that a pause meets is completed before the pause reports the pc", async () => {
  const { fake, session } = await sessionWithDriveBreakpoint();
  assert.deepEqual(await session.handle("execution", { action: "pause", space: "c64" }), { state: "stopped", pc: 0x1236 });
  assert.equal(fake.checkpoints.size, 1, "only the user breakpoint is left");
  await session.close();
});

test("a drive stop that the computer does not complete is refused and leaves no checkpoint behind", async () => {
  const { fake, session } = await startSession();
  await session.handle("breakpoint", { action: "add", address: 0x0300, space: "drive8" });
  const drive = [...fake.checkpoints.values()].find((checkpoint) => checkpoint.memspace === 1)!;
  fake.onResume = () => ({ pc: 0x1234, hits: [drive.number] });
  await assert.rejects(session.handle("execution", { action: "advance-frames", count: 5, space: "c64" }), failsWith("operation-failed"));
  assert.equal(fake.checkpoints.size, 1);
  assert.equal(fake.running, false);
  await session.close();
});

test("memory search uses the selected view and space and restores the monitor defaults", async () => {
  const { fake, session } = await startSession();
  // The fake's RAM holds address & $ff at each address; its ROM holds the high byte.
  const ram = await session.handle("memorySearch", { start: 0x1000, end: 0x1fff, pattern: [0x10, null, 0x12], space: "c64", view: "ram", maxResults: 100 });
  assert.deepEqual(ram.matches, [0x1010, 0x1110, 0x1210, 0x1310, 0x1410, 0x1510, 0x1610, 0x1710, 0x1810, 0x1910, 0x1a10, 0x1b10, 0x1c10, 0x1d10, 0x1e10, 0x1f10]);
  const limited = await session.handle("memorySearch", { start: 0x1000, end: 0x1fff, pattern: [0x10], space: "c64", view: "ram", maxResults: 3 });
  assert.equal(limited.matches.length, 3);
  fake.drive[0x0300] = 0xaa;
  assert.deepEqual((await session.handle("memorySearch", { start: 0, end: 0xffff, pattern: [0xaa], space: "drive8", view: "cpu", maxResults: 10 })).matches, [0x0300]);
  assert.deepEqual([fake.textDevice, fake.textBank], ["c", "cpu"]);
  assert.equal(fake.running, true);
  await session.close();
});

test("memory compare reports equality, the count and the first differences", async () => {
  const { fake, session } = await startSession();
  fake.drive.set(fake.ram.subarray(0x2000, 0x2010), 0x0100);
  fake.drive[0x0105] = 0xff;
  const result = await session.handle("memoryCompare", {
    left: { address: 0x2000, space: "c64", view: "cpu" },
    right: { address: 0x0100, space: "drive8", view: "cpu" },
    size: 16,
  });
  assert.deepEqual(result, { equal: false, differentBytes: 1, firstDifferences: [{ offset: 5, left: 0x05, right: 0xff }] });
  const same = await session.handle("memoryCompare", {
    left: { address: 0x2000, space: "c64", view: "cpu" },
    right: { address: 0x2000, space: "c64", view: "ram" },
    size: 64,
  });
  assert.deepEqual(same, { equal: true, differentBytes: 0, firstDifferences: [] });
  await session.close();
});

test("disassembly returns count instructions and stops at the end of memory", async () => {
  const { fake, session } = await startSession();
  const listing = await session.handle("disassemble", { address: 0x2000, count: 3, space: "c64", view: "cpu" });
  assert.deepEqual(listing.instructions.map((instruction) => instruction.address), [0x2000, 0x2001, 0x2002]);
  assert.deepEqual(listing.instructions[0], { address: 0x2000, bytes: "00", text: "LDA #$00" });
  const end = await session.handle("disassemble", { address: 0xfffe, count: 10, space: "c64", view: "cpu" });
  assert.equal(end.instructions.length, 2);
  assert.deepEqual([fake.textDevice, fake.textBank], ["c", "cpu"]);
  await session.close();
});

test("CPU history maps each instruction's clock to its raster position", async () => {
  const { fake, session } = await startSession();
  await session.handle("execution", { action: "pause", space: "c64" });
  // The machine stands at line 100, cycle 20, clock 1000000. PAL lines have 63 cycles.
  fake.history = [
    ".C:e5cd  A5 C6       LDA $C6        A:00 X:00 Y:0a SP:f3 ..-...Z.      999997",
    ".C:e5cf  85 CC       STA $CC        A:00 X:00 Y:0a SP:f3 ..-...Z.      999917",
  ];
  const { entries } = await session.handle("cpuHistory", { limit: 2, space: "c64" });
  // 3 cycles back is line 100 cycle 17; 83 cycles back is 100 * 63 + 20 - 83 = 99 * 63: line 99 cycle 0.
  assert.deepEqual(
    entries.map((entry) => [entry.address, entry.rasterLine, entry.rasterCycle]),
    [
      [0xe5cd, 100, 17],
      [0xe5cf, 99, 0],
    ],
  );
  const drive = await session.handle("cpuHistory", { limit: 1, space: "drive8" });
  assert.equal(drive.entries[0]!.rasterLine, undefined, "drive history has no raster position");
  await session.close();
});

test("the backtrace reads the stack of the selected CPU", async () => {
  const { fake, session } = await startSession();
  fake.ram.set([0x20, 0x10, 0xc1], 0xc100);
  fake.ram.set([0x02, 0xc1], 0x01fa); // SP $f9: return $c102
  assert.deepEqual(await session.handle("backtrace", { depth: 4, space: "c64" }), { frames: [{ address: 0xc110, returnAddress: 0xc103 }] });
  await session.close();
});

test("the stopwatch counts cycles from session start, then from each start", async () => {
  const { fake, session } = await startSession();
  fake.clock += 500n;
  assert.deepEqual(await session.handle("timing", { action: "read" }), { cycles: "500" });
  assert.deepEqual(await session.handle("timing", { action: "start" }), { started: true });
  fake.clock += 19656n;
  assert.deepEqual(await session.handle("timing", { action: "read" }), { cycles: "19656" });
  await session.close();
});

test("a reset and an autostart start the stopwatch again, so a read after them is never negative", async () => {
  const { fake, session } = await startSession();
  fake.clock += 500n;
  await session.handle("timing", { action: "start" });
  await session.handle("reset", { mode: "soft", run: true });
  fake.clock += 100n;
  assert.deepEqual(await session.handle("timing", { action: "read" }), { cycles: "106" });
  await session.handle("timing", { action: "start" });
  await session.handle("autostart", { type: "prg", index: 0, run: true }, [Buffer.from([0x01, 0x08, 0x60])]);
  assert.deepEqual(await session.handle("timing", { action: "read" }), { cycles: "6" });
  await session.close();
});

test("the profiler runs from session start; profile and memmap read through it", async () => {
  const { fake, session } = await startSession();
  assert.equal(fake.profilerOn, true);
  fake.profileRows = ["      1000  50.0%        800  40.0% c000", "       500  25.0%        500  25.0% c100"];
  assert.deepEqual(await session.handle("profile", { action: "read", limit: 1 }), {
    entries: [{ address: 0xc000, totalCycles: "1000", selfCycles: "800", percent: 40 }],
  });
  const starts = fake.profileStarts;
  assert.deepEqual(await session.handle("profile", { action: "clear" }), { cleared: true });
  assert.equal(fake.profileStarts, starts + 1, "clear starts the profiler again");
  fake.memmapRows = ["c000: --- --- r-x", "c001: --- --- r-x"];
  assert.deepEqual(await session.handle("memmap", { action: "read", start: 0xc000, end: 0xc0ff, maxRanges: 10 }), {
    ranges: [{ start: 0xc000, end: 0xc001, flags: 5 }],
  });
  assert.deepEqual(await session.handle("memmap", { action: "clear" }), { cleared: true });
  assert.equal(fake.memmapCleared, true);
  assert.equal(fake.running, true);
  await session.close();
});

test("screen baselines: capture under a name, compare with mask and ratio, list, remove", async () => {
  const { fake, session } = await startSession();
  fake.ram[0xd020] = 2;
  fake.ram[0xd021] = 6;
  assert.equal((await session.handle("screenCapture", { baseline: "title" })).baseline, "title");
  assert.deepEqual(await session.handle("screenBaselines", {}), { baselines: ["title"] });

  const same = await session.handle("screenCompare", { baseline: "title", maxMismatchRatio: 0, mask: [], includeDiff: false });
  assert.deepEqual(same, { match: true, mismatchingPixels: 0, comparedPixels: 384 * 272, mismatchRatio: 0 });

  // A new border colour changes every border pixel: 384x272 minus the 320x200 window.
  fake.ram[0xd020] = 5;
  const border = 384 * 272 - 320 * 200;
  const changed = await session.handle("screenCompare", { baseline: "title", maxMismatchRatio: 0, mask: [], includeDiff: true });
  assert.equal(changed.match, false);
  assert.equal(changed.mismatchingPixels, border);
  assert.deepEqual(changed.bounds, { x: 0, y: 0, width: 384, height: 272 });
  assert.ok(changed.diffPng !== undefined && readPng(Buffer.from(changed.diffPng, "base64")).width === 384);
  const tolerated = await session.handle("screenCompare", { baseline: "title", maxMismatchRatio: 0.5, mask: [], includeDiff: false });
  assert.equal(tolerated.match, true, "the border is under half the frame");
  // A mask over the border leaves the 320x200 window, which is the same.
  const window = await session.handle("screenCompare", {
    baseline: "title",
    maxMismatchRatio: 0,
    mask: [
      { x: 0, y: 0, width: 384, height: 36 },
      { x: 0, y: 236, width: 384, height: 36 },
      { x: 0, y: 36, width: 32, height: 200 },
      { x: 352, y: 36, width: 32, height: 200 },
    ],
    includeDiff: false,
  });
  assert.deepEqual(window, { match: true, mismatchingPixels: 0, comparedPixels: 320 * 200, mismatchRatio: 0 });
  // Masking the whole frame leaves nothing to compare: that is no match, it is invalid input.
  await assert.rejects(
    session.handle("screenCompare", { baseline: "title", maxMismatchRatio: 0, mask: [{ x: 0, y: 0, width: 384, height: 272 }], includeDiff: false }),
    failsWith("invalid-input", /mask covers the whole screen/),
  );

  assert.deepEqual(await session.handle("screenDiscard", { baseline: "title" }), { removed: true });
  await assert.rejects(session.handle("screenDiscard", { baseline: "title" }), failsWith("not-found"));
  await assert.rejects(session.handle("screenCompare", { baseline: "title", maxMismatchRatio: 0, mask: [], includeDiff: false }), failsWith("not-found"));
  assert.equal(fake.running, true);
  await session.close();
});

test("snapshots save, restore to stopped, list and remove", async () => {
  const { fake, session } = await startSession();
  await session.handle("execution", { action: "pause", space: "c64" });
  fake.ram[0xc000] = 0x11;
  assert.deepEqual(await session.handle("snapshot", { action: "save", name: "before-boss" }), { saved: true, name: "before-boss" });
  fake.ram[0xc000] = 0x99;
  await session.handle("execution", { action: "resume", space: "c64" });
  assert.deepEqual(await session.handle("snapshot", { action: "restore", name: "before-boss" }), { restored: true, state: "stopped" });
  assert.equal(fake.ram[0xc000], 0x11);
  assert.equal(fake.running, false);
  assert.equal((await session.handle("status", {})).state, "stopped");
  assert.deepEqual(await session.handle("snapshot", { action: "list" }), { snapshots: ["before-boss"] });
  assert.deepEqual(await session.handle("snapshot", { action: "remove", name: "before-boss" }), { removed: true });
  await assert.rejects(session.handle("snapshot", { action: "restore", name: "before-boss" }), failsWith("not-found"));
  await session.close();
});

test("a snapshot restore keeps the stopwatch reading", async () => {
  const { fake, session } = await startSession();
  fake.clock += 500n;
  await session.handle("snapshot", { action: "save", name: "early" });
  fake.clock += 1000n;
  await session.handle("snapshot", { action: "restore", name: "early" });
  assert.deepEqual(await session.handle("timing", { action: "read" }), { cycles: "1500" });
  fake.clock += 100n;
  assert.deepEqual(await session.handle("timing", { action: "read" }), { cycles: "1600" });
  await session.close();
});

test("observe reads every asked part from one stop and keeps the run state", async () => {
  const { fake, session } = await startSession();
  fake.ram[0xd020] = 2;
  fake.commands.length = 0;
  const observed = await session.handle("observe", {
    registers: "c64",
    memory: [{ address: 0x1000, size: 2, space: "c64", view: "ram" }],
    vicii: true,
    sprites: [0],
    cia: "1",
    sid: true,
    screen: true,
    timing: true,
  });
  assert.equal(observed.registers?.pc, 0xe5cf);
  assert.deepEqual(observed.memory, [{ address: 0x1000, data: "0001" }]);
  assert.equal(observed.vicii?.borderColor, 2);
  assert.equal(observed.sprites?.length, 1);
  assert.equal(observed.cia?.[0]?.id, 1);
  assert.equal(observed.sid?.voices.length, 3);
  assert.deepEqual(observed.timing, { rasterLine: 100, rasterCycle: 20 });
  assert.equal(observed.screen?.width, 384);
  // One stop for everything: exactly one resume at the end.
  assert.equal(fake.commands.filter((command) => command === Command.exit).length, 1);
  assert.equal(fake.running, true);
  const only = await session.handle("observe", { timing: true });
  assert.deepEqual(Object.keys(only), ["timing"]);
  await session.close();
});

test("after a restore, the history gives only the instructions that ran after it", () => {
  const at = (...clocks: number[]) => clocks.map((clock) => ({ clock: BigInt(clock) }));
  assert.deepEqual(entriesSince(at(10, 20, 30), undefined, 40n), at(10, 20, 30));
  // Restored at clock 100 (later than the old run): the old entries are before it.
  assert.deepEqual(entriesSince(at(10, 20, 30, 101, 105), 100n, 106n), at(101, 105));
  // Restored at clock 5 (earlier): the old entries have larger clocks, and the order breaks there.
  assert.deepEqual(entriesSince(at(10, 20, 30, 6, 9), 5n, 9n), at(6, 9));
  // Nothing ran after the restore: every entry is old, and later than now.
  assert.deepEqual(entriesSince(at(10, 20, 30), 5n, 5n), []);
});

test("pause and resume act on the whole machine and refuse space drive8", async () => {
  const { session } = await startSession();
  for (const action of ["pause", "resume"] as const) {
    await assert.rejects(session.handle("execution", { action, space: "drive8" }), /stops or runs the whole machine/);
  }
  await session.close();
});

test("a drive history entry gets its bytes and text from drive memory while the opcode there is the same", () => {
  const memory = new Uint8Array(0x10000);
  memory.set([0x20, 0xa6, 0xd5], 0xd599);
  const entry = { address: 0xd599, bytes: "20a600", text: "JSR $00a6", a: 0, x: 0, y: 0, sp: 0 };
  assert.deepEqual(driveEntry(entry, memory), { ...entry, bytes: "20a6d5", text: "JSR $d5a6" });
  memory[0xd599] = 0xea;
  assert.deepEqual(driveEntry(entry, memory), entry, "changed code keeps what the emulator recorded");
});

test("a snapshot save at the reset stop is refused until an instruction ran", async () => {
  const { session } = await startSession();
  await session.handle("reset", { mode: "hard", run: false });
  await assert.rejects(session.handle("snapshot", { action: "save", name: "at-reset" }), failsWith("operation-failed", /Step one instruction/));
  await session.handle("execution", { action: "step", count: 1, space: "c64" });
  assert.deepEqual(await session.handle("snapshot", { action: "save", name: "at-reset" }), { saved: true, name: "at-reset" });
  await session.close();
});

test("a snapshot file restore at the reset stop saves no backup there, and the restore leaves the reset stop", async () => {
  const { fake, session } = await startSession();
  await session.handle("snapshot", { action: "save", name: "early" });
  const exported: Buffer[] = [];
  await session.handle("snapshotFile", { action: "export", name: "early" }, [], exported);
  await session.handle("reset", { mode: "hard", run: false });
  const saves = fake.commands.filter((command) => command === Command.dump).length;
  assert.deepEqual(await session.handle("snapshotFile", { action: "restore" }, exported), { restored: true, state: "stopped" });
  assert.equal(fake.commands.filter((command) => command === Command.dump).length, saves, "no snapshot is saved at the reset stop");
  assert.deepEqual(await session.handle("snapshot", { action: "save", name: "after" }), { saved: true, name: "after" });
  await session.close();
});

test("removing a point names the other kind when the id is of a watchpoint", async () => {
  const { session } = await startSession();
  const watch = await session.handle("watchpoint", { action: "add", address: 0xd020, size: 1, access: "write", space: "c64" });
  await assert.rejects(session.handle("breakpoint", { action: "remove", id: (watch as { id: number }).id }), failsWith("not-found", /is a watchpoint: use c64_watchpoint/));
  await session.close();
});
