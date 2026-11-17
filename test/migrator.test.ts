// 迁移器验收套件：证明「每个迁移各自成一个事务」不是注释里的空话。
// 期望版本号一律从 MIGRATIONS 推导，不手抄数字。
import { deepStrictEqual, strictEqual, throws } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MIGRATIONS, currentVersion, migrate, migrateWith } from "../src/store/migrator.ts";
import type { Migration } from "../src/store/migrator.ts";
import { openStore } from "../src/store/store.ts";
import type { WishRecord } from "../src/store/store.ts";

// meta 里的版本号键名（migrator.ts 未导出，这里按落盘约定复写）
const VERSION_KEY = "schema_version";

function versionList(): number[] {
  const out: number[] = [];
  for (const m of MIGRATIONS) {
    out.push(m.version);
  }
  out.sort((a, b) => a - b);
  return out;
}

function maxVersion(): number {
  let max = 0;
  for (const m of MIGRATIONS) {
    if (m.version > max) max = m.version;
  }
  return max;
}

function makeDir(): string {
  return mkdtempSync(join(tmpdir(), "ww-migrator-"));
}

function sortById(records: WishRecord[]): WishRecord[] {
  return records.slice().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// 可辨认的长字符串：任何字段被截断或改写都会在 deepStrictEqual 里暴露
function sampleWishes(): WishRecord[] {
  return [
    { id: "wish-0001-alpha", state: "open", updatedAt: "2026-11-17T09:00:00.000Z", blob: "alpha-blob-原文-0123456789-abcdefghij" },
    { id: "wish-0002-beta", state: "admitted", updatedAt: "2026-11-17T09:00:01.000Z", blob: "beta-blob-原文-0123456789-abcdefghij" },
    { id: "wish-0003-gamma", state: "done", updatedAt: "2026-11-17T09:00:02.000Z", blob: "gamma-blob-原文-0123456789-abcdefghij" },
  ];
}

test("T1 失败的迁移不留下半步状态", () => {
  const dir = makeDir();
  const store = openStore(dir);
  try {
    const wishes = sampleWishes();
    store.saveAll(wishes);
    store.setMeta("note", "keep-me");
    const before = currentVersion(store);
    strictEqual(before, 0);

    // 同一个事务里先写标记再抛错：标记必须随事务一起回滚
    const boom: Migration = {
      version: 1,
      description: "先写标记再抛错",
      up: (s): void => {
        s.setMeta("t1_marker", "1");
        throw new Error("boom");
      },
    };

    throws(() => migrateWith(store, [boom]), /boom/);

    // 版本号停在抛错前的值，且这一版的副作用整体不见
    strictEqual(currentVersion(store), before);
    strictEqual(store.getMeta("t1_marker"), undefined);
    strictEqual(store.getMeta("note"), "keep-me");
    deepStrictEqual(sortById(store.loadAll()), sortById(wishes));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T2 修好后能接着跑完（可恢复）", () => {
  const dir = makeDir();
  const store = openStore(dir);
  try {
    const wishes = sampleWishes();
    store.saveAll(wishes);

    const broken: Migration = {
      version: 1,
      description: "会抛错的版本 1",
      up: (s): void => {
        s.setMeta("t2_marker", "1");
        throw new Error("boom");
      },
    };
    throws(() => migrateWith(store, [broken]), /boom/);
    strictEqual(currentVersion(store), 0);
    strictEqual(store.getMeta("t2_marker"), undefined);

    // 同一个库里换成修好的迁移表，继续从 0 往上跑
    const fixed: Migration[] = [
      {
        version: 1,
        description: "修好的版本 1",
        up: (s): void => {
          s.setMeta("t2_marker", "1");
        },
      },
      {
        version: 2,
        description: "版本 2",
        up: (s): void => {
          s.setMeta("t2_second", "1");
        },
      },
    ];

    const first = migrateWith(store, fixed);
    deepStrictEqual(first, { from: 0, to: 2, applied: [1, 2] });
    strictEqual(store.getMeta("t2_marker"), "1");
    strictEqual(store.getMeta("t2_second"), "1");
    deepStrictEqual(sortById(store.loadAll()), sortById(wishes));

    // 已成功的前置迁移不再被重复计入 applied
    const second = migrateWith(store, fixed);
    deepStrictEqual(second, { from: 2, to: 2, applied: [] });
    strictEqual(store.getMeta("t2_second"), "1");
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T3 真实升级不丢数据", () => {
  const dir = makeDir();
  const store = openStore(dir);
  try {
    const wishes = sampleWishes();
    store.saveAll(wishes);
    store.setMeta("k", "v");

    const result = migrate(store);
    const expected = versionList();
    strictEqual(result.from, 0);
    strictEqual(result.to, maxVersion());
    deepStrictEqual(result.applied, expected);
    strictEqual(result.applied.length > 0, true);

    // 逐字段一比：整数组比较，顺序先归一
    deepStrictEqual(sortById(store.loadAll()), sortById(wishes));
    strictEqual(store.getMeta("k"), "v");
    strictEqual(store.getMeta(VERSION_KEY), String(maxVersion()));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T4 坏掉的版本号不炸", () => {
  const dir = makeDir();
  const store = openStore(dir);
  try {
    store.setMeta(VERSION_KEY, "abc");
    strictEqual(currentVersion(store), 0);

    // 版本号无法解析时按 0 处理，基线重跑一遍不算错
    const result = migrate(store);
    deepStrictEqual(result, { from: 0, to: maxVersion(), applied: versionList() });
    strictEqual(store.getMeta(VERSION_KEY), String(maxVersion()));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T5 迁移后库仍然合法（重开可读）", () => {
  const dir = makeDir();
  const wishes = sampleWishes();

  const store = openStore(dir);
  try {
    store.saveAll(wishes);
    migrate(store);
  } finally {
    store.close();
  }

  // 关掉再开：迁移之后落盘的库必须还能照常读出那 3 条
  const reopened = openStore(dir);
  try {
    const loaded = reopened.loadAll();
    strictEqual(loaded.length, wishes.length);
    deepStrictEqual(sortById(loaded), sortById(wishes));
    strictEqual(reopened.getMeta(VERSION_KEY), String(maxVersion()));
  } finally {
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// 取按 id 归一排序后的第一条：noUncheckedIndexedAccess 下索引结果是可选值，这里显式收窄。
function firstRecord(records: WishRecord[]): WishRecord {
  const head = sortById(records)[0];
  if (head === undefined) throw new Error("样例数据为空，取不到第一条");
  return head;
}

// 只改指定 id 那条的 blob，其余原样返回 —— 迁移里「loadAll -> 改写 -> saveAll」的最小形状。
function withRewrittenBlob(records: WishRecord[], id: string, blob: string): WishRecord[] {
  const out: WishRecord[] = [];
  for (const r of records) {
    if (r.id === id) out.push({ id: r.id, state: r.state, updatedAt: r.updatedAt, blob: blob });
    else out.push(r);
  }
  return out;
}

test("T6 up() 里调 saveAll：最自然的迁移写法必须真的跑通", () => {
  const dir = makeDir();
  const store = openStore(dir);
  try {
    const wishes = sampleWishes();
    store.saveAll(wishes);

    // 期望值从改动前的真实记录推导，不手抄
    const head = firstRecord(store.loadAll());
    const rewritten = head.blob + "-owner:someone";

    const natural: Migration = {
      version: 2,
      description: "给每条需求补一个 owner 字段",
      up: (s): void => {
        const all = s.loadAll();
        s.saveAll(withRewrittenBlob(all, head.id, rewritten));
      },
    };

    // 修好 depth 计数之前，这里会抛 "cannot start a transaction within a transaction"
    const result = migrateWith(store, [natural]);
    strictEqual(result.to, natural.version);
    strictEqual(result.applied.includes(natural.version), true);

    const after = sortById(store.loadAll());
    strictEqual(after.length, wishes.length);
    strictEqual(firstRecord(after).blob, rewritten);
    deepStrictEqual(after, withRewrittenBlob(sortById(wishes), head.id, rewritten));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T7 up() 里 saveAll 之后再抛错：连 saveAll 的写入也要一起回滚", () => {
  const dir = makeDir();
  const store = openStore(dir);
  try {
    const wishes = sampleWishes();
    store.saveAll(wishes);

    const before = currentVersion(store);
    strictEqual(before, 0);
    const original = sortById(store.loadAll());
    const head = firstRecord(original);
    const rewritten = head.blob + "-owner:someone";

    const boom: Migration = {
      version: 2,
      description: "先 saveAll 再抛错",
      up: (s): void => {
        const all = s.loadAll();
        s.saveAll(withRewrittenBlob(all, head.id, rewritten));
        throw new Error("boom2");
      },
    };

    throws(() => migrateWith(store, [boom]), /boom2/);

    // 版本号没往前走，且 saveAll 写进去的那条也回到原值 —— 整体回滚，不是只回滚半截
    strictEqual(currentVersion(store), before);
    const after = sortById(store.loadAll());
    strictEqual(firstRecord(after).blob, head.blob);
    deepStrictEqual(after, original);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
