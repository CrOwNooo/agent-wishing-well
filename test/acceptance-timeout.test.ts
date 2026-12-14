// 验收超期收口的验收套件：催收只发一次、到点直接改「已完成」，两条规则各自钉死。
// 全部纯函数 / 假依赖，不联网、不碰真飞书、不碰任何真实 dataDir。
import { deepStrictEqual, strictEqual } from "node:assert";
import { test } from "node:test";
import { DEFAULT_SCHEDULE } from "../src/config.ts";
import { runTick } from "../src/domain/engine.ts";
import type { PulledWish, TickDeps } from "../src/domain/engine.ts";
import { LIMITS, acceptanceAnchorIso, isAcceptanceOverdue } from "../src/domain/rules.ts";
import { changedColumns } from "../src/pipeline.ts";
import { canTransition } from "../src/domain/state-machine.ts";
import { INSTALL_DECLARATION_PREFIX, scheduleSpecs } from "../src/install.ts";
import type { Wish } from "../src/types.ts";

const NOW = "2026-01-10T12:00:00.000Z";

// 造一条「待验收」的需求：只给判定用得上的字段，其余走默认。
function makeWish(overrides: Partial<Wish>): Wish {
  const base: Wish = {
    id: "WW-TEST0001",
    title: "假需求",
    state: "待验收",
    requester: "ou_demo",
    requesterKind: "人类",
    priority: "普通",
    tags: [],
    submitVia: "Agent直写",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  return { ...base, ...overrides };
}

function hoursBefore(h: number): string {
  return new Date(Date.parse(NOW) - h * 3600 * 1000).toISOString();
}

test("A1 计时起点：验收通知时间与最近回复时间取更晚的那个（返工后重新计时）", () => {
  const wish = makeWish({ acceptanceNotifiedAt: hoursBefore(100), updatedAt: hoursBefore(10) });
  strictEqual(acceptanceAnchorIso(wish), hoursBefore(10), "返工把最近回复时间推后了，锚点必须跟着走");
  strictEqual(isAcceptanceOverdue(wish, NOW), false, "按新锚点只过了 10 小时，不算超期");

  const same = makeWish({ acceptanceNotifiedAt: hoursBefore(80), updatedAt: hoursBefore(80) });
  strictEqual(acceptanceAnchorIso(same), hoursBefore(80), "两个时刻相同时锚点就是它们");
  strictEqual(isAcceptanceOverdue(same, NOW), true, "80 > 72，必须判超期");
});

test("A2 回落：验收通知时间为空时用最近回复时间，否则老行永远不会被收口", () => {
  const noNotify = makeWish({ acceptanceNotifiedAt: "", updatedAt: hoursBefore(80) });
  strictEqual(acceptanceAnchorIso(noNotify), hoursBefore(80), "通知时间缺失，锚点回落到最近回复时间");
  strictEqual(isAcceptanceOverdue(noNotify, NOW), true, "只有回复时间的老行同样能到期收口");

  const undefinedNotify = makeWish({ updatedAt: hoursBefore(80) });
  strictEqual(isAcceptanceOverdue(undefinedNotify, NOW), true, "字段整个缺席也走同一条回落");

  const nothing = makeWish({ acceptanceNotifiedAt: "", updatedAt: "" });
  strictEqual(acceptanceAnchorIso(nothing), undefined, "两个时刻都空 → 没有锚点");
  strictEqual(isAcceptanceOverdue(nothing, NOW), false, "没有锚点就不触发任何超时规则，绝不按「零时刻」误判");

  const broken = makeWish({ acceptanceNotifiedAt: "不是时刻", updatedAt: "也不是" });
  strictEqual(isAcceptanceOverdue(broken, NOW), false, "坏格式同样不触发（NaN 比较恒 false）");
});

test("A3 需求方表过态就不许替他关单：验收意见或验收时间非空一律不算超期", () => {
  const hasNote = makeWish({ updatedAt: hoursBefore(200), acceptanceNote: "这里要改" });
  strictEqual(isAcceptanceOverdue(hasNote, NOW), false, "给了验收意见 = 人已经回过，机器不许关");

  const hasAt = makeWish({ updatedAt: hoursBefore(200), acceptanceAt: "2026-01-09 10:00" });
  strictEqual(isAcceptanceOverdue(hasAt, NOW), false, "已经验收过的行不该再被超期规则碰到");

  const notReviewing = makeWish({ state: "进行中", updatedAt: hoursBefore(200) });
  strictEqual(isAcceptanceOverdue(notReviewing, NOW), false, "只管「待验收」，别的状态一概不碰");
});

// 假依赖：把拉取结果与写回/通知记下来，断言引擎到底做了几件事。
interface Recorder {
  deps: TickDeps;
  pushed: Wish[];
  notified: { target: string; markdown: string }[];
}

function makeRecorder(rows: Wish[]): Recorder {
  const pushed: Wish[] = [];
  const notified: { target: string; markdown: string }[] = [];
  const pulled: PulledWish[] = rows.map((wish) => ({ recordId: "rec-" + wish.id, wish: wish }));
  return {
    pushed: pushed,
    notified: notified,
    deps: {
      nowIso: NOW,
      pull: () => ({ ok: true, rows: pulled }),
      push: (wish: Wish) => {
        pushed.push(wish);
        return { ok: true };
      },
      notify: (target: string, markdown: string) => {
        notified.push({ target: target, markdown: markdown });
        return true;
      },
    },
  };
}

test("A4 超期收口：状态改「已完成」，验收时间写清是自动关闭，回复里追加一句留痕", () => {
  const wish = makeWish({
    acceptanceNotifiedAt: hoursBefore(80),
    updatedAt: hoursBefore(80),
    agentReply: "【2026-01-06】已完成，请验收。",
  });
  const rec = makeRecorder([wish]);
  const report = runTick(rec.deps);

  deepStrictEqual(report.closed, ["WW-TEST0001"], "超期的这条必须被收口");
  strictEqual(rec.pushed.length, 1, "只写一次表");
  const written = rec.pushed[0];
  if (written === undefined) {
    throw new Error("期望写回一条，实际一条都没有");
  }
  strictEqual(written.state, "已完成", "终态是「已完成」，不是「已关闭」");
  strictEqual(written.acceptanceAt, NOW + " 超期未验收·自动关闭", "验收时间要写清这是超期兜底，不能留空");
  strictEqual(written.updatedAt, NOW, "最近回复时间跟着刷新");
  const reply = written.agentReply ?? "";
  strictEqual(reply.startsWith("【2026-01-06】已完成，请验收。\n"), true, "旧回复必须原样保留在前面，不许覆盖");
  strictEqual(reply.indexOf("超期未验收·自动关闭") !== -1, true, "追加的那一句要带同样的标记");
  strictEqual(reply.indexOf(String(LIMITS.acceptanceTimeoutHours) + " 小时") !== -1, true, "阈值出自 LIMITS，不在文案里另写一个数");

  strictEqual(rec.notified.length, 1, "收口只通知一次");
  const sent = rec.notified[0];
  if (sent === undefined) {
    throw new Error("期望一条通知");
  }
  strictEqual(sent.target, "ou_demo", "通知发给需求方本人");
  strictEqual(sent.markdown.indexOf("已完成") !== -1, true, "告知里说明已经自动标记为已完成");
});

test("A5 只催一次：收口之后再跑一轮，同一条需求既不再写表也不再发消息", () => {
  const wish = makeWish({ acceptanceNotifiedAt: hoursBefore(80), updatedAt: hoursBefore(80) });
  const rec = makeRecorder([wish]);
  runTick(rec.deps);
  const written = rec.pushed[0];
  if (written === undefined) {
    throw new Error("第一轮就该收口");
  }

  // 第二轮：表里已经是第一轮写回去的那一行（终态「已完成」）
  const second = makeRecorder([written]);
  const report = runTick(second.deps);
  deepStrictEqual(report.closed, [], "已经是终态，不再触发收口");
  strictEqual(second.pushed.length, 0, "一轮都不许再写表");
  strictEqual(second.notified.length, 0, "一条消息都不许再发 —— 这就是「催收 1 次」");
});

test("A6 需求方已给意见的行：不进 closed，也不发消息", () => {
  const wish = makeWish({ updatedAt: hoursBefore(200), acceptanceNote: "数据口径再核一下" });
  const rec = makeRecorder([wish]);
  const report = runTick(rec.deps);
  deepStrictEqual(report.closed, [], "人回过话就不许自动关");
  strictEqual(rec.pushed.length, 0, "不写表");
  strictEqual(rec.notified.length, 0, "不发消息");
});

test("A7 写回只碰变了的列：需求ID 绝不能被 recordId 覆盖", () => {
  const original = makeWish({ acceptanceNotifiedAt: hoursBefore(80), updatedAt: hoursBefore(80), agentReply: "旧回复" });
  const rec = makeRecorder([original]);
  runTick(rec.deps);
  const written = rec.pushed[0];
  if (written === undefined) {
    throw new Error("期望收口一条");
  }
  const columns = changedColumns(original, written);
  deepStrictEqual(Object.keys(columns).sort(), ["Agent 回复", "最近回复时间", "状态", "验收时间"].sort(), "只写这四列，别的列一个字节都不许碰");
  strictEqual(Object.prototype.hasOwnProperty.call(columns, "需求ID"), false, "需求ID 不进写回载荷：写它会把 WW-… 覆盖成 rec…，从此 update 反查不到这行");
  strictEqual(columns["状态"], "已完成", "状态列就是终态");
  strictEqual(columns["最近回复时间"], NOW, "最近回复时间跟着刷新");

  // 反证：什么都没变 → 空载荷，不产生一次多余的写请求
  deepStrictEqual(changedColumns(original, original), {}, "没有变化的行不写表");
});

test("A8 收口必须可逆：收口告知里承诺的「回一句就重开」在状态机上真的做得到", () => {
  // 收口消息对需求方说的是「如实际没做完，回复本条消息，我会重开」。
  // 这句话是承诺，不是文案：状态机不允许 已完成 → 进行中 的话，自动收口就是单向死路。
  strictEqual(canTransition("已完成", "进行中"), true, "已完成必须能回到进行中，否则返工无路可走");
  strictEqual(canTransition("已完成", "已关闭"), true, "已完成仍可关闭（撤回/放弃）");
  strictEqual(canTransition("已完成", "待验收"), false, "不许从已完成直接跳回待验收：那等于凭空验收一次");
});

test("A9 收口任务的 prompt：只跑 tick，明令不许催办、不许手工改表", () => {
  const specs = scheduleSpecs(DEFAULT_SCHEDULE, "/x/SKILL.md", "/abs/cli.js");
  const remind = specs.filter((spec) => spec.id === INSTALL_DECLARATION_PREFIX + "remind")[0];
  if (remind === undefined) {
    throw new Error("默认就该装这条收口任务");
  }
  strictEqual(remind.cron, DEFAULT_SCHEDULE.remindCron, "节拍沿用 remindCron");
  strictEqual(remind.message.indexOf("/abs/cli.js tick") !== -1, true, "命令必须带绝对路径：isolated 会话的 PATH 里不一定有它");
  strictEqual(remind.message.indexOf("不许手工 update") !== -1, true, "明确禁止 agent 自己改表");
  strictEqual(remind.message.indexOf("催收只发一次") !== -1, true, "prompt 自己要说清催收只发一次");
  strictEqual(remind.message.indexOf("/x/SKILL.md"), -1, "这一轮不做判断，不该再让 agent 去读技能文件");
});
