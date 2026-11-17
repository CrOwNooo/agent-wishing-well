// 一轮巡检：拉取 → 决策 → 执行机械动作 → 写回。
// 这是把「调度器 / 需求库 / 通知渠道 / 展示看板」四件事缝在一起的那条缝。
//
// 刻意只做机械动作：线上流程里真正干活的永远是宿主 agent 自己，
// 看板卡只作为状态展示、明令禁止用来看板派发，所以自愈、判可行、执行三类动作
// 本文件只收集成 judgment 列表交回给 agent，绝不在引擎里替它做决定。
import type { ActionPlan, JudgmentAction, Wish } from "../types.ts";
import { tick } from "./tick.ts";
import { assertTransition } from "./state-machine.ts";

export interface PulledWish {
  recordId: string;
  wish: Wish;
}

export interface PullOutcome {
  ok: boolean;
  rows: PulledWish[];
  error?: string;
}

export interface PushOutcome {
  ok: boolean;
  error?: string;
}

// 依赖全部注入，这样引擎本身不碰任何真实宿主，可以拿假实现完整测。
export interface TickDeps {
  nowIso: string;
  pull(): PullOutcome;
  push(wish: Wish): PushOutcome;
  notify(target: string, markdown: string): boolean;
}

export interface TickReport {
  ok: boolean;
  pulled: number;
  closed: string[];
  judgment: JudgmentAction[];
  notes: string[];
  errors: string[];
}

// 验收超时的通知文案：这是唯一一条引擎自己发的通知。
function acceptanceTimeoutMessage(wish: Wish): string {
  return "【许愿池】「" + wish.title + "」已过验收期，自动标记为已完成。如未真正完成请回复本条消息，我们会重开。";
}

export function runTick(deps: TickDeps): TickReport {
  const pulled = deps.pull();
  if (!pulled.ok) {
    return { ok: false, pulled: 0, closed: [], judgment: [], notes: [], errors: [pulled.error === undefined ? "拉取失败" : pulled.error] };
  }

  const wishes: Wish[] = [];
  for (const row of pulled.rows) wishes.push(row.wish);
  const byId: Record<string, PulledWish> = {};
  for (const row of pulled.rows) byId[row.wish.id] = row;

  const plan: ActionPlan = tick(wishes, deps.nowIso);
  const errors: string[] = [];
  const closed: string[] = [];

  for (const action of plan.mechanical) {
    const row = byId[action.wishId];
    if (row === undefined) { errors.push("动作指向的需求不在本轮结果里：" + action.wishId); continue; }
    if (action.kind !== "close-acceptance-timeout") { errors.push("未知的机械动作：" + action.kind); continue; }
    const next: Wish = { ...row.wish, state: "已完成", updatedAt: deps.nowIso };
    try {
      assertTransition(row.wish.state, next.state);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      errors.push(message);
      continue;
    }
    const pushed = deps.push(next);
    if (!pushed.ok) { errors.push("写回失败：" + (pushed.error === undefined ? next.id : pushed.error)); continue; }
    closed.push(next.id);
    // 通知失败不推翻已经落地的状态变更，只记账。
    // 需求方 open_id 缺失时不发通知：空目标不构成一次真实投递，只记一笔。
    if (next.requester === undefined || next.requester === "") {
      errors.push("需求方 open_id 缺失，跳过通知：" + next.id);
    } else if (!deps.notify(next.requester, acceptanceTimeoutMessage(next))) {
      errors.push("通知失败：" + next.id);
    }
  }

  return { ok: true, pulled: pulled.rows.length, closed: closed, judgment: plan.judgment, notes: plan.notes, errors: errors };
}
