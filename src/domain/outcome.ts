// outcome → 状态：一张纯函数映射表，不写进任何提示词。
//
// 为什么必须由代码决定：把「该落到哪个状态」留给 agent 自由发挥，等于每条需求一套口径；
// 而把「要不要动这一行」交给 prompt，历史上已经被证伪（同一类误判靠 prompt 修过三次）。

import type { WishOutcome, WishState } from "../types.ts";

export const OUTCOMES: WishOutcome[] = ["progress", "waiting", "ready", "blocked", "failed", "dropped"];

export function isOutcome(value: string): value is WishOutcome {
  return OUTCOMES.includes(value as WishOutcome);
}

// waiting 与 progress 都停在「进行中」：区别在于 waiting 说明它在等人/等数据，
// 那是给人看的上下文，不是状态迁移 —— 状态机里没有「等待」这个位置，也不该硬造一个。
export function stateForOutcome(outcome: WishOutcome): WishState {
  switch (outcome) {
    case "progress":
    case "waiting":
      return "进行中";
    case "ready":
      return "待验收";
    case "blocked":
    case "failed":
      return "受阻";
    case "dropped":
      return "已关闭";
  }
}

// 只有 progress 算「有进展」：其余五种要么是等待，要么是收尾，都不是「我们又往前走了一步」。
export function countsAsProgress(outcome: WishOutcome): boolean {
  return outcome === "progress";
}

// 反向：一次状态迁移在观察账里等价于哪个 outcome。
// 有了它，即使干活载体从不显式调用 report，每次 update 也会留下一条进展记录 ——
// 事实层不能依赖"记得调用"，否则它和写进 prompt 的约定一样不可靠。
export function outcomeForState(state: WishState): WishOutcome | undefined {
  if (state === "进行中") return "progress";
  if (state === "待验收") return "ready";
  if (state === "受阻") return "blocked";
  if (state === "已关闭") return "dropped";
  return undefined;
}
