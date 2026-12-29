import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';

export type SqlRow = Record<string, unknown>;

export interface SwarmDbOptions {
  dbPath: string; // ':memory:' or filesystem path
  busyTimeoutMs?: number;
}

/**
 * Thin zero-native-dependency SQLite adapter over Node 22+/26 built-in `node:sqlite`.
 * Enforces WAL mode, busy_timeout=5000, foreign_keys=ON, and nested-safe BEGIN IMMEDIATE transactions.
 */
export class SwarmDb {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private txDepth = 0;

  constructor(options: SwarmDbOptions) {
    this.dbPath = options.dbPath;
    if (options.dbPath !== ':memory:') {
      mkdirSync(dirname(options.dbPath), { recursive: true });
    }

    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    this.db = new DatabaseSync(options.dbPath, {
      enableForeignKeyConstraints: true,
      timeout: busyTimeoutMs,
    });

    this.db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (options.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }

    this.applySchema();
    this.applyMigrations();
  }

  private applySchema(): void {
    const schemaPath = fileURLToPath(new URL('./schema.sql', import.meta.url));
    const sql = readFileSync(schemaPath, 'utf8');
    this.db.exec(sql);
  }

  private applyMigrations(): void {
    // 1. Safe additive column migrations for pre-v2 databases
    const sessionCols = new Set(
      this.all<{ name: string }>('PRAGMA table_info(sessions);').map((c) => c.name),
    );
    if (!sessionCols.has('capabilities_json')) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN capabilities_json TEXT NOT NULL DEFAULT '[]';`);
    }

    const claimCols = new Set(
      this.all<{ name: string }>('PRAGMA table_info(claims);').map((c) => c.name),
    );
    if (!claimCols.has('handover_note')) {
      this.db.exec(`ALTER TABLE claims ADD COLUMN handover_note TEXT;`);
    }

    // 2. Widen CHECK constraints on pre-v2 `claims` and `directives` tables when needed
    const claimsTable = this.get<{ sql: string }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'claims'`,
    );
    if (claimsTable?.sql && !claimsTable.sql.includes('REFUSED_BY_FILTER')) {
      this.db.exec('PRAGMA foreign_keys = OFF;');
      try {
        this.inImmediateTransaction(() => {
          this.db.exec(`
            CREATE TABLE claims_v2_mig (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
              item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
              scope_key TEXT NOT NULL,
              mode TEXT NOT NULL DEFAULT 'EXCLUSIVE' CHECK (mode IN ('EXCLUSIVE', 'RACE_LOTTERY')),
              session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
              member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
              member_name TEXT NOT NULL,
              resource_lease_id TEXT REFERENCES resource_leases(id) ON DELETE SET NULL,
              status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RELEASED', 'EXPIRED', 'REVOKED')),
              outcome TEXT CHECK (outcome IN ('DONE', 'PARKED', 'DEAD_END', 'REFUSED_BY_FILTER')),
              exact_blocker TEXT,
              handover_note TEXT,
              ttl_sec INTEGER NOT NULL DEFAULT 300,
              expires_at TEXT NOT NULL,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL,
              released_at TEXT
            );
            INSERT INTO claims_v2_mig (
              id, project_id, item_id, scope_key, mode, session_id, member_id, member_name,
              resource_lease_id, status, outcome, exact_blocker, handover_note, ttl_sec,
              expires_at, created_at, updated_at, released_at
            )
            SELECT
              id, project_id, item_id, scope_key, mode, session_id, member_id, member_name,
              resource_lease_id, status, outcome, exact_blocker, handover_note, ttl_sec,
              expires_at, created_at, updated_at, released_at
            FROM claims;
            DROP TABLE claims;
            ALTER TABLE claims_v2_mig RENAME TO claims;
            CREATE INDEX IF NOT EXISTS idx_claims_item_scope ON claims (item_id, scope_key, status);
            CREATE INDEX IF NOT EXISTS idx_claims_session ON claims (session_id, status);
          `);
        });
      } finally {
        this.db.exec('PRAGMA foreign_keys = ON;');
      }
    }

    const directivesTable = this.get<{ sql: string }>(
      `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'directives'`,
    );
    if (directivesTable?.sql && !directivesTable.sql.includes('HANDOVER_SOON')) {
      this.db.exec('PRAGMA foreign_keys = OFF;');
      try {
        this.inImmediateTransaction(() => {
          this.db.exec(`
            CREATE TABLE directives_v2_mig (
              id TEXT PRIMARY KEY,
              project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
              item_id TEXT REFERENCES work_items(id) ON DELETE CASCADE,
              target_session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
              kind TEXT NOT NULL CHECK (kind IN ('CONTINUE', 'HANDOVER_SOON', 'STEER', 'PIVOT', 'PAUSE', 'STOP_IMMEDIATELY', 'DUMP_STATE_AND_STOP')),
              reason TEXT NOT NULL DEFAULT '',
              issued_by TEXT NOT NULL DEFAULT 'system',
              status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'DELIVERED', 'ACKED', 'EXPIRED')),
              metadata_json TEXT NOT NULL DEFAULT '{}',
              created_at TEXT NOT NULL,
              delivered_at TEXT,
              acked_at TEXT
            );
            INSERT INTO directives_v2_mig (
              id, project_id, item_id, target_session_id, kind, reason, issued_by,
              status, metadata_json, created_at, delivered_at, acked_at
            )
            SELECT
              id, project_id, item_id, target_session_id, kind, reason, issued_by,
              status, metadata_json, created_at, delivered_at, acked_at
            FROM directives;
            DROP TABLE directives;
            ALTER TABLE directives_v2_mig RENAME TO directives;
            CREATE INDEX IF NOT EXISTS idx_directives_target ON directives (project_id, item_id, target_session_id, status);
          `);
        });
      } finally {
        this.db.exec('PRAGMA foreign_keys = ON;');
      }
    }
  }

  /**
   * Produces a hot, WAL-safe atomic SQLite snapshot at `destDbPath` using `VACUUM INTO`.
   */
  vacuumInto(destDbPath: string): void {
    mkdirSync(dirname(destDbPath), { recursive: true });
    this.db.prepare('VACUUM INTO ?').run(destDbPath);
  }

  prepare(sql: string): StatementSync {
    return this.db.prepare(sql);
  }

  run(sql: string, ...params: SQLInputValue[]): { changes: number; lastInsertRowid: number } {
    const res = this.db.prepare(sql).run(...params);
    return {
      changes: Number(res.changes),
      lastInsertRowid: Number(res.lastInsertRowid),
    };
  }

  get<T extends SqlRow = SqlRow>(sql: string, ...params: SQLInputValue[]): T | undefined {
    const row = this.db.prepare(sql).get(...params);
    return row ? (Object.assign({}, row) as T) : undefined;
  }

  all<T extends SqlRow = SqlRow>(sql: string, ...params: SQLInputValue[]): T[] {
    const rows = this.db.prepare(sql).all(...params);
    return rows.map((r) => Object.assign({}, r) as T);
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  /**
   * Executes `fn` atomically inside SQLite `BEGIN IMMEDIATE` (or a nested `SAVEPOINT` if already
   * inside a transaction), guaranteeing serialized write locks for atomic CAS operations.
   */
  inImmediateTransaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `sp_asw_${this.txDepth}`;
      this.txDepth++;
      this.db.exec(`SAVEPOINT ${sp};`);
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        this.txDepth--;
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
          this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        } finally {
          this.txDepth--;
        }
        throw err;
      }
    }

    this.txDepth = 1;
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      this.txDepth = 0;
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } finally {
        this.txDepth = 0;
      }
      throw err;
    }
  }

  getJournalMode(): string {
    const row = this.get<{ journal_mode: string }>('PRAGMA journal_mode;');
    return row?.journal_mode ?? 'unknown';
  }

  close(): void {
    this.db.close();
  }
}
