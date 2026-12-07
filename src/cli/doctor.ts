// `c64-re-tools doctor`: checks the link to the Host Runtime without a VICE session.

import { isRefusal } from "../errors.ts";
import { TOKEN_REFUSED } from "../protocol/messages.ts";
import { viceFlaws } from "../native/discover.ts";
import { HostConnection } from "../host-client/connect.ts";

export interface DoctorLine {
  step: "reach" | "auth" | "protocol" | "vice";
  ok: boolean;
  text: string;
}

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

function skipped(step: DoctorLine["step"]): DoctorLine {
  return { step, ok: false, text: "not checked" };
}

/**
 * Opens a "tool" connection, which starts no VICE session, and reports one
 * line for each step: the host is reachable, it accepts the token, protocol
 * and release fit, and its VICE is new enough. The token is never in a line.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorLine[]> {
  const env = options.env ?? process.env;
  let connection: HostConnection;
  try {
    connection = await HostConnection.open({ role: "tool", env, ...(options.signal === undefined ? {} : { signal: options.signal }) });
  } catch (error) {
    const message = isRefusal(error) ? error.message : (error as Error).message;
    const code = isRefusal(error) ? error.code : undefined;
    if (code === "machine-unavailable") {
      return [{ step: "reach", ok: false, text: env.C64RT_HOST ? `${env.C64RT_HOST}: ${message}` : message }, skipped("auth"), skipped("protocol"), skipped("vice")];
    }
    const reach: DoctorLine = { step: "reach", ok: true, text: "the host runtime accepts connections" };
    if (message === TOKEN_REFUSED.message) {
      return [reach, { step: "auth", ok: false, text: message }, skipped("protocol"), skipped("vice")];
    }
    return [reach, skipped("auth"), { step: "protocol", ok: false, text: message }, skipped("vice")];
  }
  try {
    const lines: DoctorLine[] = [
      { step: "reach", ok: true, text: "the host runtime accepts connections" },
      { step: "auth", ok: true, text: (env.C64RT_HOST_TOKEN ?? "") === "" ? "the host runtime accepts the client without a token" : "the host runtime accepts the token" },
      { step: "protocol", ok: true, text: "the protocol and the release fit" },
    ];
    const vice = connection.vice;
    if (vice === undefined) {
      lines.push({ step: "vice", ok: false, text: "the host runtime does not tell its VICE version" });
    } else {
      const [major, minor] = vice.version.split(".").map(Number);
      const flaws = viceFlaws({ major: major!, minor: minor!, ...(vice.revision === undefined ? {} : { revision: vice.revision }) });
      const name = `VICE ${vice.version}${vice.revision === undefined ? "" : ` r${vice.revision}`}`;
      lines.push(
        flaws.length === 0
          ? { step: "vice", ok: true, text: name }
          : { step: "vice", ok: false, text: `${name} is too old. ${flaws.map((flaw) => flaw.text).join(" ")}` },
      );
    }
    return lines;
  } finally {
    await connection.close();
  }
}

export function formatDoctor(lines: readonly DoctorLine[]): string {
  return lines.map((line) => `${line.ok ? "ok  " : "FAIL"} ${line.step}: ${line.text}`).join("\n");
}
