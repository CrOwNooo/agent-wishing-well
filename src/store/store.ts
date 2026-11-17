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
  close(): void;
}

const CREATE_WISHES = "CREATE TABLE IF NOT EXISTS wishes (id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL, blob TEXT NOT NULL)";
const CREATE_META = "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)";

export function openStore(dataDir: string): Store {
  const db = new DatabaseSync(join(dataDir, "wishing-well.sqlite"));
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(CREATE_WISHES);
  db.exec(CREATE_META);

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
      db.exec("BEGIN");
      try {
        for (const r of records) upsertStmt.run(r.id, r.state, r.updatedAt, r.blob);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },

    getMeta(key: string): string | undefined {
      const row = getMetaStmt.get(key);
      if (row === undefined) return undefined;
      return String(row["value"]);
    },

    setMeta(key: string, value: string): void {
      setMetaStmt.run(key, value);
    },

    close(): void {
      db.close();
    },
  };
}
