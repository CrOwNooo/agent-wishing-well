// 需求状态机：10 个状态与合法迁移表，规则即代码，不写在提示词里

import type { WishState } from "../types.ts";

export const STATES: WishState[] = [
  "待判断", "待评估", "待排期", "已排期", "就绪",
  "进行中", "待验收", "受阻", "已完成", "已关闭",
];

export const TERMINAL_STATES: WishState[] = ["已完成", "已关闭"];

const TRANSITIONS: Record<WishState, WishState[]> = {
  "待判断": ["待评估", "已关闭", "受阻"],
  "待评估": ["待排期", "已关闭", "受阻"],
  "待排期": ["已排期", "已关闭", "受阻"],
  "已排期": ["就绪", "已关闭", "受阻"],
  "就绪": ["进行中", "已关闭", "受阻"],
  "进行中": ["待验收", "已关闭", "受阻"],
  "待验收": ["已完成", "进行中", "已关闭", "受阻"],
  "受阻": ["待排期", "已排期", "就绪", "进行中", "已关闭"],
  "已完成": ["已关闭"],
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
