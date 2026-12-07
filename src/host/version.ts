import type { ViceVersion } from "../native/discover.ts";

/** The line that `c64-re-tools-host --version` prints: the service version, the wire protocol version and the VICE version with its SVN revision. */
export function versionLine(service: string, protocol: number, vice: ViceVersion): string {
  return JSON.stringify({
    service,
    protocol,
    vice: `${vice.major}.${vice.minor}`,
    viceRevision: vice.revision ?? null,
  });
}
