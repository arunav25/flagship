import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate, migrations, openDatabase, type Migration } from '../src/store/db.js';

const pragma = (db: ReturnType<typeof openDatabase>, name: string) =>
  Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];

const fake: Migration[] = [
  { name: 'a', up: (db) => db.exec('CREATE TABLE a (id INTEGER PRIMARY KEY)') },
  { name: 'b', up: (db) => db.exec('CREATE TABLE b (id INTEGER PRIMARY KEY, a_id INTEGER REFERENCES a(id))') },
];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('openDatabase', () => {
  it('enables foreign keys', () => {
    const db = openDatabase(':memory:');
    expect(pragma(db, 'foreign_keys')).toBe(1);
    db.close();
  });

  it('creates parent directories and enables WAL for files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flagship-'));
    dirs.push(dir);
    const db = openDatabase(join(dir, 'nested', 'x.db'));
    expect(pragma(db, 'journal_mode')).toBe('wal');
    db.close();
  });
});

describe('migrate', () => {
  it('is idempotent with the empty production list', () => {
    const db = openDatabase(':memory:');
    expect(migrations).toHaveLength(0);
    expect(migrate(db)).toBe(0);
    expect(migrate(db)).toBe(0);
    db.close();
  });

  it('applies an injected list once', () => {
    const db = openDatabase(':memory:');
    let runs = 0;
    const counted = fake.map((m) => ({ ...m, up: (d: typeof db) => (runs++, m.up(d)) }));
    expect(migrate(db, counted)).toBe(2);
    expect(migrate(db, counted)).toBe(2);
    expect(runs).toBe(2);
    db.close();
  });

  it('applies only pending migrations', () => {
    const db = openDatabase(':memory:');
    migrate(db, fake.slice(0, 1));
    expect(migrate(db, fake)).toBe(2);
    db.close();
  });

  it('rolls back a failing migration', () => {
    const db = openDatabase(':memory:');
    const bad: Migration = {
      name: 'bad',
      up: (d) => {
        d.exec('CREATE TABLE t (id INTEGER)');
        throw new Error('boom');
      },
    };
    expect(() => migrate(db, [fake[0] as Migration, bad])).toThrow('boom');
    expect(pragma(db, 'user_version')).toBe(1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='t'").get()).toBeUndefined();
    db.close();
  });

  it('refuses a database newer than the known list', () => {
    const db = openDatabase(':memory:');
    migrate(db, fake);
    expect(() => migrate(db, [])).toThrow(/newer/);
    db.close();
  });
});
