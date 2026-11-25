// 规则即代码：限流与超时全部是常量与纯函数，不写在提示词里

import type { Wish } from "../types.ts";

// 三个限流值来自线上运行的 cron 载荷实测：每轮最多实际执行 1 条、自愈 1 条、关闭 5 条
export const LIMITS = {
  maxExecutePerTick: 1,
  maxClosePerTick: 5,
  maxSelfHealPerTick: 1,
  acceptanceTimeoutHours: 72,
  stallHours: 12,
};

// 同一个会话两次意图询问之间的最小间隔：冷却期内不再重复问同一个会话（小时）
export const ASK_COOLDOWN_HOURS = 24;

// 解析失败返回 NaN：NaN 参与的比较恒为 false，因此不会误触发任何超时规则
export function hoursBetween(fromIso: string, toIso: string): number {
  const a = Date.parse(fromIso);
  const b = Date.parse(toIso);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.NaN;
  return (b - a) / 3600000;
}

export function isAcceptanceOverdue(wish: Wish, nowIso: string): boolean {
  if (wish.state !== "待验收") return false;
  if (wish.acceptanceNotifiedAt === undefined || wish.acceptanceNotifiedAt === "") return false;
  const h = hoursBetween(wish.acceptanceNotifiedAt, nowIso);
  return h > LIMITS.acceptanceTimeoutHours;
}

export function isStalled(wish: Wish, nowIso: string): boolean {
  if (wish.state !== "进行中") return false;
  const h = hoursBetween(wish.updatedAt, nowIso);
  return h > LIMITS.stallHours;
}

export function sortByUpdatedAsc(wishes: Wish[]): Wish[] {
  return wishes.slice().sort((a, b) => {
    if (a.updatedAt === b.updatedAt) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    return a.updatedAt < b.updatedAt ? -1 : 1;
  });
}

export function take<T>(items: T[], limit: number): T[] {
  if (limit <= 0) return [];
  return items.slice(0, limit);
}
