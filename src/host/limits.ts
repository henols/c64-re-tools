/** The limits that an operator sets for the host by environment variable. 0 means no limit. */
export interface HostLimits {
  maxSessions: number;
  idleTimeoutMs: number;
  sessionMaxMs: number;
}

export const DEFAULT_MAX_SESSIONS = 4;
export const DEFAULT_IDLE_TIMEOUT_S = 900;
export const DEFAULT_SESSION_MAX_S = 14_400;

function readCount(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const text = env[name];
  if (text === undefined || text === "") return fallback;
  if (!/^\d{1,9}$/.test(text)) {
    throw new Error(`${name} must be a whole number of 0 or more, written with digits only. You gave "${text}".`);
  }
  return Number(text);
}

/** Reads C64RT_MAX_SESSIONS, C64RT_IDLE_TIMEOUT_S and C64RT_SESSION_MAX_S. Throws an Error that names the variable when a value is not a number. */
export function readLimits(env: NodeJS.ProcessEnv): HostLimits {
  return {
    maxSessions: readCount(env, "C64RT_MAX_SESSIONS", DEFAULT_MAX_SESSIONS),
    idleTimeoutMs: readCount(env, "C64RT_IDLE_TIMEOUT_S", DEFAULT_IDLE_TIMEOUT_S) * 1000,
    sessionMaxMs: readCount(env, "C64RT_SESSION_MAX_S", DEFAULT_SESSION_MAX_S) * 1000,
  };
}

/** The limits as one log line. */
export function describeLimits(limits: HostLimits): string {
  const show = (value: number, unit: string) => (value === 0 ? "no limit" : `${value}${unit}`);
  return `limits: ${show(limits.maxSessions, " sessions")}, idle ${show(limits.idleTimeoutMs / 1000, " s")}, session time ${show(limits.sessionMaxMs / 1000, " s")}`;
}
