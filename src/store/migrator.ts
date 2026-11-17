// 版本化迁移器：升级只替换代码，数据留在原处按版本逐级前进。
// 每个迁移各自成一个事务：up 与版本号一起提交、或一起回滚。
// 失败的那一步整体回滚，已完成的前置步骤保留，版本号停在最后一个成功的迁移上 ——
// 修好出错的迁移后可以安全重跑。
//
// 为什么必须把版本号和 up 放进同一个事务：若 up 已生效而版本号没写，
// 下次启动会重跑这个迁移，非幂等的迁移（ALTER TABLE ADD COLUMN 之类）就此永久卡死。

import type { Store } from "./store.ts";

export interface Migration {
  version: number;
  description: string;
  up: (store: Store) => void;
}

const VERSION_KEY = "schema_version";

// 版本 1 是基线标记：wishes / meta 两张表由 openStore 建好，因此 up 为空
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    description: "基线：wishes 与 meta 表由 openStore 建立",
    up: (): void => {},
  },
];

export function currentVersion(store: Store): number {
  const raw = store.getMeta(VERSION_KEY);
  if (raw === undefined) return 0;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return 0;
  return n;
}

export function targetVersion(): number {
  let max = 0;
  for (const m of MIGRATIONS) {
    if (m.version > max) max = m.version;
  }
  return max;
}

export function migrateWith(store: Store, migrations: Migration[]): { from: number; to: number; applied: number[] } {
  const from = currentVersion(store);
  const applied: number[] = [];
  const ordered = migrations.slice().sort((a, b) => a.version - b.version);
  for (const m of ordered) {
    if (m.version <= from) continue;
    store.withTransaction(() => {
      m.up(store);
      store.setMeta(VERSION_KEY, String(m.version));
    });
    applied.push(m.version);
  }
  return { from: from, to: currentVersion(store), applied: applied };
}

// 生产路径：用本文件内置的迁移表。
export function migrate(store: Store): { from: number; to: number; applied: number[] } {
  return migrateWith(store, MIGRATIONS);
}
