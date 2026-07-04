import type { DatabaseSync } from 'node:sqlite';

/**
 * One forward-only schema change, applied inside a transaction.
 *
 * The array index IS the version: migrations[0] moves the DB from
 * user_version 0 -> 1, migrations[1] from 1 -> 2, and so on. Never reorder or
 * edit a migration that has already shipped — append a new one instead.
 */
export type Migration = {
  name: string;
  up: (db: DatabaseSync) => void;
};

/**
 * Apply any migrations that haven't run yet, tracked by SQLite's built-in
 * `PRAGMA user_version`. Idempotent across restarts — already-applied
 * migrations are skipped. This is the hand-rolled equivalent of Rails'
 * schema_migrations table.
 */
export function runMigrations(db: DatabaseSync, migrations: Migration[]): void {
  const { user_version } = db
    .prepare('PRAGMA user_version')
    .get() as { user_version: number };

  for (let version = user_version; version < migrations.length; version++) {
    const migration = migrations[version];
    db.exec('BEGIN');
    try {
      migration.up(db);
      // user_version lives in the DB header and participates in the transaction,
      // so it rolls back together with the DDL if anything throws.
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw new Error(
        `migration "${migration.name}" (v${version + 1}) failed: ${String(err)}`,
        { cause: err },
      );
    }
  }
}
