// 更新计划：把「要改成什么」变成一个可以先判定、再落盘的决定。
//
// 为什么单独成文件：update 是两条载体和人都走的主路径，而状态机此前只在超期收口那一处生效
// （engine.ts 的 assertTransition）—— 于是「已关闭不许复活」「待验收必须带回复」两条规则
// 在主路径上根本不存在。判定与写入分开，才能在不联网的情况下用纯函数把它们钉住。

import type { Wish, WishState } from "../types.ts";
import { canTransition, nextStates } from "./state-machine.ts";

export interface UpdatePatch {
  state?: WishState;
  reply?: string;
  acceptanceNote?: string;
  requesterOpenId?: string;
}

// 被拒的两种原因。调用方据此选退出码与台账事件名，不去解析错误文本。
export type UpdateRejection = "illegal-transition" | "acceptance-needs-reply";

export interface UpdateDecision {
  ok: boolean;
  code?: UpdateRejection;
  error?: string;
  // ok 时一定有：计划写入后的整条需求
  next?: Wish;
  // 变化了的领域字段名（Wish 的键）。调用方据此映射成表列，域层不认识飞书列名。
  changes: string[];
  // 这次写入算不算「有进展」：只有状态真的变了才算。
  progress: boolean;
}

export function planUpdate(original: Wish, patch: UpdatePatch, nowIso: string): UpdateDecision {
  const changes: string[] = [];
  const next: Wish = { ...original };
  const target = patch.state;
  let progress = false;

  if (target !== undefined && target !== original.state) {
    if (!canTransition(original.state, target)) {
      const allowed = nextStates(original.state);
      return {
        ok: false,
        code: "illegal-transition",
        error:
          "非法状态迁移：" + original.state + " → " + target +
          (allowed.length === 0
            ? "（「" + original.state + "」是终态，不能再改；要重开请新建一条需求）"
            : "（允许：" + allowed.join("/") + "）"),
        changes: [],
        progress: false,
      };
    }
    // 进入「待验收」却不说明做了什么：验收期从「最近回复时间」起算，不给回复就不会推它，
    // 于是这条刚做完的需求会在当天中午被超期收口规则直接关掉，还给需求方发一条「过了验收期」。
    if (target === "待验收") {
      const reply = patch.reply === undefined ? "" : patch.reply.trim();
      if (reply === "") {
        return {
          ok: false,
          code: "acceptance-needs-reply",
          error: "改「待验收」必须同时给 --reply：验收期从最近回复时间起算，不给回复会让它当天被超期规则误关",
          changes: [],
          progress: false,
        };
      }
    }
    next.state = target;
    changes.push("state");
    progress = true;
  }

  if (patch.reply !== undefined) {
    next.agentReply = patch.reply;
    changes.push("agentReply");
  }
  if (patch.acceptanceNote !== undefined) {
    next.acceptanceNote = patch.acceptanceNote;
    changes.push("acceptanceNote");
  }
  if (patch.requesterOpenId !== undefined) {
    next.requester = patch.requesterOpenId;
    changes.push("requester");
  }

  // 「我们动过这一行」：状态变了，或写了给人看的回复。
  // 验收意见不推它 —— 那是需求方表过态，拿它刷新锚点等于让「不吭声」变成「有进展」。
  if (progress || patch.reply !== undefined) {
    next.updatedAt = nowIso;
    changes.push("updatedAt");
  }
  // 「真有进展」只认状态变化：这是 pool 退避与停滞自愈的唯一依据。
  if (progress) {
    next.lastProgressAt = nowIso;
    changes.push("lastProgressAt");
  }
  return { ok: true, next, changes, progress };
}
