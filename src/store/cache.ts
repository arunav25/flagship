import type { DatabaseSync } from 'node:sqlite';
import type { FastifyBaseLogger } from 'fastify';
import { getFlag, listFlags, type Flag } from './flags.js';

/** Non-archived flag definitions by key. Evaluation reads only this, never the database. */
export class FlagCache {
  private readonly flags = new Map<string, Flag>();

  constructor(
    flags: Iterable<Flag>,
    private readonly getOne: (key: string) => Flag | undefined,
    private readonly onError: (key: string, err: unknown) => void,
  ) {
    for (const f of flags) this.flags.set(f.key, f);
  }

  get(key: string): Flag | undefined {
    return this.flags.get(key);
  }

  /** All cached flags, sorted by key. */
  all(): Flag[] {
    return [...this.flags.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  /**
   * Re-reads one key. A missing or archived flag leaves the cache. A read failure drops the key
   * and reports it, so a stale definition is never served.
   */
  refresh(key: string): void {
    try {
      const f = this.getOne(key);
      if (f && !f.archived) this.flags.set(key, f);
      else this.flags.delete(key);
    } catch (err) {
      this.flags.delete(key);
      this.onError(key, err);
    }
  }
}

/** Throws on failure, so a broken load fails the boot instead of serving an empty cache. */
export function loadCache(db: DatabaseSync, log: FastifyBaseLogger): FlagCache {
  return new FlagCache(
    listFlags(db, { includeArchived: false, limit: -1 }),
    (key) => getFlag(db, key),
    (key, err) => log.error({ err, flagKey: key }, 'flag cache refresh failed; key dropped'),
  );
}
