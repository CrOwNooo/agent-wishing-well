/**
 * 本地存储 — 执行控制的唯一事务权威（specs 02 §3、D-04）。
 * 使用 node:sqlite（Node 24 原生），WAL 模式 + 一致性快照备份（U-11 已解决）。
 */
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MIGRATIONS } from "../../migrations/migrations.ts";

export interface StoreOptions { dbPath: string; backupDir?: string; }

export class Store {
  readonly db: DatabaseSync;
  private txDepth = 0;
  private readonly backupDir: string | undefined;

  constructor(opts: StoreOptions) {
    const path = resolve(opts.dbPath);
    mkdirSync(dirname(path), { recursive: true });
    this.backupDir = opts.backupDir ? resolve(opts.backupDir) : undefined;
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = NORMAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
    const applied = new Set(
      (this.db.prepare("SELECT version FROM schema_migrations").all() as Array<{version:number}>)
        .map(r => r.version));
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      this.transaction(() => {
        this.db.exec(m.sql);
        this.db.prepare("INSERT INTO schema_migrations(version,name,applied_at) VALUES (?,?,?)")
          .run(m.version, m.name, nowIso());
      });
    }
  }

  /** 单层事务；嵌套时复用外层（避免 SQLite 不支持嵌套 BEGIN）。 */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) { this.txDepth++; try { return fn(); } finally { this.txDepth--; } }
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth = 1;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* 已回滚 */ }
      throw err;
    } finally { this.txDepth = 0; }
  }

  /** 一致性快照备份：WAL 模式下不可直接拷贝活动库文件（05 §9）。 */
  backup(): string {
    if (!this.backupDir) throw new Error("backupDir 未配置");
    mkdirSync(this.backupDir, { recursive: true });
    const stamp = nowIso().replace(/[:.]/g, "-");
    const target = join(this.backupDir, `aim-${stamp}.sqlite`);
    if (existsSync(target)) throw new Error(`备份目标已存在: ${target}`);
    this.db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
    return target;
  }

  close(): void { this.db.close(); }
}

export function nowIso(): string { return new Date().toISOString(); }

export function ulid(prefix: string): string {
  // 时间有序 + 随机后缀：既是稳定排序键也避免碰撞
  const t = Date.now().toString(36).padStart(9, "0");
  const r = Math.random().toString(36).slice(2, 10).padEnd(8, "0");
  return `${prefix}_${t}${r}`;
}
