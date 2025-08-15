import type { DatabaseSync } from 'node:sqlite';
import { AppError } from '../errors.js';
import type { Serve } from '../rollout.js';
import type { Rule } from '../rules.js';

export type FlagType = 'boolean' | 'string' | 'number' | 'json';
export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
export interface Variant {
  key: string;
  value: Json;
}
export interface FlagDefinition {
  name: string;
  description: string;
  type: FlagType;
  variants: Variant[];
  defaultVariant: string;
  offVariant: string;
  tags: string[];
  /** Stored only when it differs from `{ variant: defaultVariant }`. */
  fallthrough?: Serve;
  /** Stored only when non-empty. */
  rules?: Rule[];
}
export interface Flag extends FlagDefinition {
  fallthrough: Serve;
  rules: Rule[];
  key: string;
  enabled: boolean;
  archived: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  killed: boolean;
  killedReason: string | null;
  killedAt: string | null;
  killedBy: string | null;
}
export interface ListOptions {
  tag?: string;
  enabled?: boolean;
  includeArchived: boolean;
  limit: number;
  after?: string;
}

interface Row {
  key: string;
  definition: string;
  enabled: number;
  archived: number;
  version: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  killed: number;
  killed_reason: string | null;
  killed_at: string | null;
  killed_by: string | null;
}

export function rowToFlag(r: Row): Flag {
  const def = JSON.parse(r.definition) as FlagDefinition;
  return {
    key: r.key,
    ...def,
    fallthrough: def.fallthrough ?? { variant: def.defaultVariant },
    rules: def.rules ?? [],
    enabled: r.enabled === 1,
    archived: r.archived === 1,
    version: r.version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    archivedAt: r.archived_at,
    killed: r.killed === 1,
    killedReason: r.killed_reason,
    killedAt: r.killed_at,
    killedBy: r.killed_by,
  };
}

export function createFlag(
  db: DatabaseSync,
  f: { key: string; enabled: boolean } & FlagDefinition,
  now: Date,
): Flag {
  const { key, enabled, ...def } = f;
  const ts = now.toISOString();
  try {
    db.prepare(
      'INSERT INTO flags (key, definition, enabled, version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
    ).run(key, JSON.stringify(def), enabled ? 1 : 0, ts, ts);
  } catch (err) {
    if (/UNIQUE|PRIMARY KEY/.test((err as Error).message)) {
      throw new AppError(409, 'conflict', `Flag "${key}" already exists`);
    }
    throw err;
  }
  return getFlag(db, key) as Flag;
}

export function getFlag(db: DatabaseSync, key: string): Flag | undefined {
  const row = db.prepare('SELECT * FROM flags WHERE key = ?').get(key) as Row | undefined;
  return row && rowToFlag(row);
}

export function listFlags(db: DatabaseSync, o: ListOptions): Flag[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (!o.includeArchived) where.push('archived = 0');
  if (o.enabled !== undefined) {
    where.push('enabled = ?');
    args.push(o.enabled ? 1 : 0);
  }
  if (o.tag !== undefined) {
    where.push("EXISTS (SELECT 1 FROM json_each(flags.definition, '$.tags') WHERE value = ?)");
    args.push(o.tag);
  }
  if (o.after !== undefined) {
    where.push('key > ?');
    args.push(o.after);
  }
  const sql = `SELECT * FROM flags ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY key LIMIT ?`;
  return (db.prepare(sql).all(...args, o.limit) as unknown as Row[]).map(rowToFlag);
}

/** Guarded update: returns false when the key is missing, archived or the version is stale. */
export function updateFlag(
  db: DatabaseSync,
  key: string,
  version: number,
  def: FlagDefinition,
  now: Date,
): boolean {
  const r = db
    .prepare(
      'UPDATE flags SET definition = ?, version = version + 1, updated_at = ? WHERE key = ? AND version = ? AND archived = 0',
    )
    .run(JSON.stringify(def), now.toISOString(), key, version);
  return Number(r.changes) > 0;
}

/** Archives or restores. A flag already in the target state is returned unchanged. */
export function setArchived(
  db: DatabaseSync,
  key: string,
  archived: boolean,
  now: Date,
): Flag | undefined {
  const ts = now.toISOString();
  db.prepare(
    'UPDATE flags SET archived = ?, archived_at = ?, version = version + 1, updated_at = ? WHERE key = ? AND archived = ?',
  ).run(archived ? 1 : 0, archived ? ts : null, ts, key, archived ? 0 : 1);
  return getFlag(db, key);
}

/**
 * Kills (`kill` given) or revives (`null`). Does nothing when the flag is archived or already in
 * the target state, so a caller can tell by comparing `version`. The reason is untrusted text.
 */
export function setKilled(
  db: DatabaseSync,
  key: string,
  kill: { reason: string; by: string } | null,
  now: Date,
): Flag | undefined {
  const ts = now.toISOString();
  if (kill) {
    db.prepare(
      'UPDATE flags SET killed = 1, killed_reason = ?, killed_at = ?, killed_by = ?, version = version + 1, updated_at = ? WHERE key = ? AND archived = 0 AND killed = 0',
    ).run(kill.reason, ts, kill.by, ts, key);
  } else {
    db.prepare(
      'UPDATE flags SET killed = 0, killed_reason = NULL, killed_at = NULL, killed_by = NULL, version = version + 1, updated_at = ? WHERE key = ? AND archived = 0 AND killed = 1',
    ).run(ts, key);
  }
  return getFlag(db, key);
}

/** Enables or disables. Does nothing when the flag is archived or already in the target state. */
export function setEnabled(
  db: DatabaseSync,
  key: string,
  enabled: boolean,
  now: Date,
): Flag | undefined {
  const v = enabled ? 1 : 0;
  db.prepare(
    'UPDATE flags SET enabled = ?, version = version + 1, updated_at = ? WHERE key = ? AND archived = 0 AND enabled <> ?',
  ).run(v, now.toISOString(), key, v);
  return getFlag(db, key);
}
