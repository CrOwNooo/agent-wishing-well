// 存储层：本地 sqlite 是唯一真相源，飞书 Base 只是可读可写的副本通道

import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

export interface WishRecord {
  id: string;
  state: string;
  updatedAt: string;
  blob: string;
}

export interface Store {
  loadAll(): WishRecord[];
  saveAll(records: WishRecord[]): void;
  getMeta(key: string): string | undefined;
  setMeta(key: string, value: string): void;
  // 在同一个事务里跑 fn：fn 抛错则整体回滚，不留下半步状态。
  withTransaction<T>(fn: () => T): T;
  close(): void;
}

const CREATE_WISHES = "CREATE TABLE IF NOT EXISTS wishes (id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL, blob TEXT NOT NULL)";
const CREATE_META = "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)";

export function openStore(dataDir: string): Store {
  const db = new DatabaseSync(join(dataDir, "wishing-well.sqlite"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(CREATE_WISHES);
  db.exec(CREATE_META);

  // 事务深度：内层 withTransaction 并入外层，不再自己 BEGIN。
  let depth = 0;

  const loadAllStmt = db.prepare("SELECT id, state, updated_at, blob FROM wishes");
  const upsertStmt = db.prepare("INSERT INTO wishes (id, state, updated_at, blob) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at, blob = excluded.blob");
  const getMetaStmt = db.prepare("SELECT value FROM meta WHERE key = ?");
  const setMetaStmt = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");

  return {
    loadAll(): WishRecord[] {
      const out: WishRecord[] = [];
      for (const row of loadAllStmt.all()) {
        out.push({
          id: String(row["id"]),
          state: String(row["state"]),
          updatedAt: String(row["updated_at"]),
          blob: String(row["blob"]),
        });
      }
      return out;
    },

    saveAll(records: WishRecord[]): void {
      this.withTransaction(() => {
        for (const r of records) upsertStmt.run(r.id, r.state, r.updatedAt, r.blob);
      });
    },

    getMeta(key: string): string | undefined {
      const row = getMetaStmt.get(key);
      if (row === undefined) return undefined;
      return String(row["value"]);
    },

    setMeta(key: string, value: string): void {
      setMetaStmt.run(key, value);
    },

    withTransaction<T>(fn: () => T): T {
      // 内层调用并入外层事务：Store 只暴露 saveAll 这一个批量写接口，
      // 而迁移里最自然的写法就是 loadAll -> 改写 -> saveAll；
      // 内层若再 BEGIN 一次，node:sqlite 会抛 "cannot start a transaction within a transaction"。
      // 语义是有意的扁平化而非保存点：内层抛错会冒泡到外层、整体回滚；内层若自己把错误吞掉，外层仍会提交。
      if (depth > 0) return fn();
      depth = depth + 1;
      db.exec("BEGIN");
      try {
        const result = fn();
        db.exec("COMMIT");
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      } finally {
        depth = 0;
      }
    },

    close(): void {
      db.close();
    },
  };
}
