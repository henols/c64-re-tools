// The action steps of the scripts. A step is { "<kind>": <input> }, and the
// input has the fields, ranges and defaults of the MCP tool that does the same:
//
//   write     c64_memory_write   { address, data, space?, view? }
//   registers c64_registers      the values of action write: { pc?, a?, x?, y?, sp?, flags? }
//   joystick  c64_joystick       { port, direction, fire? }
//   type      c64_keyboard       { mode: "text", text } or { mode: "petscii", bytes }: the KERNAL keyboard queue
//   frames    c64_execution      the count of advance-frames
//   runUntil  c64_run_until      { target, timeoutFrames? }
//   press     c64_press          { keys, frames? }: keys of the keyboard matrix and RESTORE
//
// An address in a step is $ and 1 to 4 hex digits, or a name that the script resolves.
// The scripts install without packages, so this checker has no zod: the MCP
// tools keep their zod schemas, and a test checks that both take the same inputs.

import { isAddressText, textToPetscii } from "@henols/c64-core/c64.ts";
import { keyTaps, MAX_PRESS_FRAMES, PRESS_FRAMES, type KeyTap } from "@henols/c64-core/c64-keys.ts";
import { isRefusal, Refusal } from "@henols/c64-core/errors.ts";
import { isInteger, isObject, isOneOf } from "@henols/c64-core/protocol/messages.ts";
import {
  COMPARISONS,
  CONDITION_REGISTERS,
  JOYSTICK_DIRECTIONS,
  MAX_EXECUTION_COUNT,
  MAX_KEYBOARD_BYTES,
  MAX_MEMORY_WRITE,
  MAX_TIMEOUT_FRAMES,
  MEMORY_VIEWS,
  SPACES,
  type Condition,
  type RunTarget,
  type RunUntilResult,
} from "@henols/c64-core/protocol/vice.ts";
import { readProjectJson } from "./transfer.ts";
import type { ViceSessionClient } from "./vice-session.ts";

/** A "$xxxx" address or a name, which the caller resolves. */
export type Location = string;

type Space = (typeof SPACES)[number];
type View = (typeof MEMORY_VIEWS)[number];
type Comparison = (typeof COMPARISONS)[number];
type Flags = Partial<Record<"n" | "v" | "b" | "d" | "i" | "z" | "c", boolean>>;

export type StepCondition =
  | { kind: "register"; register: (typeof CONDITION_REGISTERS)[number]; operator: Comparison; value: number }
  | { kind: "memory"; address: Location; operator: Comparison; value: number; space: Space; view: View }
  | { kind: "raster"; line: number; cycle?: number };

export type StepTarget =
  | { kind: "address"; address: Location; space: Space; condition?: StepCondition }
  | { kind: "memory"; address: Location; operator: Comparison; value: number; space: Space; view: View }
  | { kind: "raster"; line: number; cycle?: number };

export type KeyboardInput = { mode: "text"; text: string } | { mode: "petscii"; bytes: number[] };

export type ActionStep =
  | { write: { address: Location; data: string; space: Space; view: View } }
  | { registers: { pc?: Location; a?: number; x?: number; y?: number; sp?: number; flags?: Flags } }
  | { joystick: { port: 1 | 2; direction: (typeof JOYSTICK_DIRECTIONS)[number]; fire: boolean } }
  | { type: KeyboardInput }
  | { press: { keys: string; frames: number } }
  | { frames: number }
  | { runUntil: { target: StepTarget; timeoutFrames: number } };

export const ACTION_STEP_KINDS = ["write", "registers", "joystick", "type", "press", "frames", "runUntil"] as const;
export type ActionStepKind = (typeof ACTION_STEP_KINDS)[number];

/** The fields of each object of the steps: the same as the inputs of the MCP tools. */
export const STEP_FIELDS = {
  write: ["address", "data", "space", "view"],
  registers: ["pc", "a", "x", "y", "sp", "flags"],
  joystick: ["port", "direction", "fire"],
  type: ["mode", "text", "bytes"],
  press: ["keys", "frames"],
  runUntil: ["target", "timeoutFrames"],
  addressTarget: ["kind", "address", "space", "condition"],
  memoryTarget: ["kind", "address", "operator", "value", "space", "view"],
  rasterTarget: ["kind", "line", "cycle"],
  registerCondition: ["kind", "register", "operator", "value"],
  memoryCondition: ["kind", "address", "operator", "value", "space", "view"],
  rasterCondition: ["kind", "line", "cycle"],
  flags: ["n", "v", "b", "d", "i", "z", "c"],
} as const;

/** Hex bytes: two digits per byte, either case, at least one byte. The MCP tools take the same. */
export const HEX_BYTES = /^(?:[0-9a-fA-F]{2})+$/;
export const HEX_BYTES_RULE = "must be hex bytes, two digits per byte, no separators, for example a9008d20d0";

/** The highest raster line of a PAL frame; an NTSC frame has fewer, which the emulator checks. */
export const MAX_RASTER_LINE = 311;
/** The wait of a runUntil step without timeoutFrames, as c64_run_until has it. */
export const DEFAULT_TIMEOUT_FRAMES = 3000;

/** True for an address of a step or a file: $ and 1 to 4 hex digits, or a name. */
function isLocation(value: unknown): value is Location {
  return typeof value === "string" && isAddressText(value);
}

/** Checks an address in a file: $ and 1 to 4 hex digits, or a name. */
export function checkLocation(value: unknown, what: string, fail: (message: string) => never): void {
  if (!isLocation(value)) fail(`${what} must be $ and 1 to 4 hex digits, for example $c000 or $fb, or a name`);
}

/** The PETSCII bytes of a keyboard input, or why the text has no keys. */
export function keyboardBytes(input: { mode: "text" | "petscii"; text?: string | undefined; bytes?: number[] | undefined }): Uint8Array | string {
  if (input.mode === "petscii") return Uint8Array.from(input.bytes ?? []);
  try {
    return textToPetscii(input.text ?? "");
  } catch (error) {
    if (isRefusal(error)) return `${error.message}. Use mode petscii for other keys`;
    throw error;
  }
}

/** The checks of one input: `fail` names the field of the problem. */
class Fields {
  readonly #value: Record<string, unknown>;
  readonly #where: string;
  readonly #fail: (message: string) => never;

  constructor(value: unknown, where: string, fields: readonly string[], fail: (message: string) => never) {
    this.#where = where;
    this.#fail = fail;
    if (!isObject(value)) fail(`${where} must be an object with ${fields.join(", ")}`);
    this.#value = value as Record<string, unknown>;
    for (const key of Object.keys(this.#value)) if (!fields.includes(key)) fail(`${where} has the field ${key}, which it does not take. Its fields are ${fields.join(", ")}`);
  }

  fail(field: string, message: string): never {
    return this.#fail(`${this.#where}.${field} ${message}`);
  }

  has(field: string): boolean {
    return this.#value[field] !== undefined;
  }

  get(field: string): unknown {
    return this.#value[field];
  }

  location(field: string): Location {
    const value = this.#value[field];
    if (!isLocation(value)) return this.fail(field, "must be $ and 1 to 4 hex digits, for example $c000 or $fb, or a name");
    return value;
  }

  integer(field: string, min: number, max: number, fallback?: number): number {
    const value = this.#value[field] ?? fallback;
    if (!isInteger(value, min, max)) return this.fail(field, `must be a whole number from ${min} to ${max}`);
    return value;
  }

  oneOf<T extends string>(field: string, values: readonly T[], fallback?: T): T {
    const value = this.#value[field] ?? fallback;
    if (!isOneOf(values, value)) return this.fail(field, `must be one of ${values.join(", ")}`);
    return value;
  }

  boolean(field: string, fallback?: boolean): boolean {
    const value = this.#value[field] ?? fallback;
    if (typeof value !== "boolean") return this.fail(field, "must be true or false");
    return value;
  }
}

function checkCondition(value: unknown, where: string, fail: (message: string) => never): StepCondition {
  const kind = isObject(value) ? value.kind : undefined;
  if (kind === "register") {
    const fields = new Fields(value, where, STEP_FIELDS.registerCondition, fail);
    return { kind, register: fields.oneOf("register", CONDITION_REGISTERS), operator: fields.oneOf("operator", COMPARISONS), value: fields.integer("value", 0, 0xff) };
  }
  if (kind === "memory") {
    const fields = new Fields(value, where, STEP_FIELDS.memoryCondition, fail);
    return { kind, address: fields.location("address"), operator: fields.oneOf("operator", COMPARISONS), value: fields.integer("value", 0, 0xff), space: fields.oneOf("space", SPACES, "c64"), view: fields.oneOf("view", MEMORY_VIEWS, "cpu") };
  }
  if (kind === "raster") return raster(new Fields(value, where, STEP_FIELDS.rasterCondition, fail));
  return fail(`${where}.kind must be one of register, memory, raster`);
}

function raster(fields: Fields): { kind: "raster"; line: number; cycle?: number } {
  const line = fields.integer("line", 0, MAX_RASTER_LINE);
  return fields.has("cycle") ? { kind: "raster", line, cycle: fields.integer("cycle", 0, 64) } : { kind: "raster", line };
}

function checkTarget(value: unknown, where: string, fail: (message: string) => never): StepTarget {
  const kind = isObject(value) ? value.kind : undefined;
  if (kind === "address") {
    const fields = new Fields(value, where, STEP_FIELDS.addressTarget, fail);
    const target: StepTarget = { kind, address: fields.location("address"), space: fields.oneOf("space", SPACES, "c64") };
    if (fields.has("condition")) target.condition = checkCondition(fields.get("condition"), `${where}.condition`, fail);
    return target;
  }
  if (kind === "memory") {
    const fields = new Fields(value, where, STEP_FIELDS.memoryTarget, fail);
    return { kind, address: fields.location("address"), operator: fields.oneOf("operator", COMPARISONS), value: fields.integer("value", 0, 0xff), space: fields.oneOf("space", SPACES, "c64"), view: fields.oneOf("view", MEMORY_VIEWS, "cpu") };
  }
  if (kind === "raster") return raster(new Fields(value, where, STEP_FIELDS.rasterTarget, fail));
  return fail(`${where}.kind must be one of address, memory, raster`);
}

/** Checks the input of one step kind and returns it with the defaults of its MCP tool. */
function checkInput(kind: ActionStepKind, value: unknown, at: string, fail: (message: string) => never): ActionStep {
  const where = `${at}: ${kind}`;
  switch (kind) {
    case "write": {
      const fields = new Fields(value, where, STEP_FIELDS.write, fail);
      const data = fields.get("data");
      if (typeof data !== "string" || !HEX_BYTES.test(data)) fields.fail("data", HEX_BYTES_RULE);
      if ((data as string).length / 2 > MAX_MEMORY_WRITE) fields.fail("data", `has at most ${MAX_MEMORY_WRITE} bytes`);
      return { write: { address: fields.location("address"), data: (data as string).toLowerCase(), space: fields.oneOf("space", SPACES, "c64"), view: fields.oneOf("view", MEMORY_VIEWS, "cpu") } };
    }
    case "registers": {
      const fields = new Fields(value, where, STEP_FIELDS.registers, fail);
      const registers: Extract<ActionStep, { registers: unknown }>["registers"] = {};
      if (fields.has("pc")) registers.pc = fields.location("pc");
      for (const name of ["a", "x", "y", "sp"] as const) if (fields.has(name)) registers[name] = fields.integer(name, 0, 0xff);
      if (fields.has("flags")) {
        const flags = new Fields(fields.get("flags"), `${where}.flags`, STEP_FIELDS.flags, fail);
        registers.flags = Object.fromEntries(STEP_FIELDS.flags.filter((name) => flags.has(name)).map((name) => [name, flags.boolean(name)]));
      }
      if (Object.entries(registers).every(([name, item]) => name === "flags" && Object.keys(item as object).length === 0)) fail(`${where} must name at least one register`);
      return { registers };
    }
    case "joystick": {
      const fields = new Fields(value, where, STEP_FIELDS.joystick, fail);
      return { joystick: { port: fields.integer("port", 1, 2) as 1 | 2, direction: fields.oneOf("direction", JOYSTICK_DIRECTIONS), fire: fields.boolean("fire", false) } };
    }
    case "type": {
      const fields = new Fields(value, where, STEP_FIELDS.type, fail);
      const mode = fields.oneOf("mode", ["text", "petscii"] as const);
      let input: KeyboardInput;
      if (mode === "text") {
        if (typeof fields.get("text") !== "string" || fields.get("text") === "" || fields.has("bytes")) fail(`${where}: mode text takes text and no bytes`);
        input = { mode, text: fields.get("text") as string };
      } else {
        const bytes = fields.get("bytes");
        if (!Array.isArray(bytes) || bytes.length === 0 || !bytes.every((byte) => isInteger(byte, 1, 255)) || fields.has("text")) fail(`${where}: mode petscii takes bytes, a list of PETSCII codes from 1 to 255, and no text`);
        input = { mode, bytes: bytes as number[] };
      }
      const keys = keyboardBytes(input);
      if (typeof keys === "string") fail(`${where}.text: ${keys}`);
      else if (keys.length > MAX_KEYBOARD_BYTES) fail(`${where}: the keyboard queue takes at most ${MAX_KEYBOARD_BYTES} keys at once. This input has ${keys.length} keys`);
      return { type: input };
    }
    case "press": {
      const fields = new Fields(value, where, STEP_FIELDS.press, fail);
      const keys = fields.get("keys");
      if (typeof keys !== "string") fields.fail("keys", "must be the keys as text, for example {F1} or {LSHIFT+CBM}");
      const taps = keyTaps(keys as string);
      if (typeof taps === "string") fail(`${where}.keys: ${taps}`);
      return { press: { keys: keys as string, frames: fields.integer("frames", 1, MAX_PRESS_FRAMES, PRESS_FRAMES) } };
    }
    case "frames":
      if (!isInteger(value, 1, MAX_TIMEOUT_FRAMES)) fail(`${where} must be a frame count from 1 to ${MAX_TIMEOUT_FRAMES}`);
      return { frames: value as number };
    case "runUntil": {
      const fields = new Fields(value, where, STEP_FIELDS.runUntil, fail);
      return { runUntil: { target: checkTarget(fields.get("target"), `${where}.target`, fail), timeoutFrames: fields.integer("timeoutFrames", 1, MAX_TIMEOUT_FRAMES, DEFAULT_TIMEOUT_FRAMES) } };
    }
  }
}

/** "a write step", "an observe step": the step kind with its article, for a refusal. */
export const aStep = (kind: string): string => `${/^[aeiou]/.test(kind) ? "an" : "a"} ${kind} step`;

/**
 * Checks one action step of the given kind and returns it with the defaults
 * filled in. The step has no other key.
 */
export function checkActionStep(kind: ActionStepKind, step: Record<string, unknown>, at: string, fail: (message: string) => never): ActionStep {
  for (const key of Object.keys(step)) if (key !== kind) fail(`${at} has the key ${key}, which ${aStep(kind)} does not have`);
  return checkInput(kind, step[kind], at, fail);
}

/**
 * The kind of a step: its one key from `kinds`. A refusal lists `shown`: the
 * kinds that the caller runs.
 */
export function stepKind<K extends string>(step: unknown, kinds: readonly K[], at: string, fail: (message: string) => never, shown: readonly string[] = kinds): K {
  if (!isObject(step)) return fail(`${at} must be an object`);
  const found = Object.keys(step).filter((key) => (kinds as readonly string[]).includes(key));
  if (found.length > 1) return fail(`${at} has ${found.length} step kinds: ${found.join(", ")}. Give each one its own step`);
  if (found.length !== 1) return fail(`${at} must have exactly one of ${shown.join(", ")}`);
  return found[0] as K;
}

/** Checks a list of action steps and returns them with the defaults filled in. */
export function checkActionSteps(value: unknown, fail: (message: string) => never): ActionStep[] {
  if (!Array.isArray(value) || value.length === 0) return fail("the steps are a JSON list with at least one step");
  return value.map((step: unknown, index) => {
    const at = `step ${index + 1}`;
    return checkActionStep(stepKind(step, ACTION_STEP_KINDS, at, fail), step as Record<string, unknown>, at, fail);
  });
}

/** The names and addresses of an action step: each location that the step resolves when it runs. */
export function stepLocations(step: ActionStep): Location[] {
  if ("write" in step) return [step.write.address];
  if ("registers" in step) return step.registers.pc === undefined ? [] : [step.registers.pc];
  if (!("runUntil" in step)) return [];
  const { target } = step.runUntil;
  if (target.kind === "raster") return [];
  if (target.kind === "memory") return [target.address];
  return [target.address, ...(target.condition?.kind === "memory" ? [target.condition.address] : [])];
}

/**
 * Resolves every name of the steps with `at` before the steps run, so that an
 * unknown name stops the call before the emulator starts. A refusal of `at` becomes
 * invalid-input that names `where` (for example the option and the file) and the step.
 * `first` is the number of the first of the steps in the file.
 */
export function checkStepNames(steps: readonly ActionStep[], at: (location: Location) => number, where: string, first = 1): void {
  steps.forEach((step, index) => {
    for (const location of stepLocations(step)) {
      try {
        at(location);
      } catch (error) {
        if (isRefusal(error)) throw new Refusal("invalid-input", `${where}: step ${index + first}: ${error.message}`);
        throw error;
      }
    }
  });
}

/**
 * Reads a steps file of the project: a JSON list of action steps. `option`
 * names the option of the file in a refusal. With `at`, every name of the
 * steps must resolve (checkStepNames).
 */
export function readActionSteps(path: string, option: string, at?: (location: Location) => number): ActionStep[] {
  const fail = (message: string): never => {
    throw new Refusal("invalid-input", `${option} ${path}: ${message}`);
  };
  const steps = checkActionSteps(readProjectJson(path, (message) => `${option} ${path}: it is not JSON: ${message}`), fail);
  if (at !== undefined) checkStepNames(steps, at, `${option} ${path}`);
  return steps;
}

/** Stops the CPU when it runs: a write, a register change or an exact frame count needs it stopped. */
async function stop(client: ViceSessionClient): Promise<void> {
  if ((await client.status()).state === "running") await client.execution({ action: "pause", space: "c64" });
}

/** A run target of a step with its addresses resolved. */
export function resolveTarget(target: StepTarget, at: (location: Location) => number): RunTarget {
  if (target.kind === "raster") return target.cycle === undefined ? { kind: "raster", line: target.line } : { kind: "raster", line: target.line, cycle: target.cycle };
  if (target.kind === "memory") return { ...target, address: at(target.address) };
  const { condition } = target;
  return {
    kind: "address",
    address: at(target.address),
    space: target.space,
    ...(condition === undefined ? {} : { condition: (condition.kind === "memory" ? { ...condition, address: at(condition.address) } : condition) as Condition }),
  };
}

/**
 * Runs one action step in VICE. `at` turns a location into an address. A
 * runUntil step that does not reach its target returns the stop, for the
 * caller to judge.
 */
export async function runActionStep(client: ViceSessionClient, step: ActionStep, at: (location: Location) => number): Promise<RunUntilResult | undefined> {
  if ("write" in step) {
    await stop(client);
    await client.memoryWrite({ ...step.write, address: at(step.write.address) });
  } else if ("registers" in step) {
    await stop(client);
    const { pc, flags, ...bytes } = step.registers;
    await client.registersSet("c64", { ...bytes, ...(pc === undefined ? {} : { pc: at(pc) }), ...(flags === undefined || Object.keys(flags).length === 0 ? {} : { flags }) });
  } else if ("joystick" in step) {
    await client.joystick(step.joystick);
  } else if ("type" in step) {
    await client.keyboard(keyboardBytes(step.type) as Uint8Array);
  } else if ("press" in step) {
    await client.press(keyTaps(step.press.keys) as KeyTap[], step.press.frames);
  } else if ("frames" in step) {
    await stop(client);
    // One advance-frames runs at most MAX_EXECUTION_COUNT frames. Each part ends at the raster position
    // where it started, so the parts give the same frames as one run; a breakpoint ends them all.
    for (let left = step.frames; left > 0; left -= MAX_EXECUTION_COUNT) {
      const part = await client.execution({ action: "advance-frames", count: Math.min(left, MAX_EXECUTION_COUNT), space: "c64" });
      if (part.stopReason !== "frames") break;
    }
  } else {
    const reached = await client.runUntil({ target: resolveTarget(step.runUntil.target, at), timeoutFrames: step.runUntil.timeoutFrames });
    if (!reached.reached) return reached;
  }
  return undefined;
}
