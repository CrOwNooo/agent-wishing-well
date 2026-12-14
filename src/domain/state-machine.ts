// 需求状态机：10 个状态与合法迁移表，规则即代码，不写在提示词里

import type { WishState } from "../types.ts";

export const STATES: WishState[] = [
  "待判断", "待评估", "待排期", "已排期", "就绪",
  "进行中", "待验收", "受阻", "已完成", "已关闭",
];

export const TERMINAL_STATES: WishState[] = ["已完成", "已关闭"];

const TRANSITIONS: Record<WishState, WishState[]> = {
  // 待判断/待评估 可以直接跳到「已排期」：表单入口进来的行落表就是「待判断」，
  // 判完可做就该一次走到排期，不必逼它先经过两个只用来打标记的中间态。
  "待判断": ["待评估", "待排期", "已排期", "已关闭", "受阻"],
  "待评估": ["待排期", "已排期", "已关闭", "受阻"],
  "待排期": ["已排期", "已关闭", "受阻"],
  // 已排期 → 进行中：这是干活载体「开工」的那一跳，线上一直在走。
  // 「就绪」和「待评估」一样只是个打标记的中间态，不必逼每条需求先落一次就绪再开工 ——
  // 状态表若把它判成非法，update 的闸门一上线就会把正常开工全部拒掉。
  "已排期": ["就绪", "进行中", "已关闭", "受阻"],
  "就绪": ["进行中", "已关闭", "受阻"],
  "进行中": ["待验收", "已关闭", "受阻"],
  "待验收": ["已完成", "进行中", "已关闭", "受阻"],
  "受阻": ["待排期", "已排期", "就绪", "进行中", "已关闭"],
  // 已完成 → 进行中：超期自动收口的返工入口。收口时告诉需求方「没做完就回一句，我会重开」，
  // 那句话必须真的做得到，否则自动关闭就是单向的死路（需求方说了也没人能改回来）。
  "已完成": ["进行中", "已关闭"],
  "已关闭": [],
};

export function isState(value: string): value is WishState {
  return STATES.includes(value as WishState);
}

export function isTerminal(state: WishState): boolean {
  return TERMINAL_STATES.includes(state);
}

export function nextStates(state: WishState): WishState[] {
  return TRANSITIONS[state].slice();
}

export function canTransition(from: WishState, to: WishState): boolean {
  if (from === to) return false;
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: WishState, to: WishState): void {
  if (!canTransition(from, to)) {
    throw new Error("非法状态迁移：" + from + " → " + to);
  }
}
