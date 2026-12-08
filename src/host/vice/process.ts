// VICE launch, readiness and termination. The launch contract of x64sc:
// - `-default` must come before `-binarymonitor`, or the monitor never binds;
// - `-config` must come first: VICE's trunk (after 3.10) drops every argument
//   before it, so the monitors would never start;
// - the monitor may accept a connection during startup and then drop it, so
//   readiness is a connect plus a successful ping, retried until a deadline;
// - any monitor command stops the machine, so readiness ends with `exit`;
// - `-default` selects drive type 1542, whose ROM stock installs often lack,
//   so drive 8 is a plain 1541;
// - the remote text monitor runs beside the binary one for the few
//   operations only it offers; both act on the same machine;
// - autostart of a PRG needs `-autostartprgmode 1` (inject into RAM);
// - the joyport command reaches the C64 only through the "Joyport I/O
//   simulation" device (37). In VICE 3.10 and older it holds bits 5-7 of
//   both CIA 1 ports low (VICE bug #2202, a known flaw);
// - with the default JAM action a jammed CPU hangs silently; -jamaction 2
//   enters the monitor instead;
// - the monitor's profiler prints numbers in the host locale, so VICE runs
//   with LC_NUMERIC=C;
// - piped output is block-buffered and lost when VICE exits early (for
//   example without its ROM files), so VICE also writes a log file;
// - `-console` runs VICE with no window and needs no display; the
//   monitors, the CPU and the frame buffer work as with a window. It is a
//   start option only, so headless and windowed are two VICE processes.
//   A headless VICE plays no sound: `-sounddev dummy` keeps the SID emulated.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { describeError } from "../../errors.ts";
import { WireFailure, type VideoStandard } from "../../protocol/messages.ts";
import { elapsedMs, trace } from "../../trace.ts";
import { findTool, isOlderThanMinimum, MIN_VICE, VICE, type ViceVersion } from "../../native/discover.ts";
import type { ExitStatus, ProcessSupervisor, SupervisedProcess } from "../../native/processes.ts";
import { BinaryMonitor, Command, decodeMemory, memoryGetBody } from "./binary-monitor.ts";
import { TextMonitor } from "./text-monitor.ts";

export const DEFAULT_READY_TIMEOUT_MS = 30_000;
const PING_TIMEOUT_MS = 5_000;
const RETRY_MS = 50;
const OUTPUT_TAIL_LINES = 40;
const STOP_REPORT_MS = 10_000;

/** Finds x64sc: C64RT_VICE, else PATH. Refuses by name with the remedy; never installs anything. */
export function findVice(env: NodeJS.ProcessEnv = process.env): string {
  return findTool(VICE, env);
}

/** Asks the OS for a free loopback port. Another process can still take it before VICE binds. */
export async function freePort(): Promise<number> {
  return (await freePorts(1))[0]!;
}

/** Asks the OS for `count` different free loopback ports: each probe stays bound until all are known. */
export async function freePorts(count: number): Promise<number[]> {
  const servers: Server[] = [];
  try {
    const ports: number[] = [];
    for (let index = 0; index < count; index++) {
      const server = createServer();
      servers.push(server);
      ports.push(
        await new Promise<number>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") reject(new Error("no TCP address"));
            else resolve(address.port);
          });
        }),
      );
    }
    return ports;
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  }
}

/** The ROM files that the operator can give in C64RT_ROM_DIR (file name, in lower case, and the VICE option that takes it). */
export const ROM_FILES: readonly (readonly [string, string])[] = [
  ["kernal", "-kernal"],
  ["basic", "-basic"],
  ["chargen", "-chargen"],
  ["dos1540", "-dos1540"],
  ["dos1541", "-dos1541"],
  ["dos1541ii", "-dos1541II"],
  ["dos1570", "-dos1570"],
  ["dos1571", "-dos1571"],
  ["dos1581", "-dos1581"],
  ["dos2000", "-dos2000"],
  ["dos4000", "-dos4000"],
  ["doscmdhd", "-dosCMDHD"],
];

/**
 * VICE options for the ROM files in a directory. A file is found by its name
 * without regard to case. A name that is not in ROM_FILES is ignored, and a
 * file that is missing leaves the ROM that comes with VICE.
 */
export function romArguments(directory: string | undefined): string[] {
  if (directory === undefined || directory === "") return [];
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    throw new WireFailure("installation-incomplete", `The ROM directory ${directory} cannot be read: ${describeError(error)}`);
  }
  const args: string[] = [];
  for (const [file, option] of ROM_FILES) {
    const found = names.find((name) => name.toLowerCase() === file);
    if (found !== undefined) args.push(option, resolve(directory, found));
  }
  return args;
}

/** A VICE with no window (the default) or one with a window the user can use. */
export type ViceMode = "headless" | "window";

export function viceArguments(options: {
  binary: string;
  port: number;
  textPort: number;
  configFile: string;
  logFile: string;
  videoStandard: VideoStandard;
  mode: ViceMode;
  /** Extra VICE options after the fixed ones, for example from romArguments. */
  extra?: readonly string[];
}): string[] {
  const headless = options.mode === "headless" ? ["-console", "-sounddev", "dummy"] : [];
  return [
    options.binary,
    // VICE's trunk (after 3.10) drops every argument before -config, so it comes first.
    "-config",
    options.configFile,
    "-default",
    "-logfile",
    options.logFile,
    "-binarymonitor",
    "-binarymonitoraddress",
    `ip4://127.0.0.1:${options.port}`,
    "-remotemonitor",
    "-remotemonitoraddress",
    `ip4://127.0.0.1:${options.textPort}`,
    "-model",
    options.videoStandard === "ntsc" ? "ntsc" : "c64",
    "-drive8type",
    "1541",
    // Autostart injects a PRG into RAM; the default mode copies it to a disk image first.
    "-autostartprgmode",
    "1",
    // VICE's default waits a random time before an autostart types its LOAD, so two runs of one file differ.
    "+autostart-delay-random",
    // The same RAM after every power-up: a hard reset is a power cycle, and VICE's default can flip
    // random bits, so two runs from one start state could differ.
    "-raminitstartvalue",
    "0",
    "-raminitvalueinvert",
    "64",
    "-raminitpatterninvert",
    "0",
    "-raminitstartrandom",
    "0",
    "-raminitrepeatrandom",
    "0",
    "-raminitrandomchance",
    "0",
    // A CPU JAM enters the monitor, so it stops the machine visibly instead of hanging it.
    "-jamaction",
    "2",
    // The binary monitor's joyport command drives only the "Joyport I/O simulation" device.
    "-controlport1device",
    "37",
    "-controlport2device",
    "37",
    ...(options.extra ?? []),
    ...headless,
  ];
}

export interface LaunchOptions {
  videoStandard: VideoStandard;
  /** Defaults to headless. */
  mode?: ViceMode;
  supervisor: ProcessSupervisor;
  /** Environment to find VICE in and to run it with. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  readyTimeoutMs?: number;
  log?: (line: string) => void;
  /** VICE options for the ROMs of one session. They come after the ones of C64RT_ROM_DIR and win. */
  roms?: readonly string[];
}

/** A running, ready VICE with its binary monitor connected. */
export interface ViceProcess {
  /** Host-internal; never leaves the Host Runtime. */
  readonly pid: number;
  readonly monitor: BinaryMonitor;
  readonly text: TextMonitor;
  /** Settles when VICE exits, for any reason. */
  readonly exited: Promise<ExitStatus>;
  /** The last lines VICE printed, for host logs only. */
  outputTail(): string;
  /** Closes the monitor, stops the process group and removes the scratch directory. Idempotent. */
  stop(): Promise<void>;
}

/** The last lines of VICE's log file, or of its output while there is no log file. */
function tailCollector(child: SupervisedProcess, logFile: string): () => string {
  const lines: string[] = [];
  let partial = "";
  const take = (chunk: Buffer) => {
    const parts = (partial + chunk.toString("utf8")).split("\n");
    partial = parts.pop() ?? "";
    lines.push(...parts);
    if (lines.length > OUTPUT_TAIL_LINES) lines.splice(0, lines.length - OUTPUT_TAIL_LINES);
  };
  child.child.stdout?.on("data", take);
  child.child.stderr?.on("data", take);
  return () => {
    try {
      return readFileSync(logFile, "utf8").split("\n").filter((line) => line !== "").slice(-OUTPUT_TAIL_LINES).join("\n");
    } catch {
      return [...lines, partial].filter((line) => line !== "").join("\n");
    }
  };
}

/**
 * Launches one VICE in its own scratch directory outside the project, waits
 * until its binary monitor answers, then lets the machine run.
 * Throws WireFailure: installation-incomplete when VICE is missing,
 * machine-unavailable when it does not start.
 */
export async function launchVice(options: LaunchOptions): Promise<ViceProcess> {
  // A failed launch is tried again with a fresh VICE: VICE exits, another
  // process takes a monitor port between the free-port check and VICE binding
  // it, or (on macOS, with a window) VICE starts but never binds its monitor,
  // while the next VICE starts at once. A missing installation is final.
  let lastError: unknown;
  for (let attempt = 1; attempt <= LAUNCH_ATTEMPTS; attempt++) {
    try {
      return await launchOnce(options);
    } catch (error) {
      lastError = error;
      if (error instanceof WireFailure && error.code === "installation-incomplete") throw error;
      options.log?.(`VICE launch attempt ${attempt} failed: ${describeError(error)}`);
    }
  }
  if (lastError instanceof WireFailure) throw lastError;
  throw new WireFailure("machine-unavailable", "The emulator could not be started on the host.");
}

const LAUNCH_ATTEMPTS = 3;

/** VICE's own error lines from the log lines of failed launches, without repeats. */
export function startErrorLines(output: string[]): string[] {
  return [...new Set(output.flatMap((entry) => entry.split("\n")).filter((line) => /\berror\b/i.test(line) && !line.startsWith("VICE ")))];
}

/**
 * Starts VICE once, as a session does, and stops it again. Finding
 * x64sc is not enough: without its ROM files VICE exits at once. Throws
 * WireFailure installation-incomplete with VICE's own error lines. Returns
 * the VICE version.
 */
export async function checkViceStarts(options: Omit<LaunchOptions, "videoStandard" | "log">): Promise<ViceVersion> {
  const binary = findVice(options.env ?? process.env);
  const output: string[] = [];
  let vice: ViceProcess;
  try {
    vice = await launchVice({ ...options, videoStandard: "pal", log: (line) => output.push(line) });
  } catch (error) {
    if (error instanceof WireFailure && error.code === "installation-incomplete") throw error;
    const reasons = startErrorLines(output);
    throw new WireFailure(
      "installation-incomplete",
      `VICE (${binary}) is installed but does not start${reasons.length === 0 ? "." : `:\n  ${reasons.join("\n  ")}`}\n` +
        "Make sure that VICE has its ROM files (the C64 KERNAL, BASIC and character ROMs) and that x64sc starts when you run it by hand, " +
        "then restart the Host Runtime.",
    );
  }
  // VICE_INFO: the length of the main version (4), then major, minor, build and revision.
  let info: Buffer;
  try {
    info = (await vice.monitor.request(Command.viceInfo)).body;
  } catch (error) {
    throw new WireFailure(
      "installation-incomplete",
      `VICE (${binary}) starts, but it did not tell its version (${describeError(error)}). ` +
        `c64-re-tools needs VICE ${MIN_VICE.major}.${MIN_VICE.minor} or later. ${VICE.remedy}`,
    );
  } finally {
    await vice.stop();
  }
  // The SVN revision is 0 in a release build.
  const revision = info.length >= 10 ? info.readUInt32LE(6) : 0;
  const version = { major: info[1] ?? 0, minor: info[2] ?? 0, ...(revision === 0 ? {} : { revision }) };
  if (isOlderThanMinimum(version)) {
    throw new WireFailure(
      "installation-incomplete",
      `VICE (${binary}) is version ${version.major}.${version.minor}, and c64-re-tools needs VICE ${MIN_VICE.major}.${MIN_VICE.minor} or later. ${VICE.remedy}`,
    );
  }
  return version;
}

async function launchOnce(options: LaunchOptions): Promise<ViceProcess> {
  const env = options.env ?? process.env;
  const log = options.log ?? (() => {});
  const binary = findVice(env);
  const [port, textPort] = (await freePorts(2)) as [number, number];
  const scratch = mkdtempSync(join(tmpdir(), "c64-re-tools-vice-"));
  // Owned by the supervisor: its exit guard and the watchdog remove it if this process dies.
  const releaseScratch = options.supervisor.ownPath(scratch);
  const mode = options.mode ?? "headless";
  const argv = viceArguments({ binary, port, textPort, configFile: join(scratch, "vicerc"), logFile: join(scratch, "vice.log"), videoStandard: options.videoStandard, mode, extra: [...romArguments(env.C64RT_ROM_DIR), ...(options.roms ?? [])] });
  const child = options.supervisor.spawn(argv, {
    cwd: scratch,
    // Keep VICE's config, cache and state away from the user's own VICE setup, and
    // make its monitor print numbers the same way on every host.
    env: { ...env, XDG_CONFIG_HOME: scratch, XDG_CACHE_HOME: scratch, XDG_STATE_HOME: scratch, LC_NUMERIC: "C" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const launched = performance.now();
  trace().event("vice.launch", { pid: child.pid, mode, videoStandard: options.videoStandard, ports: [port, textPort], scratch, argv });
  const outputTail = tailCollector(child, join(scratch, "vice.log"));
  let exited = false;
  void child.exited.then((status) => {
    exited = true;
    trace().event("vice.exit", { pid: child.pid, ...status, ms: elapsedMs(launched) });
  });

  let monitor: BinaryMonitor | undefined;
  let text: TextMonitor | undefined;
  let stopping: Promise<void> | undefined;
  const stop = () => {
    stopping ??= (async () => {
      // A stop that takes long says what it waits for, in the host log.
      let step = "closing the binary monitor";
      const started = Date.now();
      const slow = setInterval(() => log(`VICE (pid ${child.pid}) is not stopped after ${Math.round((Date.now() - started) / 1000)} s: ${step}`), STOP_REPORT_MS);
      slow.unref();
      // Every step runs, also after one fails; the first failure is reported at the end.
      let failure: unknown;
      const run = async (name: string, work: () => Promise<void> | void) => {
        step = name;
        try {
          await work();
        } catch (error) {
          failure ??= error;
        }
      };
      try {
        await run("closing the binary monitor", () => monitor?.close());
        await run("closing the text monitor", () => text?.close());
        await run("ending the process", () => child.stop());
        // The supervisor keeps the directory on its list, to remove it at exit, until the removal works.
        await run("removing its scratch directory", () => {
          // VICE's own log goes with the directory; the trace keeps a copy.
          trace().keep(join(scratch, "vice.log"), `vice-${child.pid}.log`);
          rmSync(scratch, { recursive: true, force: true });
          releaseScratch();
        });
      } finally {
        clearInterval(slow);
      }
      if (failure !== undefined) throw failure;
      log(`VICE stopped (pid ${child.pid}, in ${Date.now() - started} ms)`);
    })();
    return stopping;
  };

  try {
    const deadline = Date.now() + (options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
    monitor = await connectWhenReady(
      () => BinaryMonitor.connect(port),
      (connection, timeoutMs) => connection.request(Command.ping, undefined, timeoutMs),
      { probeMs: PING_TIMEOUT_MS, hasExited: () => exited, deadline, late: "The emulator did not become ready in time." },
    );
    text = await connectWhenReady(
      () => TextMonitor.connect(textPort),
      (connection, timeoutMs) => connection.command("dev c:", timeoutMs),
      { probeMs: TEXT_PROBE_MS, hasExited: () => exited, deadline, late: "The emulator's monitor did not become ready in time." },
    );
    await checkSameMachine(monitor, text);
    // Readiness stopped the machine; let it run as a freshly started C64 does.
    await monitor.request(Command.exit);
  } catch (error) {
    log(`VICE failed to start: ${describeError(error)}\n${outputTail()}`);
    trace().event("vice.launch-failed", { pid: child.pid, ms: elapsedMs(launched), error });
    await stop();
    if (error instanceof WireFailure) throw error;
    throw new WireFailure("machine-unavailable", "The emulator could not be started on the host.");
  }
  log(`VICE started (${mode}, pid ${child.pid}, monitor ports ${port} and ${textPort})`);
  trace().event("vice.ready", { pid: child.pid, ms: elapsedMs(launched) });
  return { pid: child.pid, monitor, text, exited: child.exited, outputTail, stop };
}

/**
 * Connects a monitor and proves that it answers a probe, until the deadline.
 * VICE can accept a connection during startup that it then never serves, so a
 * connection that does not answer the probe is dropped and made again. `late`
 * is the refusal when the deadline passes.
 */
async function connectWhenReady<T extends { close(): Promise<void> }>(
  connect: () => Promise<T>,
  probe: (connection: T, timeoutMs: number) => Promise<unknown>,
  options: { probeMs: number; hasExited: () => boolean; deadline: number; late: string },
): Promise<T> {
  while (Date.now() < options.deadline) {
    if (options.hasExited()) throw new WireFailure("machine-unavailable", "The emulator exited while it was starting.");
    let connection: T;
    try {
      connection = await connect();
    } catch {
      await sleep(RETRY_MS);
      continue;
    }
    try {
      await probe(connection, Math.min(options.probeMs, Math.max(1, options.deadline - Date.now())));
      return connection;
    } catch {
      await connection.close();
      await sleep(RETRY_MS);
    }
  }
  throw new WireFailure("machine-unavailable", options.late);
}

const TEXT_PROBE_MS = 2_000;

/**
 * Proves both monitor connections reach the same, freshly started VICE: a
 * byte written through the binary monitor must read back through the text
 * monitor. Zero-page $02 is unused by the KERNAL; its value is restored.
 */
async function checkSameMachine(monitor: BinaryMonitor, text: TextMonitor): Promise<void> {
  const read = memoryGetBody({ start: 0x0002, end: 0x0002, memspace: 0, bank: 0 });
  const original = decodeMemory((await monitor.request(Command.memoryGet, read)).body)[0]!;
  const marker = (original ^ 0xa5) & 0xff;
  const write = (value: number) => {
    const body = memoryGetBody({ start: 0x0002, end: 0x0002, memspace: 0, bank: 0 });
    return monitor.request(Command.memorySet, Buffer.concat([body, Buffer.from([value])]));
  };
  await write(marker);
  try {
    const answer = await text.command("m 0002 0002", TEXT_PROBE_MS);
    const seen = /^>C:0002\s+([0-9a-f]{2})/im.exec(answer);
    if (seen === null || Number.parseInt(seen[1]!, 16) !== marker) {
      throw new WireFailure("machine-unavailable", "The emulator's two monitor connections reached different machines.");
    }
  } catch (error) {
    // The first failure tells why the launch failed; a failed restore after it would hide it.
    await write(original).catch(() => {});
    throw error;
  }
  await write(original);
}
