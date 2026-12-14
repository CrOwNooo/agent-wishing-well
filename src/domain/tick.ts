// 一次巡检的纯函数：输入全部需求与当前时刻，输出本轮要做的机械动作与判断动作

import type { ActionPlan, JudgmentAction, MechanicalAction, Wish } from "../types.ts";
import { LIMITS, isAcceptanceOverdue, isStalled, sortByUpdatedAsc, take } from "./rules.ts";

export function tick(wishes: Wish[], nowIso: string): ActionPlan {
  const ordered = sortByUpdatedAsc(wishes);
  const notes: string[] = [];
  const mechanical: MechanicalAction[] = [];
  const judgment: JudgmentAction[] = [];

  const overdue = ordered.filter((w) => isAcceptanceOverdue(w, nowIso));
  for (const w of take(overdue, LIMITS.maxClosePerTick)) {
    mechanical.push({
      kind: "close-acceptance-timeout",
      wishId: w.id,
      detail: "进入待验收已超过 " + LIMITS.acceptanceTimeoutHours + " 小时且零反馈，自动改为已完成",
    });
  }
  if (overdue.length > LIMITS.maxClosePerTick) {
    notes.push("本轮超期收口 " + LIMITS.maxClosePerTick + " 条，另有 " + (overdue.length - LIMITS.maxClosePerTick) + " 条留待下一轮");
  }

  const stalled = ordered.filter((w) => isStalled(w, nowIso) && !isAcceptanceOverdue(w, nowIso));
  for (const w of take(stalled, LIMITS.maxSelfHealPerTick)) {
    judgment.push({
      kind: "self-heal",
      wishId: w.id,
      prompt: "停滞自愈：这条需求已停滞超过 " + LIMITS.stallHours + " 小时，请重新派发：" + w.title,
      detail: "停滞超过 " + LIMITS.stallHours + " 小时，重新派发",
    });
  }
  if (stalled.length > LIMITS.maxSelfHealPerTick) {
    notes.push("本轮自愈 " + LIMITS.maxSelfHealPerTick + " 条，另有 " + (stalled.length - LIMITS.maxSelfHealPerTick) + " 条留待下一轮");
  }

  for (const w of ordered) {
    if (w.state === "待判断") {
      judgment.push({
        kind: "judge-feasibility",
        wishId: w.id,
        prompt: "判断这条需求是否可做、属于哪一类，并给出建议状态：" + w.title,
      });
    }
  }

  const ready = ordered.filter((w) => w.state === "就绪");
  for (const w of take(ready, LIMITS.maxExecutePerTick)) {
    judgment.push({
      kind: "execute",
      wishId: w.id,
      prompt: "执行这条需求并产出可验收的交付物：" + w.title,
    });
  }
  if (ready.length > LIMITS.maxExecutePerTick) {
    notes.push("本轮实际执行 " + LIMITS.maxExecutePerTick + " 条，另有 " + (ready.length - LIMITS.maxExecutePerTick) + " 条留待下一轮");
  }

  return { now: nowIso, mechanical: mechanical, judgment: judgment, notes: notes };
}
