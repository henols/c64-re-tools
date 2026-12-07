// The one place that opens the knowledge. The knowledge is text in
// .c64-re-tools/knowledge/; .c64-re-tools/local/knowledge.db is an index
// that is made again from the text when the text changed.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { StatementSync } from "node:sqlite";
import { join } from "node:path";

import { Refusal } from "../errors.ts";
import { ensureLocal, KNOWLEDGE_INDEX_FILE, KNOWLEDGE_TEXT_DIRECTORY, LOCAL_DIRECTORY, PROJECT_DIRECTORY, projectRoot } from "../project.ts";
import { DatabaseSync } from "./sqlite.ts";
import { ensureSchema } from "./schema.ts";
import { compareText, knowledgeFiles, loadText, readText, REVISIONS_FILE, revisionsText, sha256, sqlName, TABLES, tableText, writeAtomic } from "./text.ts";

/** Git keeps the lines of both sides when two computers changed the same knowledge file. */
// eol=lf: with core.autocrlf (the Windows default) git would check the files out with CRLF, so two computers would hold other bytes.
export const GIT_ATTRIBUTES = "# The knowledge of c64-re-tools: git keeps the lines of both sides of a merge, with LF line ends on every system.\n*.jsonl merge=union text eol=lf\n.gitattributes text eol=lf\n";

/** The folder of the knowledge text: .c64-re-tools/knowledge/. */
export function textPath(root: string = projectRoot()): string {
  return join(root, PROJECT_DIRECTORY, KNOWLEDGE_TEXT_DIRECTORY);
}

/** The index: .c64-re-tools/local/knowledge.db. */
export function indexPath(root: string = projectRoot()): string {
  return join(root, PROJECT_DIRECTORY, LOCAL_DIRECTORY, KNOWLEDGE_INDEX_FILE);
}

/** The prepared statements of each database by their SQL: a query that runs again is not prepared again. */
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();

/** The statement of `sql` on `db`, prepared once for each database; undefined without a database. */
export function prepare(db: DatabaseSync, sql: string): StatementSync;
export function prepare(db: DatabaseSync | undefined, sql: string): StatementSync | undefined;
export function prepare(db: DatabaseSync | undefined, sql: string): StatementSync | undefined {
  if (db === undefined) return undefined;
  let known = statements.get(db);
  if (known === undefined) statements.set(db, (known = new Map()));
  let statement = known.get(sql);
  if (statement === undefined) known.set(sql, (statement = db.prepare(sql)));
  return statement;
}

function configure(db: DatabaseSync): void {
  db.exec("PRAGMA journal_mode = DELETE; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
}

function open(path: string, readOnly: boolean): DatabaseSync {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(path, { readOnly });
    configure(db);
    db.prepare("SELECT count(*) FROM sqlite_master").get();
  } catch (error) {
    throw new Refusal("invalid-database", `${PROJECT_DIRECTORY}/${LOCAL_DIRECTORY}/${KNOWLEDGE_INDEX_FILE} is not a readable SQLite database: ${(error as Error).message} Delete it: it is made again from the knowledge text.`);
  }
  return db;
}

/** Opens the index for a write and gives it the schema of this build. A file that is no database is made again. */
function openIndex(root: string): DatabaseSync {
  ensureLocal(root);
  let db: DatabaseSync;
  try {
    db = open(indexPath(root), false);
  } catch {
    writeFileSync(indexPath(root), "");
    db = open(indexPath(root), false);
  }
  try {
    ensureSchema(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

function storedHashes(db: DatabaseSync): Record<string, string> {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'text_hashes'").get() as { value: string } | undefined;
  return row === undefined ? {} : (JSON.parse(row.value) as Record<string, string>);
}

function storeHashes(db: DatabaseSync, hashes: Record<string, string>): void {
  const sorted = Object.fromEntries(Object.entries(hashes).sort(([a], [b]) => compareText(a, b)));
  db.prepare("INSERT INTO meta (key, value) VALUES ('text_hashes', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(JSON.stringify(sorted));
}

/** The SHA-256 of each knowledge file, by file name, in name order. */
function textHashes(files: ReadonlyMap<string, { sha256: string }>): Record<string, string> {
  return Object.fromEntries([...files].map(([name, file]): [string, string] => [name, file.sha256]).sort(([a], [b]) => compareText(a, b)));
}

/** The SHA-256 of each knowledge file of the project, by file name: the bytes only, without the text of the rows. */
function currentHashes(root: string): Record<string, string> {
  const directory = textPath(root);
  return Object.fromEntries(knowledgeFiles(directory).map((name) => [name, sha256(readFileSync(join(directory, name)))]));
}

const sameHashes = (a: Record<string, string>, b: Record<string, string>) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/**
 * Makes the index equal to the text when a knowledge file has another
 * SHA-256 than the index holds, or a file came or went. Runs inside a write
 * transaction, so two processes never make the index at the same time.
 */
function freshen(db: DatabaseSync, root: string): void {
  if (sameHashes(currentHashes(root), storedHashes(db))) return;
  const files = readText(textPath(root));
  db.exec("DELETE FROM evidence");
  for (const spec of TABLES) db.exec(`DELETE FROM ${sqlName(spec.table)}`);
  db.exec("DELETE FROM revisions");
  loadText(db, files);
  storeHashes(db, textHashes(files));
}

/** The project of each index opened for a write: its writes go to the text too. */
const projects = new WeakMap<DatabaseSync, string>();

/** Makes the index fresh from the text. The write lock is taken only when the text changed: a read does not wait for a long write that keeps the index fresh. */
function refreshIndex(root: string): void {
  const index = openIndex(root);
  try {
    if (!sameHashes(currentHashes(root), storedHashes(index))) transaction(index, () => freshen(index, root));
  } finally {
    index.close();
  }
}

/**
 * Opens the project's knowledge read-only, made fresh from the text first. A
 * read never changes the knowledge. Returns undefined when the project has no
 * knowledge text: that reads as empty knowledge, and a read creates nothing.
 */
export function openForRead(root: string = projectRoot()): DatabaseSync | undefined {
  if (!existsSync(textPath(root))) return undefined;
  refreshIndex(root);
  return open(indexPath(root), true);
}

/** Runs `work` on the knowledge opened for a read (undefined when the project has none), and closes it. */
export function withRead<T>(work: (db: DatabaseSync | undefined) => T, root: string = projectRoot()): T {
  const db = openForRead(root);
  try {
    return work(db);
  } finally {
    db?.close();
  }
}

/**
 * Opens the project's knowledge for a write: it creates
 * .c64-re-tools/knowledge/ with its .gitattributes when needed, and the index.
 * Every committed transaction on the database writes the changed knowledge
 * files.
 */
export function openForWrite(root: string = projectRoot()): DatabaseSync {
  mkdirSync(textPath(root), { recursive: true });
  const attributes = join(textPath(root), ".gitattributes");
  if (!existsSync(attributes)) writeFileSync(attributes, GIT_ATTRIBUTES);
  const db = openIndex(root);
  projects.set(db, root);
  try {
    transaction(db, () => undefined);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** An empty database in memory with the schema of this build. */
function memoryDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  try {
    configure(db);
    ensureSchema(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * A copy in memory of the index of the project, made fresh from the text
 * first. The copy reads the index in one read transaction: it takes no write
 * lock, so a write of another process does not wait for the work on the copy.
 */
function memoryCopy(root: string): DatabaseSync {
  refreshIndex(root);
  const db = memoryDatabase();
  try {
    db.prepare("ATTACH DATABASE ? AS project").run(indexPath(root));
    // The tables come in the order of the index: the foreign keys are checked by the index, not again here.
    db.exec("PRAGMA foreign_keys = OFF; BEGIN");
    try {
      const tables = db.prepare("SELECT name FROM project.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
      for (const { name } of tables) db.exec(`DELETE FROM main."${name}"; INSERT INTO main."${name}" SELECT * FROM project."${name}"`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    db.exec("DETACH DATABASE project; PRAGMA foreign_keys = ON");
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * Runs `work` on a copy in memory of the project's knowledge, and closes it:
 * every check of a write runs, and a write sees the writes before it, but
 * neither the knowledge text nor the index changes, and the index is not
 * locked while `work` runs. Without knowledge text, `work` runs on an empty
 * database in memory, and the trial creates nothing. `work` must change
 * nothing outside the database it gets.
 */
export function withTrial<T>(work: (db: DatabaseSync) => T, root: string = projectRoot()): T {
  const db = existsSync(textPath(root)) ? memoryCopy(root) : memoryDatabase();
  try {
    return work(db);
  } finally {
    db.close();
  }
}

/**
 * Runs one write on the project's knowledge and closes it. When the project
 * has no knowledge yet, `work` first runs as a trial: a write that is refused
 * there creates no .c64-re-tools/. `work` must change nothing outside the
 * database it gets.
 */
export function withWrite<T>(work: (db: DatabaseSync) => T, root: string = projectRoot()): T {
  if (!existsSync(textPath(root))) withTrial(work, root);
  const db = openForWrite(root);
  try {
    return work(db);
  } finally {
    db.close();
  }
}

/** The newest revision id, or "0" when there is none. */
function newest(db: DatabaseSync): string {
  return (db.prepare("SELECT max(id) AS id FROM revisions").get() as { id: string | null }).id ?? "0";
}

/**
 * Writes the knowledge files that the revisions after `before` changed, then
 * keeps their SHA-256 in the index. The text is written before the index
 * commits: when the commit fails, the next open makes the index from the text.
 */
function writeText(db: DatabaseSync, root: string, before: string): void {
  const directory = textPath(root);
  const hashes = storedHashes(db);
  const write = (file: string, text: string) => {
    writeAtomic(join(directory, file), text);
    hashes[file] = sha256(text);
  };
  write(REVISIONS_FILE, revisionsText(db));
  for (const spec of TABLES) {
    const changed = prepare(db, `SELECT 1 FROM ${sqlName(spec.table)} WHERE valid_from_revision > ? OR valid_to_revision > ? LIMIT 1`).get(before, before);
    if (changed !== undefined) write(spec.file, tableText(db, spec));
  }
  storeHashes(db, hashes);
}

/**
 * Runs `work` in one immediate transaction: all of it commits, or none of it
 * does. On the knowledge of a project, the index is made fresh from the text
 * first, and a work that adds a revision writes the changed knowledge files.
 */
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  const root = projects.get(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (root !== undefined) freshen(db, root);
    const before = root === undefined ? "0" : newest(db);
    const result = work();
    if (root !== undefined && newest(db) !== before) writeText(db, root, before);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
