#!/usr/bin/env tsx

import { constants } from "node:os";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { describeError } from "@henols/c64-core/errors.ts";
import { DEFAULT_HOST_PORT, MIN_VICE_REVISION } from "@henols/c64-core/protocol/messages.ts";
import { ProcessSupervisor } from "@henols/c64-core/native/processes.ts";
import { startTrace, trace } from "@henols/c64-core/trace.ts";
import { ListenError, parsePort, startHostServer, stopSignal } from "./server.ts";
import { viceFlaws, type ViceVersion } from "@henols/c64-core/native/tools.ts";
import { inspect } from "./tools/c1541.ts";
import { createToolDispatcher } from "./tools/index.ts";
import { checkViceStarts, findVice } from "./vice/process.ts";
import { viceSessionFactory } from "./vice/session.ts";
import { oldNodeRefusal, PACKAGE } from "@henols/c64-core/package.ts";

const HELP = `c64-re-tools-host

Usage:
  npx -y --package=${PACKAGE.name}@${PACKAGE.tag} c64-re-tools-host [--port <port>] [--host <address>] [--token-file <file>] [--max-sessions <n>] [--log-console] [--log-dir <directory>]
  c64-re-tools-host --help

Runs the c64-re-tools Host Runtime in the foreground. It first starts VICE
once (x64sc on PATH, or C64RT_VICE) and does not start if VICE cannot run.
It listens on 127.0.0.1, port ${DEFAULT_HOST_PORT}. Use --host 0.0.0.0 to listen on
every address (a container); that needs a token, from C64RT_HOST_TOKEN or
--token-file, and the host refuses to start without one. It starts one VICE emulator for each
connected c64-re-tools-mcp process, and runs the tools that come with VICE
(c1541, petcat) for skill scripts. Stop it with Ctrl+C; that stops every
emulator and tool it started.

Options:
  --port <port>            Listen on this port instead (0 picks a free port).
  --host <address>         Listen on this address instead of 127.0.0.1.
  --token-file <file>      Read the access token from this file. Clients send it
                           in C64RT_HOST_TOKEN. A client without it is refused.
  --max-sessions <n>       Most VICE sessions at one time (default 4).
  --log-console            Also print each request with its result, and each run
                           of c1541 or petcat, to the console.
  --log-dir <directory>    Write the same events as JSON lines to a file in this
                           directory, with a copy of each VICE log.
  --help                   Show this help.

The host always logs its start and stop, connections, failures, and each call
from a skill script (c1541, petcat) with its outcome. --log-console adds the
calls of the MCP server and the tool runs. C64RT_TRACE does not apply to the host.`;

function log(line: string): void {
  process.stderr.write(`c64-re-tools-host: ${line}\n`);
  trace().log(line);
}

async function main(): Promise<number> {
  let values: { help?: boolean; port?: string; host?: string; "token-file"?: string; "max-sessions"?: string; "log-console"?: boolean; "log-dir"?: string };
  try {
    ({ values } = parseArgs({
      options: { help: { type: "boolean" }, port: { type: "string" }, host: { type: "string" }, "token-file": { type: "string" }, "max-sessions": { type: "string" }, "log-console": { type: "boolean" }, "log-dir": { type: "string" } },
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

  const bind = values.host ?? "127.0.0.1";
  if (bind === "") {
    process.stderr.write("--host needs an address.\n");
    return 2;
  }
  const maxSessions = values["max-sessions"] === undefined ? 4 : /^[0-9]+$/.test(values["max-sessions"]) ? Number(values["max-sessions"]) : 0;
  if (maxSessions < 1) {
    process.stderr.write(`--max-sessions must be a whole number of 1 or more. You gave "${values["max-sessions"]}".\n`);
    return 2;
  }
  let token: string | undefined = process.env.C64RT_HOST_TOKEN;
  const tokenFile = values["token-file"];
  if (tokenFile !== undefined) {
    try {
      token = readFileSync(tokenFile, "utf8").trim();
    } catch (error) {
      process.stderr.write(`Cannot read --token-file ${tokenFile}: ${describeError(error)}\n`);
      return 2;
    }
  }
  if (token === "") token = undefined;
  const loopback = bind === "127.0.0.1" || bind === "::1" || bind === "localhost";
  if (!loopback && token === undefined) {
    process.stderr.write(`Refusing to listen on ${bind} without a token. Set C64RT_HOST_TOKEN or give --token-file.\n`);
    return 2;
  }

  // First, so that every start, also a refused one, tells which runtime runs.
  log(`${PACKAGE.name} ${PACKAGE.version} (Node.js ${process.version}, ${process.platform} ${process.arch})`);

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
  if (vice.revision !== undefined && vice.revision < MIN_VICE_REVISION) log(`VICE is older than r${MIN_VICE_REVISION}; clients refuse it unless C64RT_ALLOW_OLD_VICE=1.`);
  for (const flaw of flaws) log(`Known VICE flaw: ${flaw.text}`);

  let server;
  try {
    server = await startHostServer({
      host: bind,
      port,
      ...(token === undefined ? {} : { token }),
      maxSessions,
      idleTimeoutMs: 1_800_000,
      vice: { major: vice.major, minor: vice.minor, ...(vice.revision === undefined ? {} : { revision: vice.revision }) },
      log,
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
