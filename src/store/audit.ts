import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { AppError } from '../errors.js';
import type { Flag, Json } from './flags.js';

export const AUDIT_ACTIONS = [
  'create', 'update', 'archive', 'restore', 'enable', 'disable', 'kill', 'revive',
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export interface AuditEvent {
  id: number;
  flagKey: string;
  action: AuditAction;
  actor: string;
  reason: string | null;
  before: Flag | null;
  after: Flag;
  version: number;
  createdAt: string;
  diff: Record<string, { from: Json | null; to: Json | null }>;
}

export interface AuditFilter {
  flagKey?: string;
  actor?: string;
  action?: AuditAction;
  from?: string;
  to?: string;
}

interface Row {
  id: number;
  flag_key: string;
  action: AuditAction;
  actor: string;
  reason: string | null;
  before: string | null;
  after: string;
  version: number;
  created_at: string;
}

export const encodeCursor = (id: number): string => Buffer.from(String(id)).toString('base64url');

export function decodeCursor(c: string): number {
  const text = /^[A-Za-z0-9_-]+$/.test(c) ? Buffer.from(c, 'base64url').toString('utf8') : '';
  if (!/^\d{1,15}$/.test(text)) {
    throw new AppError(400, 'validation_error', 'Invalid request', [{ path: 'cursor', message: 'Invalid cursor' }]);
  }
  return Number(text);
}

export const iso = z.iso.datetime({ offset: true }).transform((v) => new Date(v).toISOString());

/** Shared by both read routes. */
export const pageQuery = z.object({
  limit: z
    .string()
    .regex(/^\d+$/, 'must be an integer')
    .transform(Number)
    .pipe(z.number().int().min(1).max(200))
    .default(50),
  cursor: z.string().max(256).optional(),
});

export const auditQuery = pageQuery
  .extend({
    actor: z.string().min(1).max(128).optional(),
    action: z.enum(AUDIT_ACTIONS).optional(),
    from: iso.optional(),
    to: iso.optional(),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { path: ['from'], message: 'Must not be after to' });

/** Changed top-level fields only; ignores version and updatedAt. No `before` means every field is new. */
export function diffOf(before: Flag | null, after: Flag): AuditEvent['diff'] {
  const out: AuditEvent['diff'] = {};
  for (const [k, to] of Object.entries(after) as [keyof Flag, Json][]) {
    if (k === 'version' || k === 'updatedAt') continue;
    const from = before ? ((before[k] ?? null) as Json) : null;
    if (JSON.stringify(from) !== JSON.stringify(to)) out[k] = { from, to };
  }
  return out;
}

export function recordEvent(
  db: DatabaseSync,
  e: { action: AuditAction; actor: string; reason: string | null; before: Flag | null; after: Flag; now: Date },
): void {
  db.prepare(
    'INSERT INTO audit_events (flag_key, action, actor, reason, before, after, version, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    e.after.key, e.action, e.actor, e.reason,
    e.before && JSON.stringify(e.before), JSON.stringify(e.after), e.after.version, e.now.toISOString(),
  );
}

/** Newest first. `limit` rows with `id < beforeId` that match every given filter. */
export function listEvents(db: DatabaseSync, f: AuditFilter, limit: number, beforeId?: number): AuditEvent[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  const add = (sql: string, v: string | number | undefined): void => {
    if (v === undefined) return;
    where.push(sql);
    args.push(v);
  };
  add('flag_key = ?', f.flagKey);
  add('actor = ?', f.actor);
  add('action = ?', f.action);
  add('created_at >= ?', f.from);
  add('created_at < ?', f.to);
  add('id < ?', beforeId);
  const sql = `SELECT * FROM audit_events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
  return (db.prepare(sql).all(...args, limit) as unknown as Row[]).map((r) => {
    const before = r.before ? (JSON.parse(r.before) as Flag) : null;
    const after = JSON.parse(r.after) as Flag;
    return {
      id: r.id, flagKey: r.flag_key, action: r.action, actor: r.actor, reason: r.reason,
      before, after, version: r.version, createdAt: r.created_at, diff: diffOf(before, after),
    };
  });
}

/** Builds the `{items, nextCursor}` page from a `limit + 1` fetch. */
export function toPage(rows: AuditEvent[], limit: number): { items: AuditEvent[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items, nextCursor: rows.length > limit && last ? encodeCursor(last.id) : null };
}
