import { DatabaseSync } from 'node:sqlite';

/**
 * Open a SQLite database file and return a synchronous handle.
 *
 * Both the server and each client use this. The schema itself is YOURS to
 * design — this helper deliberately creates no tables.
 */
export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  return db;
}
