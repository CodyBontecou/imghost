// Minimal D1Database adapter over node:sqlite so tests can run the repo's real SQL and migrations.
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MIGRATIONS_DIR = join(__dirname, '..', '..', 'migrations');

class Stmt {
  private params: unknown[] = [];
  constructor(private sqlite: DatabaseSync, readonly sql: string) {}
  bind(...params: unknown[]) {
    this.params = params.map((p) => (p === undefined ? null : p));
    return this;
  }
  execRun() {
    const r = this.sqlite.prepare(this.sql).run(...(this.params as never[]));
    return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) }, results: [] };
  }
  async run() { return this.execRun(); }
  async first<T>() {
    return ((this.sqlite.prepare(this.sql).get(...(this.params as never[])) as T) ?? null);
  }
  async all<T>() {
    const results = this.sqlite.prepare(this.sql).all(...(this.params as never[])) as T[];
    return { success: true, results, meta: {} };
  }
}

export function createSqliteD1(): { d1: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  const d1 = {
    prepare: (sql: string) => new Stmt(sqlite, sql),
    // D1 batches are atomic: roll everything back if any statement fails.
    async batch(stmts: Stmt[]) {
      sqlite.exec('BEGIN');
      try {
        const out = stmts.map((s) => s.execRun());
        sqlite.exec('COMMIT');
        return out;
      } catch (e) {
        sqlite.exec('ROLLBACK');
        throw e;
      }
    },
    async exec(sql: string) { sqlite.exec(sql); return { count: 1, duration: 0 }; },
  } as unknown as D1Database;
  return { d1, sqlite };
}

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
}

export function applyMigrations(sqlite: DatabaseSync, filter: (name: string) => boolean = () => true): void {
  for (const f of migrationFiles().filter(filter)) {
    try {
      sqlite.exec(readFileSync(join(MIGRATIONS_DIR, f), 'utf8'));
    } catch (e) {
      // 0004 predates the schema fixed up in 0011 and errors on a from-scratch database; 0020 alters a
      // table from it. Both are unrelated to subscriptions. Any other migration failing is a real error.
      if (!/^00(04|20)_/.test(f)) throw e;
    }
  }
}
