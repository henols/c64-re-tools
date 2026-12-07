// The one place that loads node:sqlite. Node.js 22 prints "ExperimentalWarning:
// SQLite is an experimental feature" to stderr when the module loads; Node.js 24
// does not. The scripts keep stderr clean, so this module drops that one warning
// while it loads the module. Every other warning goes through unchanged.

type Sqlite = typeof import("node:sqlite");

/** True for the ExperimentalWarning that node:sqlite emits, in each form that process.emitWarning takes. */
export function isSqliteWarning(warning: string | Error, type?: unknown): boolean {
  const kind = typeof type === "string" ? type : typeof type === "object" && type !== null ? (type as { type?: unknown }).type : undefined;
  const name = warning instanceof Error ? warning.name : kind;
  const message = warning instanceof Error ? warning.message : warning;
  return name === "ExperimentalWarning" && /sqlite/i.test(message);
}

function load(): Sqlite {
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (isSqliteWarning(warning, rest[0])) return;
    return (original as (...args: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    return process.getBuiltinModule("node:sqlite") as Sqlite;
  } finally {
    process.emitWarning = original;
  }
}

export const { DatabaseSync } = load();
export type DatabaseSync = InstanceType<Sqlite["DatabaseSync"]>;
