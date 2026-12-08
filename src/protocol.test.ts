import assert from "node:assert/strict";
import { test } from "node:test";

import { encodeFrame, MAX_ATTACHMENT_BYTES, MAX_FRAME_BYTES, MessageReader } from "./protocol/framing.ts";
import { checkHello, checkRelease, HOST_PROTOCOL_ID, HOST_PROTOCOL_VERSION, parseClientMessage, parseHostMessage, ProtocolError, shownMessage, STOP_AND_ASK, WireFailure, withStopAndAsk } from "./protocol/messages.ts";
import { isRelativePath, MAX_DISK_SECTORS, validateToolParams, validateToolResult } from "./protocol/tools.ts";
import { attachmentCount, MAX_MASK_RECTANGLES, validateViceParams, validateViceResult } from "./protocol/vice.ts";
import { FrameDecoder } from "./protocol/framing.testkit.ts";

const RELEASE = "2.1.4";
const hello = { type: "hello", protocol: HOST_PROTOCOL_ID, version: HOST_PROTOCOL_VERSION, release: RELEASE, role: "vice-session" } as const;

test("a frame is a 4-byte big-endian length followed by UTF-8 JSON", () => {
  const frame = encodeFrame({ type: "ready", release: RELEASE });
  const body = Buffer.from('{"type":"ready","release":"2.1.4"}', "utf8");
  assert.equal(frame.readUInt32BE(0), body.length);
  assert.deepEqual(frame.subarray(4), body);
});

test("the decoder reassembles frames split at every byte boundary", () => {
  const stream = Buffer.concat([encodeFrame(hello), encodeFrame({ type: "request", id: 7, op: "status", params: {} })]);
  for (let split = 0; split <= stream.length; split++) {
    const decoder = new FrameDecoder();
    const messages = [...decoder.push(stream.subarray(0, split)), ...decoder.push(stream.subarray(split))];
    assert.deepEqual(messages, [hello, { type: "request", id: 7, op: "status", params: {} }]);
  }
});

test("the decoder refuses an oversized length before buffering the body", () => {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(MAX_FRAME_BYTES + 1, 0);
  assert.throws(() => new FrameDecoder().push(header), ProtocolError);
});

test("the decoder refuses a body that is not JSON or not UTF-8", () => {
  const frameOf = (body: Buffer) => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    return Buffer.concat([header, body]);
  };
  assert.throws(() => new FrameDecoder().push(frameOf(Buffer.from("{nope", "utf8"))), /not valid JSON/);
  assert.throws(() => new FrameDecoder().push(frameOf(Buffer.from([0x22, 0xff, 0x22]))), /not valid UTF-8/);
});

test("the encoder refuses a frame larger than the limit", () => {
  const huge = { type: "reply", id: 1, result: "x".repeat(MAX_FRAME_BYTES) } as const;
  assert.throws(() => encodeFrame(huge), ProtocolError);
});

test("client messages are validated", () => {
  assert.deepEqual(parseClientMessage(hello), hello);
  assert.deepEqual(parseClientMessage({ ...hello, videoStandard: "ntsc" }), { ...hello, videoStandard: "ntsc" });
  assert.throws(() => parseClientMessage({ ...hello, role: "admin" }), ProtocolError);
  assert.throws(() => parseClientMessage({ ...hello, release: 2 }), ProtocolError);
  const { release: _release, ...older } = hello;
  assert.deepEqual(parseClientMessage(older), older, "a client of an older protocol version sends no release; the handshake refuses it");
  assert.throws(() => parseClientMessage({ ...hello, videoStandard: "secam" }), ProtocolError);
  assert.throws(() => parseClientMessage({ type: "hello", role: "tool" }), ProtocolError);
  assert.throws(() => parseClientMessage({ type: "request", id: -1, op: "status", params: {} }), ProtocolError);
  assert.throws(() => parseClientMessage({ type: "request", id: 1, op: "status" }), ProtocolError);
  assert.throws(() => parseClientMessage({ type: "shutdown" }), ProtocolError);
  assert.deepEqual(parseClientMessage({ type: "ping" }), { type: "ping" });
  assert.throws(() => parseClientMessage([]), ProtocolError);
});

test("host messages are validated", () => {
  assert.deepEqual(parseHostMessage({ type: "ready", release: RELEASE }), { type: "ready", release: RELEASE });
  assert.throws(() => parseHostMessage({ type: "ready" }), ProtocolError);
  assert.throws(() => parseHostMessage({ type: "ready", release: 2 }), ProtocolError);
  assert.deepEqual(parseHostMessage({ type: "pong" }), { type: "pong" });
  const error = { code: "machine-unavailable", message: "VICE did not start" };
  assert.deepEqual(parseHostMessage({ type: "error", error }), { type: "error", error });
  assert.deepEqual(parseHostMessage({ type: "reply", id: 3, error }), { type: "reply", id: 3, error });
  assert.deepEqual(parseHostMessage({ type: "reply", id: 3, result: { a: 1 } }), { type: "reply", id: 3, result: { a: 1 } });
  assert.throws(() => parseHostMessage({ type: "reply", id: 3 }), ProtocolError);
  assert.throws(() => parseHostMessage({ type: "reply", id: 3, error: { code: "boom", message: "x" } }), ProtocolError);
});

test("a hello from another protocol version or release is installation-incomplete without naming versions", () => {
  assert.equal(checkHello(hello, RELEASE), undefined);
  const { release: _release, ...noRelease } = hello;
  for (const [other, host] of [
    [{ ...hello, version: HOST_PROTOCOL_VERSION - 1 }, RELEASE],
    [{ ...hello, version: HOST_PROTOCOL_VERSION + 1 }, RELEASE],
    [{ ...hello, protocol: "something-else" }, RELEASE],
    [noRelease, RELEASE],
    [hello, "2.1.5"],
    [hello, "2.1.3"],
  ] as const) {
    const failure = checkHello(other, host);
    assert.equal(failure?.code, "installation-incomplete");
    assert.doesNotMatch(failure.message, /\b\d+\b|protocol/);
  }
});

test("a version refusal names the older side and how to update it", () => {
  const olderHost = checkHello({ ...hello, version: HOST_PROTOCOL_VERSION + 1 }, RELEASE)!.message;
  assert.match(olderHost, /host runtime is from an older release/);
  assert.match(olderHost, /start it again with the same npx command/);
  const olderClient = checkHello({ ...hello, version: HOST_PROTOCOL_VERSION - 1 }, RELEASE)!.message;
  assert.match(olderClient, /This client is from an older release/);
  assert.match(olderClient, /Restart the agent session/);
  assert.match(olderClient, /c64-re-tools update/);
});

test("a release mismatch at the same protocol version names the older side; a development checkout passes against any release", () => {
  const older = (client: string, host: string) => {
    const failure = checkRelease(client, host);
    return failure === undefined ? "none" : /^The c64-re-tools host runtime is from an older release/.test(failure.message) ? "host" : "client";
  };
  assert.equal(older("2.1.4", "2.1.4"), "none");
  assert.equal(older("2.1.4", "2.1.3"), "host");
  assert.equal(older("2.1.4", "2.2.0"), "client");
  assert.equal(older("2.10.0", "2.9.9"), "host", "numbers, not text");
  assert.equal(older("2.2.0", "2.2.0-rc.1"), "host", "a prerelease comes before its release");
  assert.equal(older("2.2.0-rc.2", "2.2.0-rc.10"), "client");
  assert.equal(older("2.2.0-rc.1", "2.2.0"), "client");
  assert.equal(older("0.0.0-development", "0.0.0-development"), "none");
  assert.equal(older("0.0.0-development", "2.1.4"), "none");
  assert.equal(older("2.1.4", "0.0.0-development"), "none");
  assert.equal(checkHello({ ...hello, release: "0.0.0-development" }, RELEASE), undefined);
  assert.match(checkHello(hello, "2.1.5")!.message, /Restart the agent session, so that npx starts the newest MCP server/);
});

test("operation parameters are validated with invalid-input", () => {
  assert.deepEqual(validateViceParams("memoryRead", { address: 0xe000, size: 16, space: "c64", view: "cpu" }), {
    address: 0xe000,
    size: 16,
    space: "c64",
    view: "cpu",
  });
  assert.deepEqual(validateViceParams("registersGet", { space: "drive8" }), { space: "drive8" });
  assert.deepEqual(validateViceParams("status", {}), {});
  for (const params of [
    { address: 0x10000, size: 1, space: "c64", view: "cpu" },
    { address: 0, size: 0, space: "c64", view: "cpu" },
    { address: 0, size: 4097, space: "c64", view: "cpu" },
    { address: 0xfff0, size: 17, space: "c64", view: "cpu" },
    { address: 0, size: 1, space: "drive9", view: "cpu" },
    { address: 0, size: 1, space: "c64", view: "rom" },
  ]) {
    assert.throws(
      () => validateViceParams("memoryRead", params),
      (error: unknown) => error instanceof WireFailure && error.code === "invalid-input",
    );
  }
  assert.throws(() => validateViceParams("reboot" as never, {}), WireFailure);
});

test("an operation refuses a field it does not take, also inside a nested object", () => {
  const unknown = (field: string) => (error: unknown) => error instanceof WireFailure && error.code === "invalid-input" && error.message.endsWith(`: ${field}`);
  const range = { address: 0, size: 1, space: "c64", view: "cpu" };
  assert.throws(() => validateViceParams("status", { verbose: true }), unknown("verbose"));
  assert.throws(() => validateViceParams("memoryRead", { ...range, format: "hex" }), unknown("format"));
  assert.throws(() => validateViceParams("snapshot", { action: "list", name: "a" }), unknown("name"));
  assert.throws(() => validateViceParams("breakpoint", { action: "list", space: "c64" }), unknown("space"));
  assert.throws(() => validateViceParams("breakpoint", { action: "add", address: 0, space: "c64", access: "read" }), unknown("access"));
  assert.deepEqual(validateViceParams("breakpoint", { action: "add", address: 0xc000, space: "c64", size: 128 }), { action: "add", address: 0xc000, space: "c64", size: 128 }, "a breakpoint over a range");
  assert.throws(() => validateViceParams("breakpoint", { action: "add", address: 0xffff, space: "c64", size: 2 }), /inside \$0000-\$ffff/);
  assert.throws(() => validateViceParams("observe", { memory: [{ ...range, extra: 1 }] }), unknown("extra"));
  assert.throws(() => validateViceParams("memoryCompare", { left: { address: 0, space: "c64", view: "cpu", bank: 1 }, right: { address: 0, space: "c64", view: "cpu" }, size: 1 }), unknown("bank"));
  assert.throws(
    () => validateViceParams("screenCompare", { baseline: "b", maxMismatchRatio: 0, mask: [{ x: 0, y: 0, width: 1, height: 1, z: 0 }], includeDiff: false }),
    unknown("z"),
  );
  assert.throws(
    () => validateViceParams("runUntil", { target: { kind: "raster", line: 0, frame: 1 }, timeoutFrames: 1 }),
    unknown("frame"),
  );
  assert.throws(
    () => validateViceParams("runUntil", { target: { kind: "address", address: 0, space: "c64", condition: { kind: "register", register: "a", operator: "eq", value: 0, mask: 1 } }, timeoutFrames: 1 }),
    unknown("mask"),
  );
  assert.throws(() => validateToolParams("petcat.decode", { verbose: true }, [new Uint8Array(1)]), unknown("verbose"));
});

test("a screen comparison mask holds at most the rectangle limit", () => {
  const compare = (count: number) =>
    validateViceParams("screenCompare", { baseline: "b", maxMismatchRatio: 0, mask: Array.from({ length: count }, () => ({ x: 0, y: 0, width: 1, height: 1 })), includeDiff: false });
  assert.equal(compare(MAX_MASK_RECTANGLES).mask.length, MAX_MASK_RECTANGLES);
  assert.throws(
    () => compare(MAX_MASK_RECTANGLES + 1),
    (error: unknown) => error instanceof WireFailure && error.code === "invalid-input" && error.message === `mask must be a list of at most ${MAX_MASK_RECTANGLES} rectangles`,
  );
});

test("operation results are validated on the client", () => {
  const registers = { pc: 0xe5cf, a: 0, x: 0, y: 10, sp: 0xf3, flags: { n: false, v: false, b: true, d: false, i: true, z: false, c: false } };
  assert.deepEqual(validateViceResult("registersGet", registers), registers);
  assert.throws(() => validateViceResult("registersGet", { ...registers, a: 256 }), ProtocolError);
  assert.deepEqual(validateViceResult("memoryRead", { address: 1, data: "a900" }), { address: 1, data: "a900" });
  assert.throws(() => validateViceResult("memoryRead", { address: 1, data: "A9" }), ProtocolError);
  const compared = { match: false, mismatchingPixels: 3, comparedPixels: 100, mismatchRatio: 0.03 };
  assert.deepEqual(validateViceResult("screenCompare", compared), compared);
  assert.throws(() => validateViceResult("screenCompare", { ...compared, comparedPixels: 0 }), ProtocolError, "a comparison compares at least one pixel");
  assert.throws(() => validateViceResult("screenCompare", { ...compared, comparedPixels: 2 }), ProtocolError, "more mismatches than compared pixels");
  assert.throws(() => validateViceResult("memoryRead", { address: 1, data: "a9f" }), ProtocolError);
  // A point carries its condition; a reset that stops gives its pc.
  const point = { id: 1, address: 0x2100, space: "c64", enabled: true, condition: { kind: "register", register: "a", operator: "eq", value: 66 } };
  assert.deepEqual(validateViceResult("breakpoint", point), point);
  assert.throws(() => validateViceResult("breakpoint", { ...point, condition: { kind: "register", register: "q" } }), ProtocolError);
  assert.deepEqual(validateViceResult("reset", { state: "stopped", pc: 0xfce2 }), { state: "stopped", pc: 0xfce2 });
  assert.throws(() => validateViceResult("reset", { state: "stopped", pc: 0x10000 }), ProtocolError);
  const status = { state: "running", videoStandard: "pal", warp: false, window: false, cartridge: false };
  assert.deepEqual(validateViceResult("status", status), status);
  assert.throws(() => validateViceResult("status", { ...status, state: "unknown" }), ProtocolError);
  // cartridge is always given, so a missing field is an older host (D64).
  const { cartridge: _, ...older } = status;
  assert.throws(() => validateViceResult("status", older), ProtocolError);
});

test("write parameters are validated with invalid-input", () => {
  assert.deepEqual(validateViceParams("memoryWrite", { address: 0x2000, data: "a900", space: "c64", view: "ram" }), {
    address: 0x2000,
    data: "a900",
    space: "c64",
    view: "ram",
  });
  for (const params of [
    { address: 0x2000, data: "", space: "c64", view: "cpu" },
    { address: 0x2000, data: "A9", space: "c64", view: "cpu" },
    { address: 0xffff, data: "a900", space: "c64", view: "cpu" },
    { address: 0, data: "00".repeat(4097), space: "c64", view: "cpu" },
  ]) {
    assert.throws(() => validateViceParams("memoryWrite", params), WireFailure);
  }
  assert.deepEqual(validateViceParams("registersSet", { space: "c64", values: { pc: 0x2100, flags: { c: true } } }), {
    space: "c64",
    values: { pc: 0x2100, flags: { c: true } },
  });
  for (const values of [{}, { q: 1 }, { a: 256 }, { pc: -1 }, { flags: { q: true } }, { flags: { c: 1 } }]) {
    assert.throws(() => validateViceParams("registersSet", { space: "c64", values }), WireFailure, JSON.stringify(values));
  }
});

test("attachments follow their message as raw frames and reassemble at any split", () => {
  const request = { type: "request", id: 5, op: "diskAttach", params: { type: "d64" } } as const;
  const image = Buffer.from(Array.from({ length: 300 }, (_, index) => index & 0xff));
  const stream = Buffer.concat([encodeFrame(request, [image, Buffer.alloc(0), Buffer.from("ab")]), encodeFrame({ type: "hello", protocol: "p", version: 1, role: "tool" })]);
  for (const split of [0, 1, 4, 50, 200, stream.length - 3, stream.length]) {
    const reader = new MessageReader();
    const received = [...reader.push(stream.subarray(0, split)), ...reader.push(stream.subarray(split))];
    assert.equal(received.length, 2);
    assert.deepEqual(received[0]!.message, request, "the announcement is removed from the message");
    assert.deepEqual(received[0]!.attachments, [image, Buffer.alloc(0), Buffer.from("ab")]);
    assert.deepEqual(received[1]!.attachments, []);
  }
});

test("an attachment larger than one frame is split and rejoined", () => {
  const big = Buffer.alloc(MAX_FRAME_BYTES * 2 + 17, 0x5a);
  const [received] = new MessageReader().push(encodeFrame({ type: "request", id: 1, op: "autostart", params: {} }, [big]));
  assert.equal(received!.attachments[0]!.length, big.length);
  assert.ok(received!.attachments[0]!.equals(big));
});

test("bad attachment announcements and empty or overlong attachment frames are refused", () => {
  const raw = (value: unknown, ...extra: Buffer[]) => {
    const body = Buffer.from(JSON.stringify(value));
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    return Buffer.concat([header, body, ...extra]);
  };
  const frameOf = (body: Buffer) => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(body.length, 0);
    return Buffer.concat([header, body]);
  };
  assert.throws(() => new MessageReader().push(raw({ type: "request", attachments: [-1] })), ProtocolError);
  assert.throws(() => new MessageReader().push(raw({ type: "request", attachments: "3" })), ProtocolError);
  assert.throws(() => new MessageReader().push(raw({ type: "request", attachments: [MAX_ATTACHMENT_BYTES, 1] })), ProtocolError);
  assert.throws(() => new MessageReader().push(raw({ type: "request", attachments: [2] }, frameOf(Buffer.from("abc")))), /runs past/);
  assert.throws(() => new MessageReader().push(raw({ type: "request", attachments: [2] }, frameOf(Buffer.alloc(0)))), /attachment frame is empty/);
  assert.throws(() => encodeFrame({ type: "ready", release: RELEASE }, [Buffer.alloc(MAX_ATTACHMENT_BYTES + 1)]), ProtocolError);
  assert.throws(() => new FrameDecoder().push(encodeFrame({ type: "ready", release: RELEASE }, [Buffer.from("x")])), /unexpected attachments/);
});

test("media parameters are validated with invalid-input", () => {
  assert.deepEqual(validateViceParams("autostart", { type: "d64", index: 0, run: true }), { type: "d64", index: 0, run: true });
  assert.deepEqual(validateViceParams("diskAttach", { type: "g64" }), { type: "g64" });
  assert.deepEqual(validateViceParams("programLoad", {}), {});
  assert.deepEqual(validateViceParams("programLoad", { address: 0xc000 }), { address: 0xc000 });
  assert.throws(() => validateViceParams("autostart", { type: "exe", index: 0, run: true }), /\.prg/);
  assert.throws(() => validateViceParams("diskAttach", { type: "prg" }), /\.d64/);
  assert.throws(() => validateViceParams("programLoad", { address: 0x10000 }), WireFailure);
  assert.equal(attachmentCount("diskAttach"), 1);
  assert.deepEqual(validateViceParams("romSet", { kind: "dos1541" }), { kind: "dos1541" });
  assert.throws(() => validateViceParams("romSet", { kind: "kernal2" }), /kind must be one of/);
  assert.throws(() => validateViceParams("romSet", { kind: "kernal", path: "x" }), WireFailure);
  assert.equal(attachmentCount("romSet"), 1);
  assert.equal(attachmentCount("status"), 0);
});

test("checkpoint parameters and typed conditions are validated", () => {
  assert.deepEqual(validateViceParams("breakpoint", { action: "list" }), { action: "list" });
  assert.deepEqual(validateViceParams("breakpoint", { action: "disable", id: 4 }), { action: "disable", id: 4 });
  assert.deepEqual(
    validateViceParams("watchpoint", {
      action: "add",
      address: 0xc020,
      size: 2,
      access: "write",
      space: "c64",
      condition: { kind: "memory", address: 0xc020, operator: "eq", value: 3, space: "c64", view: "cpu", mask: 0x0f },
    }),
    {
      action: "add",
      address: 0xc020,
      size: 2,
      access: "write",
      space: "c64",
      condition: { kind: "memory", address: 0xc020, operator: "eq", value: 3, space: "c64", view: "cpu", mask: 0x0f },
    },
  );
  for (const params of [
    { action: "add", address: 0x2100, space: "c64", condition: { kind: "register", register: "pc", operator: "eq", value: 1 } },
    { action: "add", address: 0x2100, space: "c64", condition: { kind: "register", register: "a", operator: "==", value: 1 } },
    { action: "add", address: 0x2100, space: "c64", condition: { kind: "register", register: "a", operator: "eq", value: 256 } },
    { action: "add", address: 0x2100, space: "c64", condition: { kind: "raster", line: 400 } },
    { action: "add", address: 0x2100, space: "c64", condition: { kind: "memory", address: 1, operator: "eq", value: 0, space: "c64", view: "cpu", mask: 256 } },
    { action: "add", address: 0x2100, space: "c64", condition: { kind: "expression", text: "A == 1" } },
    { action: "remove", id: 0 },
    { action: "toggle", id: 1 },
  ]) {
    assert.throws(() => validateViceParams("breakpoint", params), WireFailure, JSON.stringify(params));
  }
  for (const params of [
    { action: "add", address: 0xfff0, size: 17, access: "write", space: "c64" },
    { action: "add", address: 0x1000, size: 257, access: "write", space: "c64" },
    { action: "add", address: 0x1000, size: 1, access: "exec", space: "c64" },
  ]) {
    assert.throws(() => validateViceParams("watchpoint", params), WireFailure, JSON.stringify(params));
  }
});

test("advance-frames needs a count and run-until targets are validated", () => {
  assert.throws(() => validateViceParams("execution", { action: "advance-frames", space: "c64" }), /needs count/);
  assert.deepEqual(validateViceParams("execution", { action: "advance-frames", count: 20, space: "c64" }), {
    action: "advance-frames",
    count: 20,
    space: "c64",
  });
  // An anchor keeps the frames of one timeline across stops.
  assert.deepEqual(validateViceParams("execution", { action: "advance-frames", count: 2, space: "c64", anchor: { line: 251, cycle: 3 } }).anchor, { line: 251, cycle: 3 });
  assert.throws(() => validateViceParams("execution", { action: "step", space: "c64", anchor: { line: 1, cycle: 1 } }), /anchor is not used with action step/);
  assert.throws(() => validateViceParams("execution", { action: "advance-frames", count: 1, space: "c64", anchor: { line: 512, cycle: 0 } }), /anchor needs line/);
  assert.throws(() => validateViceParams("execution", { action: "advance-frames", count: 1, space: "c64", anchor: { line: 1, cycle: 1, x: 1 } }), /unknown field/);
  assert.deepEqual(validateViceParams("runUntil", { target: { kind: "raster", line: 100, cycle: 20 }, timeoutFrames: 3000 }), {
    target: { kind: "raster", line: 100, cycle: 20 },
    timeoutFrames: 3000,
  });
  assert.deepEqual(
    validateViceParams("runUntil", {
      target: { kind: "memory", address: 0xc020, operator: "eq", value: 3, space: "c64", view: "cpu" },
      timeoutFrames: 1,
    }),
    { target: { kind: "memory", address: 0xc020, operator: "eq", value: 3, space: "c64", view: "cpu" }, timeoutFrames: 1 },
  );
  for (const params of [
    { target: { kind: "address", address: 0xc000, space: "c64" }, timeoutFrames: 0 },
    { target: { kind: "address", address: 0xc000, space: "c64" }, timeoutFrames: 30001 },
    { target: { kind: "pc", address: 0xc000 }, timeoutFrames: 10 },
    { target: { kind: "memory", address: 0xc020, operator: "eq", value: 300, space: "c64", view: "cpu" }, timeoutFrames: 10 },
  ]) {
    assert.throws(() => validateViceParams("runUntil", params), WireFailure, JSON.stringify(params));
  }
});

test("search, compare and disassemble parameters are validated", () => {
  const search = { start: 0x0800, end: 0xffff, pattern: [0xa9, null, 0x8d], space: "c64", view: "cpu", maxResults: 100 };
  assert.deepEqual(validateViceParams("memorySearch", search), search);
  for (const bad of [
    { ...search, pattern: [] },
    { ...search, pattern: [null, null] },
    { ...search, pattern: Array(257).fill(1) },
    { ...search, pattern: [256] },
    { ...search, end: 0x0700 },
    { ...search, maxResults: 1001 },
  ]) {
    assert.throws(() => validateViceParams("memorySearch", bad), WireFailure, JSON.stringify(bad).slice(0, 80));
  }
  assert.throws(
    () =>
      validateViceParams("memoryCompare", {
        left: { address: 0xfff0, space: "c64", view: "cpu" },
        right: { address: 0, space: "c64", view: "cpu" },
        size: 32,
      }),
    /left range/,
  );
  assert.throws(() => validateViceParams("disassemble", { address: 0, count: 257, space: "c64", view: "cpu" }), WireFailure);
});

test("observe needs at least one observation and bounds its memory", () => {
  assert.throws(() => validateViceParams("observe", {}), /at least one/);
  assert.throws(() => validateViceParams("observe", { vicii: false }), /at least one/);
  const range = { address: 0x1000, size: 300, space: "c64", view: "cpu" };
  assert.throws(() => validateViceParams("observe", { memory: Array(14).fill(range) }), /4096/);
  assert.throws(() => validateViceParams("observe", { memory: Array(17).fill({ ...range, size: 1 }) }), /16/);
  assert.throws(() => validateViceParams("observe", { sprites: [1, 1] }), WireFailure);
  assert.deepEqual(validateViceParams("observe", { timing: true, cia: "both" }), { timing: true, cia: "both" });
});

test("relative paths are validated", () => {
  for (const good of ["main.a", "lib/consts.a", "a b/c.d"]) assert.ok(isRelativePath(good), good);
  for (const bad of ["", "/etc/passwd", "../x", "a/../b", "./a", "a//b", "a/", "a\\b", "a/./b", ".."]) assert.ok(!isRelativePath(bad), bad);
});

test("c1541.inspect parameters and results are validated", () => {
  const image = [Buffer.alloc(174848)];
  assert.deepEqual(validateToolParams("c1541.inspect", { action: "directory", imageType: "d64" }, image), { action: "directory", imageType: "d64" });
  assert.deepEqual(validateToolParams("c1541.inspect", { action: "read", imageType: "d81", name: "game{$c1}" }, image).name, "game{$c1}");
  for (const params of [
    { action: "format", imageType: "d64" },
    { action: "directory", imageType: "t64" },
    { action: "directory", imageType: "d64", name: "X" },
    { action: "read", imageType: "d64" },
    { action: "read", imageType: "d64", name: "café" },
    { action: "read", imageType: "d64", name: "SEVENTEEN LETTERS" },
    { action: "bam", imageType: "d64", command: "-format" },
  ]) {
    assert.throws(() => validateToolParams("c1541.inspect", params, image), WireFailure, JSON.stringify(params));
  }
  assert.throws(() => validateToolParams("c1541.inspect", { action: "bam", imageType: "d64" }, []), WireFailure, "the image is necessary");
  const read = { action: "read", found: true, name: "GAME", bytes: 3 };
  assert.deepEqual(validateToolResult("c1541.inspect", read, [Buffer.alloc(3)]), read);
  assert.throws(() => validateToolResult("c1541.inspect", read, [Buffer.alloc(4)]), ProtocolError, "the byte count must match");
  assert.throws(() => validateToolResult("c1541.inspect", { action: "read", found: false }, [Buffer.alloc(1)]), ProtocolError);
  const directory = { action: "directory", diskName: "D", diskId: "01", dosType: "2A", freeBlocks: 664, entries: [{ name: "A", type: "prg", blocks: 1, closed: true, locked: false }] };
  assert.deepEqual(validateToolResult("c1541.inspect", directory, []), directory);
  assert.throws(() => validateToolResult("c1541.inspect", { ...directory, entries: [{ name: "A", type: "exe", blocks: 1, closed: true, locked: false }] }, []), ProtocolError);
  const entry = { action: "entry", found: true, entry: { name: "A", type: "prg", blocks: 1, closed: true, locked: false, startTrack: 17, startSector: 0 } };
  assert.deepEqual(validateToolResult("c1541.inspect", entry, []), entry);
  assert.deepEqual(validateToolResult("c1541.inspect", { action: "chain", found: true, sectors: [{ track: 17, sector: 0 }] }, []).action, "chain");
  const bam = { action: "bam", tracks: [{ track: 1, freeSectors: [1], usedSectors: [0] }], unreferenced: [{ track: 1, sector: 0 }] };
  assert.deepEqual(validateToolResult("c1541.inspect", bam, []), bam);
  assert.throws(() => validateToolResult("c1541.inspect", { action: "bam", tracks: bam.tracks }, []), ProtocolError, "unreferenced is necessary");
});

test("c1541.inspect sectors takes sectors, unreferenced or both, and its blocks come as the one attachment", () => {
  const image = [Buffer.alloc(174848)];
  const sectors = [{ track: 18, sector: 0 }, { track: 1, sector: 0 }];
  assert.deepEqual(validateToolParams("c1541.inspect", { action: "sectors", imageType: "d64", sectors }, image), { action: "sectors", imageType: "d64", sectors });
  assert.deepEqual(validateToolParams("c1541.inspect", { action: "sectors", imageType: "d64", unreferenced: true }, image), { action: "sectors", imageType: "d64", unreferenced: true });
  assert.deepEqual(validateToolParams("c1541.inspect", { action: "sectors", imageType: "d64", sectors, unreferenced: true }, image), { action: "sectors", imageType: "d64", sectors, unreferenced: true });
  for (const params of [
    { action: "sectors", imageType: "d64" },
    { action: "sectors", imageType: "d64", sectors: [] },
    { action: "sectors", imageType: "d64", unreferenced: false },
    { action: "sectors", imageType: "d64", unreferenced: "yes" },
    { action: "sectors", imageType: "d64", sectors: [{ track: 256, sector: 0 }] },
    { action: "sectors", imageType: "d64", sectors: [{ track: 18 }] },
    { action: "sectors", imageType: "d64", sectors: "18/0" },
    { action: "sectors", imageType: "d64", sectors: Array.from({ length: MAX_DISK_SECTORS + 1 }, () => ({ track: 18, sector: 0 })) },
    { action: "bam", imageType: "d64", sectors },
    { action: "read", imageType: "d64", name: "GAME", unreferenced: true },
  ]) {
    assert.throws(() => validateToolParams("c1541.inspect", params, image), WireFailure, JSON.stringify(params).slice(0, 120));
  }
  const result = { action: "sectors", sectors, bytes: 512 };
  assert.deepEqual(validateToolResult("c1541.inspect", result, [Buffer.alloc(512)]), result);
  assert.deepEqual(validateToolResult("c1541.inspect", { action: "sectors", sectors: [], bytes: 0 }, [Buffer.alloc(0)]).action, "sectors");
  assert.throws(() => validateToolResult("c1541.inspect", result, [Buffer.alloc(511)]), ProtocolError, "the byte count must match");
  assert.throws(() => validateToolResult("c1541.inspect", { ...result, bytes: 256 }, [Buffer.alloc(256)]), ProtocolError, "256 bytes for each sector");
  assert.throws(() => validateToolResult("c1541.inspect", result, []), ProtocolError, "the blocks are necessary");
});

test("c1541.inspect and petcat.decode refuse an empty attachment in the same words", () => {
  const empty = [Buffer.alloc(0)];
  const refused = (what: string) => (error: unknown) =>
    error instanceof WireFailure && error.code === "invalid-input" && error.message === `${what} must be the one attachment, and it must not be empty`;
  assert.throws(() => validateToolParams("c1541.inspect", { action: "directory", imageType: "d64" }, empty), refused("the disk image"));
  assert.throws(() => validateToolParams("petcat.decode", {}, empty), refused("the program"));
});

test("petcat.decode takes only the program and validates its result", () => {
  assert.deepEqual(validateToolParams("petcat.decode", {}, [Buffer.alloc(4)]), {});
  assert.throws(() => validateToolParams("petcat.decode", { dialect: "70" }, [Buffer.alloc(4)]), WireFailure);
  assert.throws(() => validateToolParams("petcat.decode", {}, []), WireFailure);
  const decoded = {
    decoded: true,
    loadAddress: 0x0801,
    basicEnd: 0x080d,
    listing: "10 sys2061",
    lines: [{ number: 10, text: "sys2061" }],
    handoffs: [
      { kind: "sys", line: 10, address: 0x080d },
      { kind: "usr", line: 20, computed: true },
    ],
  };
  assert.deepEqual(validateToolResult("petcat.decode", decoded, []), decoded);
  assert.deepEqual(validateToolResult("petcat.decode", { decoded: false, reason: "no end" }, []), { decoded: false, reason: "no end" });
  assert.throws(() => validateToolResult("petcat.decode", { ...decoded, handoffs: [{ kind: "usr", line: 10, address: 1 }] }, []), ProtocolError);
  assert.throws(() => validateToolResult("petcat.decode", { ...decoded, handoffs: [{ kind: "sys", line: 10, address: 1, computed: true }] }, []), ProtocolError);
});

test("a refusal that only the user can fix ends with the stop instruction once", () => {
  assert.equal(shownMessage({ code: "installation-incomplete", message: "dxa is not installed." }), `dxa is not installed. ${STOP_AND_ASK}`);
  assert.equal(withStopAndAsk(withStopAndAsk("The host runtime is not running.")), `The host runtime is not running. ${STOP_AND_ASK}`);
  assert.equal(shownMessage({ code: "machine-unavailable", message: "The VICE window closed." }), "The VICE window closed.", "other refusals keep their own advice");
});
