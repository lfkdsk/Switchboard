// The real schema on in-memory SQLite, behind the async D1 surface src/ uses.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export class SqliteD1 {
  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.db.exec(readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8'));
  }
  /** Hold the next two reads matching `sql` until both have been issued, so two
   *  concurrent requests really do both see the state from before either wrote. */
  race(sql) {
    const waiting = [];
    this.gate = (text) => {
      if (!sql.test(text)) return null;
      return new Promise((resolve) => {
        waiting.push(resolve);
        if (waiting.length === 2) { this.gate = null; waiting.forEach((go) => go()); }
      });
    };
  }
  prepare(sql) {
    const stmt = this.db.prepare(sql);
    let args = [];
    return {
      bind(...values) { args = values; return this; },
      first: async () => {
        const row = stmt.get(...args) || null;
        await this.gate?.(sql);
        return row;
      },
      async all() { return { results: stmt.all(...args) }; },
      run() { return { meta: { changes: Number(stmt.run(...args).changes) } }; },
    };
  }
  async batch(statements) {
    this.db.exec('BEGIN');
    try { const result = statements.map((s) => s.run()); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  row(sql, ...args) { return this.db.prepare(sql).get(...args); }
  exec(sql, ...args) { return this.db.prepare(sql).run(...args); }
}
