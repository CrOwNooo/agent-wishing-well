// 认领闸门（原 workspace/scripts/ww-claim.sh）搬进 CLI 后的行为测试。
// 为什么必须有这一组：闸门失效不会报错，只会让「同一件事做两遍」静默复发 ——
// 2026-12-01/12-02 已经因为载体绕过闸门出过两次事故，所以判据要用测试钉住。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkClaim, DEFAULT_PENDING_MINUTES, DEFAULT_STALE_MINUTES, writeClaim } from "../src/store/claims.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ww-claim-"));
}

const NOW = 1_800_000_000; // 固定秒，避免依赖真实时钟
const OPTS = { staleMinutes: DEFAULT_STALE_MINUTES, pendingMinutes: DEFAULT_PENDING_MINUTES, nowSeconds: NOW };

test("C1 没有认领文件、也没有在场标记 → FREE（可干）", () => {
  const dir = tempDir();
  try {
    const v = checkClaim(dir, "WW-AAA", OPTS);
    assert.equal(v.state, "FREE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C2 认领新鲜 → BUSY（别人在干，必须让位）", () => {
  const dir = tempDir();
  try {
    writeClaim(dir, { wishId: "WW-BBB", owner: "许愿池·干活", note: "正在取数", ref: "pid 123", ts: NOW - 60 });
    const v = checkClaim(dir, "WW-BBB", OPTS);
    assert.equal(v.state, "BUSY");
    assert.ok(v.detail.indexOf("许愿池·干活") !== -1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C3 认领超过 STALE 分钟 → STALE（可接手）", () => {
  const dir = tempDir();
  try {
    writeClaim(dir, { wishId: "WW-CCC", owner: "许愿池·干活", note: "做一半", ref: "", ts: NOW - (DEFAULT_STALE_MINUTES + 10) * 60 });
    const v = checkClaim(dir, "WW-CCC", OPTS);
    assert.equal(v.state, "STALE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C4 备注以 DONE 开头 → 永远 FREE（做完了，谁都不许再做）", () => {
  const dir = tempDir();
  try {
    // 即使刚写完（远没到 STALE），DONE 也必须立刻放行且不许被接手重做
    writeClaim(dir, { wishId: "WW-DDD", owner: "许愿池·干活(已交付)", note: "DONE 已交付，勿重复", ref: "om_x", ts: NOW });
    const v = checkClaim(dir, "WW-DDD", OPTS);
    assert.equal(v.state, "FREE");
    assert.ok(v.detail.indexOf("已完成") !== -1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C5 没有认领、但有新鲜的在场标记 → BUSY（交互会话可能已在做）", () => {
  const dir = tempDir();
  try {
    // 2026-12-04 那次：交互会话被 @ 后当场开工，它不写 claim，只由 hook 落一个 pending 标记
    mkdirSync(join(dir, "pending"), { recursive: true });
    writeFileSync(
      join(dir, "pending", "WW-EEE.json"),
      JSON.stringify({ wishId: "WW-EEE", messageId: "om_x", content: "帮我看下毛利率", ts: NOW - 5 * 60 }),
      "utf8",
    );
    const v = checkClaim(dir, "WW-EEE", OPTS);
    assert.equal(v.state, "BUSY");
    assert.ok(v.detail.indexOf("交互会话在场") !== -1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C6 在场标记已过期 → FREE（不能让一次误触永久占位）", () => {
  const dir = tempDir();
  try {
    mkdirSync(join(dir, "pending"), { recursive: true });
    writeFileSync(
      join(dir, "pending", "WW-FFF.json"),
      JSON.stringify({ wishId: "WW-FFF", content: "旧消息", ts: NOW - (DEFAULT_PENDING_MINUTES + 5) * 60 }),
      "utf8",
    );
    assert.equal(checkClaim(dir, "WW-FFF", OPTS).state, "FREE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C7 已有 DONE 认领时，在场标记不能把结论翻回 BUSY（以账本为准）", () => {
  const dir = tempDir();
  try {
    writeClaim(dir, { wishId: "WW-GGG", owner: "干活", note: "DONE 已交付", ref: "", ts: NOW - 3600 });
    mkdirSync(join(dir, "pending"), { recursive: true });
    writeFileSync(join(dir, "pending", "WW-GGG.json"), JSON.stringify({ wishId: "WW-GGG", ts: NOW }), "utf8");
    assert.equal(checkClaim(dir, "WW-GGG", OPTS).state, "FREE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("C8 坏 JSON 不能让闸门永久卡死（当作不存在，放行）", () => {
  const dir = tempDir();
  try {
    mkdirSync(join(dir, "claims"), { recursive: true });
    writeFileSync(join(dir, "claims", "WW-HHH.json"), "{半截", "utf8");
    assert.equal(checkClaim(dir, "WW-HHH", OPTS).state, "FREE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
