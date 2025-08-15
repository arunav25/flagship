import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Evaluation } from '../evaluator.js';
import { iso } from './audit.js';
import { transaction } from './db.js';

const FLUSH_MS = 1000;
const FLUSH_AT = 500;
const DEDUPE_MS = 60 * 60 * 1000;
const MAX_DEDUPE = 100_000;

interface Row {
  flagKey: string;
  variant: string;
  unitHash: string;
  reason: string;
  flagVersion: number;
  createdAt: string;
}

/** Buffers exposures in memory and writes them in batches. Units are hashed before they are buffered. */
export class ExposureTracker {
  private buffer: Row[] = [];
  /** dedupe key -> first-seen ms */
  private seen = new Map<string, number>();
  private readonly timer: NodeJS.Timeout;
  private readonly insert;

  constructor(
    private readonly db: DatabaseSync,
    private readonly log: FastifyBaseLogger,
  ) {
    this.insert = db.prepare(
      `INSERT INTO exposures (flag_key, variant, unit_hash, reason, flag_version, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.timer = setInterval(() => this.flush(), FLUSH_MS);
    this.timer.unref();
  }

  record(e: Evaluation, unit: string): void {
    const now = Date.now();
    const unitHash = createHash('sha256').update(unit).digest('hex');
    const key = `${e.flagKey}\0${unitHash}\0${e.variant}`;
    const first = this.seen.get(key);
    if (first !== undefined && now - first < DEDUPE_MS) return;
    if (this.seen.size >= MAX_DEDUPE) this.sweep(now);
    if (this.seen.size < MAX_DEDUPE) this.seen.set(key, now);
    this.buffer.push({
      flagKey: e.flagKey,
      variant: e.variant,
      unitHash,
      reason: e.reason,
      flagVersion: e.version,
      createdAt: new Date(now).toISOString(),
    });
    if (this.buffer.length >= FLUSH_AT) this.flush();
  }

  /** Never throws. A failed batch is dropped so the buffer stays bounded. */
  flush(): void {
    this.sweep(Date.now());
    if (this.buffer.length === 0) return;
    const batch = this.buffer;
    this.buffer = [];
    try {
      transaction(this.db, () => {
        for (const r of batch) {
          this.insert.run(r.flagKey, r.variant, r.unitHash, r.reason, r.flagVersion, r.createdAt);
        }
      });
    } catch (err) {
      this.log.error({ err, count: batch.length }, 'exposure flush failed');
      for (const r of batch) this.seen.delete(`${r.flagKey}\0${r.unitHash}\0${r.variant}`);
    }
  }

  close(): void {
    clearInterval(this.timer);
    this.flush();
  }

  private sweep(now: number): void {
    for (const [k, t] of this.seen) if (now - t >= DEDUPE_MS) this.seen.delete(k);
  }
}

export const exposureQuery = z
  .object({ from: iso.optional(), to: iso.optional() })
  .refine((q) => !q.from || !q.to || q.from <= q.to, { path: ['from'], message: 'Must not be after to' });

export interface ExposureSummary {
  flagKey: string;
  from: string | null;
  to: string | null;
  total: number;
  uniqueUnits: number;
  variants: Record<string, number>;
  reasons: Record<string, number>;
}

/** `from` is inclusive, `to` exclusive. Reads only the database. */
export function summarize(db: DatabaseSync, flagKey: string, from?: string, to?: string): ExposureSummary {
  const where = 'flag_key = ? AND created_at >= ? AND created_at < ?';
  const args = [flagKey, from ?? '', to ?? '￿'];
  const groups = (col: 'variant' | 'reason'): Record<string, number> => {
    const rows = db
      .prepare(`SELECT ${col} AS k, COUNT(*) AS n FROM exposures WHERE ${where} GROUP BY ${col} ORDER BY ${col}`)
      .all(...args) as { k: string; n: number }[];
    return Object.fromEntries(rows.map((r) => [r.k, r.n]));
  };
  const t = db
    .prepare(`SELECT COUNT(*) AS total, COUNT(DISTINCT unit_hash) AS u FROM exposures WHERE ${where}`)
    .get(...args) as { total: number; u: number };
  return {
    flagKey,
    from: from ?? null,
    to: to ?? null,
    total: t.total,
    uniqueUnits: t.u,
    variants: groups('variant'),
    reasons: groups('reason'),
  };
}
