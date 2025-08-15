import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface Migration {
  name: string;
  up(db: DatabaseSync): void;
}

/** Ordered list. Append only; never reorder or edit applied entries. */
export const migrations: readonly Migration[] = [
  {
    name: 'create_flags',
    up(db) {
      db.exec(`
        CREATE TABLE flags (
          key         TEXT PRIMARY KEY,
          definition  TEXT NOT NULL,
          enabled     INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0,1)),
          archived    INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
          version     INTEGER NOT NULL DEFAULT 1,
          created_at  TEXT NOT NULL,
          updated_at  TEXT NOT NULL,
          archived_at TEXT
        ) WITHOUT ROWID;
        CREATE INDEX flags_enabled ON flags(enabled);
      `);
    },
  },
  {
    name: 'add_flag_kill_switch',
    up(db) {
      db.exec(`
        ALTER TABLE flags ADD COLUMN killed        INTEGER NOT NULL DEFAULT 0 CHECK (killed IN (0,1));
        ALTER TABLE flags ADD COLUMN killed_reason TEXT;
        ALTER TABLE flags ADD COLUMN killed_at     TEXT;
        ALTER TABLE flags ADD COLUMN killed_by     TEXT;
      `);
    },
  },
];

export function openDatabase(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  return row.user_version;
}

/** Applies pending migrations, one transaction each. Returns the resulting user_version. */
export function migrate(db: DatabaseSync, list: readonly Migration[] = migrations): number {
  const current = userVersion(db);
  if (current > list.length) {
    throw new Error(
      `Database schema version ${current} is newer than this build supports (${list.length})`,
    );
  }
  for (let i = current; i < list.length; i++) {
    const migration = list[i] as Migration;
    db.exec('BEGIN IMMEDIATE');
    try {
      // Re-read inside the write lock: another process may have applied it already.
      if (userVersion(db) > i) {
        db.exec('ROLLBACK');
        continue;
      }
      migration.up(db);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return userVersion(db);
}
