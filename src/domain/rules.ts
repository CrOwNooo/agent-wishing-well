// 规则即代码：限流与超时全部是常量与纯函数，不写在提示词里

import type { Wish } from "../types.ts";

// 三个限流值来自线上运行的 cron 载荷实测：每轮最多实际执行 1 条、自愈 1 条、关闭 5 条
export const LIMITS = {
  maxExecutePerTick: 1,
  maxClosePerTick: 5,
  maxSelfHealPerTick: 1,
  acceptanceTimeoutHours: 72,
  stallHours: 12,
  // 「进行中」超过这么久没有真正进展，就不再让干活载体每 5 分钟去碰它一次。
  // 这个数是止血用的：线上一条需求一天被写了 202 次，写的内容从没变过。
  poolBackoffHours: 2,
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

function nonEmpty(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== "";
}

// 进入「待验收」的时刻：验收通知时间与最近回复时间取更晚的那个。
// 为什么取更晚：返工后重新进入「待验收」，计时必须重新开始，旧的通知时间不许压住新一轮。
// 为什么还要回落：验收通知时间并不是每一行都有（老行、手写的行都可能是空），
// 只认它会让超时规则对这些行永远不触发 —— 那正是「一直催收、永远不收口」的来源。
// 两个都解析不出（空串 / 坏格式）→ undefined，调用方据此不触发任何超时规则。
export function acceptanceAnchorIso(wish: Wish): string | undefined {
  let latest: string | undefined;
  let latestMs = Number.NaN;
  for (const candidate of [wish.acceptanceNotifiedAt, wish.updatedAt]) {
    if (!nonEmpty(candidate) || candidate === undefined) continue;
    const ms = Date.parse(candidate);
    if (!Number.isFinite(ms)) continue;
    if (!Number.isFinite(latestMs) || ms > latestMs) {
      latest = candidate;
      latestMs = ms;
    }
  }
  return latest;
}

// 超期 = 进入「待验收」超过 acceptanceTimeoutHours 且需求方一个字都没回。
// 需求方已经表过态（验收意见 / 验收时间非空）一律不算超期：那是人的决定，机器不许替他关单。
export function isAcceptanceOverdue(wish: Wish, nowIso: string): boolean {
  if (wish.state !== "待验收") return false;
  if (nonEmpty(wish.acceptanceNote) || nonEmpty(wish.acceptanceAt)) return false;
  const anchor = acceptanceAnchorIso(wish);
  if (anchor === undefined) return false;
  const h = hoursBetween(anchor, nowIso);
  return h > LIMITS.acceptanceTimeoutHours;
}

// 停滞锚点：有 lastProgressAt 就用它，没有才回落 updatedAt。
// 为什么不取两者的更晚者：updatedAt 会被「写一句没有进展的回复」推着走，
// 取更晚就等于把那个漏洞原样留着（线上：一条需求一天写 202 次，从未进入停滞自愈）。
export function progressAnchorIso(wish: Wish): string {
  const progress = wish.lastProgressAt;
  if (progress !== undefined && progress.trim() !== "" && Number.isFinite(Date.parse(progress))) {
    return progress;
  }
  return wish.updatedAt;
}

export function isStalled(wish: Wish, nowIso: string): boolean {
  if (wish.state !== "进行中") return false;
  const h = hoursBetween(progressAnchorIso(wish), nowIso);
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
