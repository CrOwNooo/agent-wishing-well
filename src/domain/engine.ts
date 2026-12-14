// 一轮巡检：拉取 → 决策 → 执行机械动作 → 写回。
// 这是把「调度器 / 需求库 / 通知渠道 / 展示看板」四件事缝在一起的那条缝。
//
// 刻意只做机械动作：线上流程里真正干活的永远是宿主 agent 自己，
// 看板卡只作为状态展示、明令禁止用来看板派发，所以自愈、判可行、执行三类动作
// 本文件只收集成 judgment 列表交回给 agent，绝不在引擎里替它做决定。
import type { ActionPlan, JudgmentAction, Wish } from "../types.ts";
import { LIMITS } from "./rules.ts";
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

// 验收超时的通知文案：这是唯一一条引擎自己发的通知，每条需求一生只发一次 ——
// 状态同时被改成终态「已完成」，下一轮它就不再是「待验收」，也就不会再触发一次。
function acceptanceTimeoutMessage(wish: Wish): string {
  return "【许愿池】「" + wish.title + "」过了验收期，已自动标记为已完成。如实际没做完，回复本条消息，我会重开。";
}

// 自动收口时写进「验收时间」与「Agent 回复」的原文：人回看这一行时，必须一眼看出
// 这不是需求方验收的，而是超期兜底 —— 两种「已完成」的含义不能混。
function autoCloseNote(nowIso: string): string {
  return nowIso + " 超期未验收·自动关闭";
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
    // 收口要落在三列上：状态改「已完成」、验收时间写清是超期自动关闭、回复里追加一句留痕。
    // 只改状态会让这一行看起来像「需求方验收过了」，而验收时间/意见仍是空的 —— 事后没人能分辨。
    const previousReply = row.wish.agentReply === undefined || row.wish.agentReply === "" ? "" : row.wish.agentReply + "\n";
    const next: Wish = {
      ...row.wish,
      state: "已完成",
      acceptanceAt: autoCloseNote(deps.nowIso),
      agentReply: previousReply + "【" + autoCloseNote(deps.nowIso) + "】进入待验收超过 " + LIMITS.acceptanceTimeoutHours + " 小时且需求方零反馈，自动改为已完成。",
      updatedAt: deps.nowIso,
    };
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
