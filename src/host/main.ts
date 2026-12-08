#!/usr/bin/env tsx

import { constants } from "node:os";
import { parseArgs } from "node:util";

import { describeError } from "../errors.ts";
import { DEFAULT_HOST_PORT, HOST_PROTOCOL_VERSION } from "../protocol/messages.ts";
import { ProcessSupervisor } from "../native/processes.ts";
import { startTrace, trace } from "../trace.ts";
import { acceptsConnections } from "./health.ts";
import { describeLimits, readLimits, type HostLimits } from "./limits.ts";
import { versionLine } from "./version.ts";
import { ListenError, parsePort, startHostServer, stopSignal } from "./server.ts";
import { viceFlaws, type ViceVersion } from "../native/discover.ts";
import { inspect } from "./tools/c1541.ts";
import { createToolDispatcher } from "./tools/index.ts";
import { checkViceStarts, findVice } from "./vice/process.ts";
import { viceSessionFactory } from "./vice/session.ts";
import { oldNodeRefusal, PACKAGE } from "../package.ts";

const HELP = `c64-re-tools-host

Usage:
  npx -y --package=${PACKAGE.name}@${PACKAGE.tag} c64-re-tools-host [--port <port>] [--log-console] [--log-dir <directory>]
  c64-re-tools-host --version
  c64-re-tools-host --healthcheck [--port <port>]
  c64-re-tools-host --help

Runs the c64-re-tools Host Runtime in the foreground. It first starts VICE
once (x64sc on PATH, or C64RT_VICE) and does not start if VICE cannot run.
It listens on port ${DEFAULT_HOST_PORT} on every address, so a dev container
reaches it as host.docker.internal. It starts one VICE emulator for each
connected c64-re-tools-mcp process, and runs the tools that come with VICE
(c1541, petcat) for skill scripts. Stop it with Ctrl+C; that stops every
emulator and tool it started.

Options:
  --port <port>            Listen on this port instead (0 picks a free port).
  --log-console            Also print each request with its result, and each run
                           of c1541 or petcat, to the console.
  --log-dir <directory>    Write the same events as JSON lines to a file in this
                           directory, with a copy of each VICE log.
  --version                Start VICE once, print one JSON line with the service
                           version, the protocol version and the VICE version
                           with its SVN revision, and exit.
  --healthcheck            Exit 0 if a host accepts a connection on 127.0.0.1
                           at the port, else 1. It sends no data and needs no
                           token; for a container health check.
  --help                   Show this help.

Environment:
  C64RT_HOST_TOKEN         When set and not empty, a client must give the same
                           token, or the host refuses it. Change the token by
                           restarting the host with a new value. When not set,
                           the host accepts every client.
  C64RT_ROM_DIR            A directory with ROM files that replace the ROMs of
                           VICE: kernal, basic, chargen, dos1540, dos1541,
                           dos1541ii, dos1570, dos1571, dos1581, dos2000,
                           dos4000, doscmdhd (any case). The host does not
                           start if VICE cannot load one of them.
  C64RT_MAX_SESSIONS       The most sessions that run at once (default 4). A
                           client that asks for one more is refused. 0: no limit.
  C64RT_IDLE_TIMEOUT_S     Stop a session whose client sends no request for
                           this many seconds (default 900). 0: no limit.
  C64RT_SESSION_MAX_S      Stop a session that has run this many seconds
                           (default 14400). 0: no limit.

The host always logs its start and stop, connections, failures, and each call
from a skill script (c1541, petcat) with its outcome. --log-console adds the
calls of the MCP server and the tool runs. C64RT_TRACE does not apply to the host.`;

function log(line: string): void {
  process.stderr.write(`c64-re-tools-host: ${line}\n`);
  trace().log(line);
}

async function main(): Promise<number> {
  let values: { help?: boolean; version?: boolean; healthcheck?: boolean; port?: string; "log-console"?: boolean; "log-dir"?: string };
  try {
    ({ values } = parseArgs({
      options: { help: { type: "boolean" }, version: { type: "boolean" }, healthcheck: { type: "boolean" }, port: { type: "string" }, "log-console": { type: "boolean" }, "log-dir": { type: "string" } },
      strict: true,
    }));
  } catch (error) {
    process.stderr.write(`${describeError(error)}\n\n${HELP}\n`);
    return 2;
  }
  if (values.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (values.healthcheck) {
    const checkPort = values.port === undefined ? DEFAULT_HOST_PORT : parsePort(values.port);
    if (checkPort === undefined) {
      process.stderr.write("--port must be a number from 0 to 65535, written with digits only.\n");
      return 2;
    }
    return (await acceptsConnections(checkPort)) ? 0 : 1;
  }
  if (values.version) {
    const supervisor = new ProcessSupervisor();
    supervisor.startWatchdog("host");
    try {
      findVice(process.env);
      const vice = await checkViceStarts({ supervisor });
      process.stdout.write(`${versionLine(PACKAGE.version, HOST_PROTOCOL_VERSION, vice)}\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`${(error as Error).message}\n`);
      return 1;
    } finally {
      await supervisor.stopAll();
    }
  }
  const logDir = values["log-dir"];
  if (logDir === "") {
    process.stderr.write("--log-dir needs a directory.\n");
    return 2;
  }
  startTrace("host", {
    target: {
      ...(logDir === undefined ? {} : { dir: { path: logDir, given: `--log-dir ${logDir}` } }),
      ...(values["log-console"] ? { echo: (line: string) => process.stderr.write(`c64-re-tools-host: ${line}\n`) } : {}),
    },
    warn: log,
  });

  const port = values.port === undefined ? DEFAULT_HOST_PORT : parsePort(values.port);
  if (port === undefined) {
    process.stderr.write(`--port must be a number from 0 to 65535, written with digits only. You gave "${values.port}".\n`);
    return 2;
  }

  let limits: HostLimits;
  try {
    limits = readLimits(process.env);
  } catch (error) {
    process.stderr.write(`${describeError(error)}\n`);
    return 2;
  }

  // First, so that every start, also a refused one, tells which runtime runs.
  log(`${PACKAGE.name} ${PACKAGE.version} (Node.js ${process.version}, ${process.platform} ${process.arch})`);

  log(describeLimits(limits));

  // Without an emulator the runtime is useless: refuse to start, by name and with the remedy.
  try {
    findVice(process.env);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    return 1;
  }

  // Every emulator and tool is started through this one supervisor; however
  // this process ends, the exit guard takes their process groups down with it,
  // and the watchdog does the same if this process is killed.
  const supervisor = new ProcessSupervisor();
  supervisor.startWatchdog("host");

  // Finding x64sc is not enough: VICE without its ROM files exits at once.
  let vice: ViceVersion;
  try {
    vice = await checkViceStarts({ supervisor });
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`);
    await supervisor.stopAll();
    return 1;
  }
  log(`VICE ${vice.major}.${vice.minor}${vice.revision === undefined ? "" : ` r${vice.revision}`} starts`);
  const flaws = viceFlaws(vice);
  // A known VICE flaw is named, not worked around.
  for (const flaw of flaws) log(`Known VICE flaw: ${flaw.text}`);

  let server;
  try {
    server = await startHostServer({
      host: "0.0.0.0",
      port,
      log,
      maxSessions: limits.maxSessions,
      idleTimeoutMs: limits.idleTimeoutMs,
      sessionMaxMs: limits.sessionMaxMs,
      ...(process.env.C64RT_HOST_TOKEN === undefined || process.env.C64RT_HOST_TOKEN === "" ? {} : { token: process.env.C64RT_HOST_TOKEN }),
      vice: { version: `${vice.major}.${vice.minor}`, ...(vice.revision === undefined ? {} : { revision: vice.revision }) },
      createViceSession: viceSessionFactory({
        supervisor,
        log,
        flaws,
        // c1541 lists the disk, so an autostart index selects a program.
        directory: async (imageType, image, signal) => {
          const { result } = await inspect({ action: "directory", imageType }, image, { supervisor, signal, log });
          return result.action === "directory" ? result.entries : [];
        },
      }),
      tools: createToolDispatcher({ supervisor, log }),
    });
  } catch (error) {
    if (error instanceof ListenError && error.code === "EADDRINUSE") {
      process.stderr.write(`Port ${error.port} on ${error.address} is in use. Is another c64-re-tools-host running?\n`);
      return 1;
    }
    throw error;
  }
  const address = `${server.host}:${server.port}`;
  process.stdout.write(`c64-re-tools-host listening on ${address}\n`);
  trace().event("host.listening", { addresses: [address] });

  // A second signal exits at once: the exit guard SIGKILLs every group that is still running.
  trace().event("host.stop", { signal: await stopSignal(log, (signal) => process.exit(128 + constants.signals[signal])) });
  await server.close();
  await supervisor.stopAll();
  return 0;
}

const oldNode = oldNodeRefusal();
if (oldNode !== undefined) {
  log(oldNode);
  process.exit(1);
}

process.exitCode = await main();
