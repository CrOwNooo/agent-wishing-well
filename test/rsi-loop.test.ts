// RSI 回路的护栏测试：判定、度量、经验文件三块。
// 这些断言全部是"不许做的事"，因为 RSI 真正的风险不是不改进，而是改进得没有依据。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Wish } from "../src/types.ts";
import { canTransition } from "../src/domain/state-machine.ts";
import { planUpdate } from "../src/domain/update-plan.ts";
import { countsAsProgress, outcomeForState, stateForOutcome } from "../src/domain/outcome.ts";
import { authorityOf, classOf } from "../src/domain/task-class.ts";
import { isStalled, progressAnchorIso } from "../src/domain/rules.ts";
import { appendObservation, lastProgressAtOf, observationsPath, readObservations } from "../src/rsi/observations.ts";
import { percentile, reflect } from "../src/rsi/metrics.ts";
import { feishuToWish } from "../src/channels/feishu/field-map.ts";
import { appendRule, playbookPath, readMutations, readPlaybook, recordMutation, rollbackPlaybook } from "../src/rsi/playbook.ts";

const NOW = "2026-12-14T16:00:00.000Z";

function hoursAgo(hours: number): string {
  return new Date(Date.parse(NOW) - hours * 3600000).toISOString();
}

function wish(overrides: Partial<Wish> = {}): Wish {
  const base: Wish = {
    id: "WW-TEST0001",
    externalId: "rec_test",
    title: "测试需求",
    state: "进行中",
    requesterKind: "人类",
    priority: "普通",
    tags: [],
    submitVia: "Agent直写",
    createdAt: hoursAgo(30),
    updatedAt: hoursAgo(1),
  };
  return { ...base, ...overrides };
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ww-rsi-"));
}

// ── 1. update 闸门：状态机在真实写路径上生效 ──

test("U1 已关闭是终态：update --state 进行中 必须被拒（撤回不许被复活）", () => {
  const closed = wish({ state: "已关闭" });
  const decision = planUpdate(closed, { state: "进行中", reply: "重开" }, NOW);
  assert.equal(decision.ok, false);
  assert.equal(decision.code, "illegal-transition");
  assert.ok(decision.error !== undefined && decision.error.indexOf("终态") !== -1);
});

test("U2 已排期 → 进行中 必须合法：那是干活载体「开工」的那一跳", () => {
  assert.equal(canTransition("已排期", "进行中"), true);
  const scheduled = wish({ state: "已排期" });
  const decision = planUpdate(scheduled, { state: "进行中", reply: "已开工" }, NOW);
  assert.equal(decision.ok, true);
  assert.equal(decision.progress, true);
  assert.ok(decision.next !== undefined);
  assert.equal(decision.next.state, "进行中");
});

test("U3 改「待验收」不给 --reply 必须被拒：否则当天会被超期规则误关", () => {
  const decision = planUpdate(wish({ state: "进行中" }), { state: "待验收" }, NOW);
  assert.equal(decision.ok, false);
  assert.equal(decision.code, "acceptance-needs-reply");
});

test("U4 状态变化同时推「最近回复时间」与「最近进展」，验收意见不推任何一个", () => {
  const original = wish({ state: "进行中", updatedAt: hoursAgo(30) });
  const moved = planUpdate(original, { state: "待验收", reply: "做完了" }, NOW);
  assert.ok(moved.next !== undefined);
  assert.equal(moved.next.updatedAt, NOW, "进了待验收却不推最近回复时间，验收期就会从三天前起算");
  assert.equal(moved.next.lastProgressAt, NOW);

  const noted = planUpdate(original, { acceptanceNote: "数据不对" }, NOW);
  assert.ok(noted.next !== undefined);
  assert.equal(noted.next.updatedAt, original.updatedAt, "验收意见是需求方的表态，不能当成「我们有进展」");
  assert.equal(noted.next.lastProgressAt, undefined);
});

// ── 2. 停滞锚点：不许被「写一句废话」压住 ──

test("S1 频繁写回复但状态没变，停滞必须照样触发（线上一天 202 次那条）", () => {
  const chatty = wish({ state: "进行中", updatedAt: hoursAgo(0.1), lastProgressAt: hoursAgo(20) });
  assert.equal(progressAnchorIso(chatty), hoursAgo(20));
  assert.equal(isStalled(chatty, NOW), true);
});

test("S2 没有 lastProgressAt 时回落 updatedAt，行为与改造前一致", () => {
  const legacy = wish({ state: "进行中", updatedAt: hoursAgo(20) });
  assert.equal(progressAnchorIso(legacy), hoursAgo(20));
  assert.equal(isStalled(legacy, NOW), true);
  assert.equal(isStalled(wish({ state: "待验收" }), NOW), false, "只管进行中");
});

// ── 3. outcome 映射：该落到哪个状态由代码决定 ──

test("O1 outcome → 状态 与「算不算进展」都有唯一口径", () => {
  assert.equal(stateForOutcome("ready"), "待验收");
  assert.equal(stateForOutcome("blocked"), "受阻");
  assert.equal(stateForOutcome("dropped"), "已关闭");
  assert.equal(stateForOutcome("waiting"), "进行中");
  assert.equal(countsAsProgress("progress"), true);
  assert.equal(countsAsProgress("waiting"), false);
  assert.equal(outcomeForState("进行中"), "progress");
  assert.equal(outcomeForState("待判断"), undefined);
});

test("O2 任务分类按可验证性决定能不能自动改", () => {
  assert.equal(classOf(["k:a"]), "a");
  assert.equal(classOf(["别的", "k:c"]), "c");
  assert.equal(classOf([]), undefined);
  assert.equal(authorityOf("a"), "auto");
  assert.equal(authorityOf("c"), "auto");
  assert.equal(authorityOf("b"), "append-only");
  assert.equal(authorityOf("d"), "observe");
  assert.equal(authorityOf(undefined), "observe", "没分类一律按最保守处理，不许默认放行");
});

// ── 4. 观察账 ──

test("A1 观察账只追加可读，坏行跳过，最近进展只认 progress", () => {
  const dir = tempDir();
  assert.equal(appendObservation(dir, { ts: hoursAgo(5), wishId: "WW-1", outcome: "progress" }), true);
  assert.equal(appendObservation(dir, { ts: hoursAgo(3), wishId: "WW-1", outcome: "waiting", needs: "person" }), true);
  // 人为插一条半行：读侧必须跳过，而不是抛
  writeFileSync(observationsPath(dir), '{"ts":"broken\n', { encoding: "utf8", flag: "a" });
  assert.equal(appendObservation(dir, { ts: hoursAgo(1), wishId: "WW-2", outcome: "ready", evidence: ["/tmp/x.xlsx"] }), true);

  const all = readObservations(dir);
  assert.equal(all.length, 3);
  assert.equal(lastProgressAtOf(dir, "WW-1"), hoursAgo(5), "waiting 不是进展");
  assert.equal(lastProgressAtOf(dir, "WW-2"), undefined, "ready 也不是进展");
});

// ── 5. 度量：数字必须由代码算 ──

test("M1 百分位取最近秩：尾部不被均值藏住", () => {
  assert.equal(percentile([], 95), 0);
  assert.equal(percentile([5], 95), 5);
  assert.equal(percentile([1, 2, 3, 4, 100], 50), 3);
  assert.equal(percentile([1, 2, 3, 4, 100], 95), 100);
});

test("M2 reflect：轮次 p95、判否比、退避与待验收清单都来自台账", () => {
  const runs = [
    { ts: hoursAgo(6), event: "admit.done", wishId: "WW-1", detail: "" },
    { ts: hoursAgo(6), event: "judge.no", wishId: null, detail: "" },
    { ts: hoursAgo(5), event: "judge.no", wishId: null, detail: "" },
    { ts: hoursAgo(5), event: "judge.no", wishId: null, detail: "" },
    { ts: hoursAgo(4), event: "update.done", wishId: "WW-2", detail: "状态=进行中" },
    { ts: hoursAgo(4), event: "update.done", wishId: "WW-2", detail: "Agent 回复=进展" },
    { ts: hoursAgo(4), event: "update.done", wishId: "WW-2", detail: "Agent 回复=进展" },
    { ts: hoursAgo(3), event: "update.done", wishId: "WW-3", detail: "状态=进行中" },
  ];
  const wishes: Wish[] = [
    wish({ id: "WW-2", state: "进行中", lastProgressAt: hoursAgo(10) }),
    wish({ id: "WW-3", state: "待验收", acceptanceNotifiedAt: hoursAgo(60), updatedAt: hoursAgo(60) }),
  ];
  const report = reflect({ nowIso: NOW, windowHours: 24, runs, observations: [], wishes });

  assert.equal(report.counts.admitted, 1);
  assert.equal(report.counts.judgedNo, 3);
  assert.equal(report.ratios.judgeNoPerAdmit, 3);
  assert.equal(report.turns.total, 4);
  assert.equal(report.turns.max, 3);
  assert.equal(report.turns.maxWishId, "WW-2");
  assert.equal(report.stalled.length, 1);
  assert.equal(report.stalled[0]?.wishId, "WW-2");
  assert.equal(report.unverified.length, 1);
  assert.equal(report.unverified[0]?.remainingHours, 12, "离 72h 自动收口还剩 12 小时");
});

test("M3 窗口外的记录不进统计", () => {
  const runs = [{ ts: hoursAgo(30), event: "judge.no", wishId: null, detail: "" }];
  const report = reflect({ nowIso: NOW, windowHours: 24, runs, observations: [], wishes: [] });
  assert.equal(report.counts.judgedNo, 0);
});

// ── 6. 经验文件：只追加、有备份、可回滚、有预算 ──

test("P1 追加经验会留备份，回滚能把内容原样写回", () => {
  const dir = tempDir();
  const first = appendRule(dir, "a", { ts: hoursAgo(3), text: "数据类交付必须附口径与对账", evidence: "WW-1" });
  assert.equal(first.ok, true);
  const second = appendRule(dir, "a", { ts: hoursAgo(2), text: "对账不过一律不落待验收", evidence: "WW-2" });
  assert.equal(second.ok, true);
  assert.ok(second.backup !== undefined, "第二次追加必须留下备份指针");

  const before = readPlaybook(dir, "a");
  assert.ok(before.indexOf("对账不过") !== -1);

  const rolled = rollbackPlaybook(dir, "a", second.backup as string);
  assert.equal(rolled.ok, true);
  const after = readPlaybook(dir, "a");
  assert.equal(after.indexOf("对账不过"), -1, "回滚后新加的那条必须消失");
  assert.ok(after.indexOf("必须附口径") !== -1, "更早的那条必须还在");
});

test("P2 没有证据不许写；超过预算不许写", () => {
  const dir = tempDir();
  const noEvidence = appendRule(dir, "a", { ts: NOW, text: "某条规则", evidence: "  " });
  assert.equal(noEvidence.ok, false);
  assert.ok(noEvidence.error !== undefined && noEvidence.error.indexOf("证据") !== -1);

  const huge = "长".repeat(7000);
  const tooBig = appendRule(dir, "b", { ts: NOW, text: huge, evidence: "WW-9" });
  assert.equal(tooBig.ok, false);
  assert.ok(tooBig.error !== undefined && tooBig.error.indexOf("上限") !== -1);
});

test("P3 变异记录落台账：基线、期望、回滚指针、观察窗口都在里面", () => {
  const dir = tempDir();
  const appended = appendRule(dir, "c", { ts: NOW, text: "发通知前先查发件台账", evidence: "E-OPS-漏通知" });
  assert.equal(appended.ok, true);
  recordMutation(dir, {
    id: "M-1", ts: NOW, taskClass: "c", tier: "t2", kind: "发通知前先查台账",
    baseline: "漏通知 2 次", expected: "降到 0", rollback: appended.backup ?? "",
    windowRuns: 7, status: "open",
  });
  const all = readMutations(dir);
  assert.equal(all.length, 1);
  assert.equal(all[0]?.tier, "t2");
  assert.equal(all[0]?.status, "open");
  assert.equal(all[0]?.windowRuns, 7);
  assert.ok(playbookPath(dir, "c").indexOf("playbook") !== -1);
});

// ── 7. join key：拉回来的 wish.id 必须与观察账同一个 id 空间 ──

test("J1 feishuToWish 的 id 取「需求ID」列（WW-…），不是 recordId：否则 reflect 的延迟永远 join 不上", () => {
  const parsed = feishuToWish({ "需求ID": "WW-ABC12345", "需求标题": "t" }, "rec_xyz");
  assert.equal(parsed.id, "WW-ABC12345");
  assert.equal(parsed.externalId, "rec_xyz", "recordId 仍留在 externalId，写回定位行靠它");
});

test("J2 「需求ID」为空的老行退回 recordId，不许变成空 id", () => {
  const parsed = feishuToWish({ "需求标题": "表单老行" }, "rec_old");
  assert.equal(parsed.id, "rec_old");
  assert.equal(parsed.externalId, "rec_old");
});

test("J3 端到端：观察账记 WW-… 时，reflect 的 queue/accept 延迟不再是 0", () => {
  const observations = [
    { ts: hoursAgo(5), wishId: "WW-JOIN0001", outcome: "progress" as const, state: "进行中" as const },
    { ts: hoursAgo(2), wishId: "WW-JOIN0001", outcome: "ready" as const, state: "待验收" as const },
  ];
  const pulled = feishuToWish({ "需求ID": "WW-JOIN0001", "需求标题": "t" }, "rec_join");
  const report = reflect({
    nowIso: NOW,
    windowHours: 24,
    runs: [],
    observations,
    wishes: [{ ...wish({ id: pulled.id }), createdAt: hoursAgo(6), updatedAt: hoursAgo(2) }],
  });
  assert.equal(report.latency.queueP50, 1, "提出→第一次进行中 = 1h");
  assert.equal(report.latency.acceptP50, 3, "第一次进行中→第一次待验收 = 3h");
});
