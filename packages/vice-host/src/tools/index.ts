// The typed tool dispatcher of the Host Runtime. The host runs only
// VICE and the tools that come with it (c1541, petcat); skill scripts run
// ACME, DXA and the decompiler themselves. One entry per operation, never a
// generic executable route.

import type { ProcessSupervisor } from "@henols/c64-core/native/processes.ts";
import type { ToolContext } from "@henols/c64-core/native/run.ts";
import type { ToolOperation, ToolOperations } from "@henols/c64-core/protocol/tools.ts";
import type { ToolDispatcher } from "../server.ts";
import { inspect } from "./c1541.ts";
import { decode } from "./petcat.ts";

/** Runs one operation with its validated parameters and attachments. */
type Adapter<O extends ToolOperation> = (
  params: ToolOperations[O]["params"],
  attachments: Buffer[],
  context: ToolContext,
) => Promise<{ result: ToolOperations[O]["result"]; attachments?: Buffer[] }>;

const ADAPTERS: { [O in ToolOperation]: Adapter<O> } = {
  "c1541.inspect": (params, attachments, context) => inspect(params, attachments[0]!, context),
  "petcat.decode": (_params, attachments, context) => decode(attachments[0]!, context),
};

export function createToolDispatcher(options: { supervisor: ProcessSupervisor; env?: NodeJS.ProcessEnv; log?: (line: string) => void }): ToolDispatcher {
  return (op, params, attachments, signal) => {
    const context = { supervisor: options.supervisor, signal, env: options.env, log: options.log };
    return ADAPTERS[op](params, attachments, context);
  };
}
