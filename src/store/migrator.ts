// 版本化迁移器：升级只替换代码，数据留在原处按版本逐级前进，任一步失败即整体中止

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

export function migrate(store: Store): { from: number; to: number; applied: number[] } {
  const from = currentVersion(store);
  const applied: number[] = [];
  const ordered = MIGRATIONS.slice().sort((a, b) => a.version - b.version);
  for (const m of ordered) {
    if (m.version <= from) continue;
    m.up(store);
    store.setMeta(VERSION_KEY, String(m.version));
    applied.push(m.version);
  }
  return { from: from, to: currentVersion(store), applied: applied };
}
