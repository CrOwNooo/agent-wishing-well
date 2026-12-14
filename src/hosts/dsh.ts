// DSH 宿主：任务板只通过会话内的 task_board_* 工具暴露，会话之外没有命令面
// （实测 dsh --help 只有 web/tui/headless/rescue/plugin 这些 profile 启动动词，没有任何 board 子命令）。
// 所以本文件不做进程调用，只把「要做什么」编成结构化意图，交给 DSH 会话内的技能去执行。
// **本模块按 DSH 工具说明文档实现，未在真机执行验证。**
//
// 形态补充（已查实）：
// 1. DSH 看板只有五列：backlog | todo | running | done | failed；
// 2. 建卡走 task_board_create，列卡走 task_board_list({ status? })；
// 3. 搬列走 task_board_manage({ taskId, action })；
// 4. 本文件绝不产生 task_board_run：那会真的开一个会话并消耗 API 配额；
//    move-running 只是声明「已在推进」，不产生会话，是安全的。
//
// 需求状态 → DSH 五列 的映射（照抄上游约定，不改）：
//   待判断 / 待评估        → backlog
//   待排期 / 已排期 / 就绪  → todo
//   进行中 / 待验收        → running
//   受阻                   → todo
//   已完成 / 已关闭        → done
//   其余未知值             → backlog
//
// 失真点（已知并接受）：
// 1. 「待验收」在 DSH 没有对应列：放 todo 会说「还要干活」是错的，放 done 又说「已完工」太早，
//    running（仍在飞）最接近事实——代价是看板上看不出「等人验收」这层语义，失真在此。
// 2. 「受阻」映射到 todo：受阻是临时的，failed 是终态，不能用 failed 表达「暂时卡住」。
// 3. 没有全局定时任务：DSH 的排程挂在单张卡上（task_board_schedule 需要 taskId），
//    所以 OpenClaw/Hermes 那套「三个具名全局定时任务」在 DSH 上没有对应物，
//    由 schedulerUnsupportedReason() 明说，不假装实现。

import type { Wish, WishState } from "../types.ts";

// 一次 DSH 工具调用的结构化意图：tool 是工具名（如 "task_board_create"），args 是要传的参数
export interface DshToolCall {
  tool: string;
  args: Record<string, string>;
}

// 需求状态 → DSH 五列之一：穷举 WishState 的十个取值，default 兜底到 backlog
export function dshColumnOf(state: WishState): string {
  switch (state) {
    case "待判断":
      return "backlog";
    case "待评估":
      return "backlog";
    case "待排期":
      return "todo";
    case "已排期":
      return "todo";
    case "就绪":
      return "todo";
    case "进行中":
      return "running";
    case "待验收":
      return "running";
    case "受阻":
      return "todo";
    case "已完成":
      return "done";
    case "已关闭":
      return "done";
    default:
      // 联合类型已穷举，这里的 default 在类型上不可达，运行时仍兜底
      return "backlog";
  }
}

// 建卡：只带标题；DSH 建卡默认落 todo 列，随后由 boardMoveCall 搬到正确列
export function boardCreateCall(wish: Wish): DshToolCall {
  return { tool: "task_board_create", args: { title: wish.title } };
}

// 搬列：column 只接受五列之一，不是就返回 undefined，交给调用方自己决定怎么处理
export function boardMoveCall(cardId: string, column: string): DshToolCall | undefined {
  switch (column) {
    case "backlog":
      return { tool: "task_board_manage", args: { taskId: cardId, action: "move-backlog" } };
    case "todo":
      return { tool: "task_board_manage", args: { taskId: cardId, action: "move-todo" } };
    case "running":
      return { tool: "task_board_manage", args: { taskId: cardId, action: "move-running" } };
    case "done":
      return { tool: "task_board_manage", args: { taskId: cardId, action: "move-done" } };
    case "failed":
      return { tool: "task_board_manage", args: { taskId: cardId, action: "move-failed" } };
    default:
      return undefined;
  }
}

// 列卡：不带过滤条件，拿回整块看板
export function boardListCall(): DshToolCall {
  return { tool: "task_board_list", args: {} };
}

// 排程不支持的原因：DSH 没有全局 cron，排程挂在单张卡上，别照搬 OpenClaw/Hermes 的具名全局定时任务
export function schedulerUnsupportedReason(): string {
  return "DSH 没有全局 cron：它的排程是挂在单张卡上的（task_board_schedule 需要 taskId），所以别把 OpenClaw/Hermes 那套「三个具名全局定时任务」硬套过来。";
}
