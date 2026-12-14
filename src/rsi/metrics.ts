// 度量层：纯函数，零 LLM。输入 runs.jsonl + observations.jsonl + 本轮拉到的需求，输出可引用的数字。
//
// 为什么坚持零 LLM：指标一旦由模型"总结"，同一份数据两次跑出的数字会不一样，
// 而「打回率从 32% 降到 21%」这种话只有在可复算时才成立。模型只负责"该改哪一段"，不负责数数。

import type { RunLogEntry } from "../log.ts";
import type { Wish } from "../types.ts";
import { LIMITS, acceptanceAnchorIso, hoursBetween, progressAnchorIso } from "../domain/rules.ts";
import type { Observation } from "./observations.ts";

// 待验收超过这么久还没人表态，就进「需要人」清单（离 72h 收口还有余量，来得及处理）。
export const UNVERIFIED_ALERT_HOURS = 48;

export interface StalledRow {
  wishId: string;
  title: string;
  idleHours: number;
}

export interface UnverifiedRow {
  wishId: string;
  title: string;
  waitingHours: number;
  remainingHours: number; // 距离 72h 自动收口还剩多少小时
}

export interface ReflectReport {
  generatedAt: string;
  windowHours: number;
  counts: {
    admitted: number;
    judgedNo: number;
    collectRounds: number;
    collectErrors: number;
    deliveries: number;
    updates: number;
  };
  ratios: { judgeNoPerAdmit: number };
  turns: { total: number; p50: number; p95: number; max: number; maxWishId: string };
  latency: { queueP50: number; queueP95: number; acceptP50: number; acceptP95: number };
  stalled: StalledRow[];
  unverified: UnverifiedRow[];
  notes: string[];
}

// 最近秩百分位：样本数少时（一天三四条）p95 会等于最大值，这是刻意的 ——
// 我们要看的就是尾部，均值会把「一条需求吃掉 202 次写入」这种病完全藏住（均值只有 4.8）。
export function percentile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.ceil((q / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? 0;
}

function round1(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 10) / 10;
}

function inWindow(entry: { ts: string }, startMs: number): boolean {
  const ms = Date.parse(entry.ts);
  return Number.isFinite(ms) && ms >= startMs;
}

export interface ReflectInput {
  nowIso: string;
  windowHours: number;
  runs: RunLogEntry[];
  observations: Observation[];
  wishes: Wish[];
}

export function reflect(input: ReflectInput): ReflectReport {
  const nowMs = Date.parse(input.nowIso);
  const startMs = Number.isFinite(nowMs) ? nowMs - input.windowHours * 3600000 : 0;
  const runs = input.runs.filter((entry) => inWindow(entry, startMs));

  const counts = { admitted: 0, judgedNo: 0, collectRounds: 0, collectErrors: 0, deliveries: 0, updates: 0 };
  const turnsByWish = new Map<string, number>();
  for (const entry of runs) {
    if (entry.event === "admit.done") counts.admitted += 1;
    else if (entry.event === "judge.no") counts.judgedNo += 1;
    else if (entry.event === "collect.done") counts.collectRounds += 1;
    else if (entry.event === "collect.error") counts.collectErrors += 1;
    else if (entry.event === "admit.delivered") counts.deliveries += 1;
    else if (entry.event === "update.done") {
      counts.updates += 1;
      const wishId = entry.wishId;
      if (wishId !== null) turnsByWish.set(wishId, (turnsByWish.get(wishId) ?? 0) + 1);
    }
  }

  const turnValues = [...turnsByWish.values()];
  let maxWishId = "";
  let max = 0;
  for (const [wishId, value] of turnsByWish) {
    if (value > max) {
      max = value;
      maxWishId = wishId;
    }
  }

  // 队列时长与验收时长：从观察账里取第一次「进行中」与第一次「待验收」的时刻。
  // 没有观察账的历史（上线前的需求）不参与统计，而不是当成 0 —— 那会把均值压低成假象。
  const firstInProgress = new Map<string, string>();
  const firstAcceptance = new Map<string, string>();
  for (const obs of input.observations) {
    if (obs.state === "进行中" && !firstInProgress.has(obs.wishId)) firstInProgress.set(obs.wishId, obs.ts);
    if (obs.state === "待验收" && !firstAcceptance.has(obs.wishId)) firstAcceptance.set(obs.wishId, obs.ts);
  }
  const queueValues: number[] = [];
  const acceptValues: number[] = [];
  for (const wish of input.wishes) {
    const started = firstInProgress.get(wish.id);
    if (started !== undefined && wish.createdAt !== "") {
      const hours = hoursBetween(wish.createdAt, started);
      if (Number.isFinite(hours) && hours >= 0) queueValues.push(round1(hours));
    }
    const accepted = firstAcceptance.get(wish.id);
    if (started !== undefined && accepted !== undefined) {
      const hours = hoursBetween(started, accepted);
      if (Number.isFinite(hours) && hours >= 0) acceptValues.push(round1(hours));
    }
  }

  const stalled: StalledRow[] = [];
  const unverified: UnverifiedRow[] = [];
  for (const wish of input.wishes) {
    if (wish.state === "进行中") {
      const idle = hoursBetween(progressAnchorIso(wish), input.nowIso);
      if (Number.isFinite(idle) && idle > LIMITS.poolBackoffHours) {
        stalled.push({ wishId: wish.id, title: wish.title, idleHours: round1(idle) });
      }
    }
    if (wish.state === "待验收") {
      const anchor = acceptanceAnchorIso(wish);
      if (anchor === undefined) continue;
      const waiting = hoursBetween(anchor, input.nowIso);
      if (Number.isFinite(waiting) && waiting > UNVERIFIED_ALERT_HOURS) {
        unverified.push({
          wishId: wish.id,
          title: wish.title,
          waitingHours: round1(waiting),
          remainingHours: round1(LIMITS.acceptanceTimeoutHours - waiting),
        });
      }
    }
  }
  stalled.sort((a, b) => b.idleHours - a.idleHours);
  unverified.sort((a, b) => b.waitingHours - a.waitingHours);

  const notes: string[] = [];
  if (counts.collectErrors > 0) notes.push("本轮窗口内有 " + counts.collectErrors + " 次 collect 失败：先去查 lark-cli，别急着改流程");
  if (counts.admitted === 0 && counts.judgedNo > 0) notes.push("只有判否、没有入池：确认是噪声多，还是判定口径过严");
  if (input.observations.length === 0) notes.push("窗口内没有任何观察记录：先修事实层（report --outcome），否则后续指标都是空的");

  return {
    generatedAt: input.nowIso,
    windowHours: input.windowHours,
    counts: counts,
    ratios: { judgeNoPerAdmit: round1(counts.judgedNo / Math.max(1, counts.admitted)) },
    turns: {
      total: turnValues.reduce((sum, value) => sum + value, 0),
      p50: percentile(turnValues, 50),
      p95: percentile(turnValues, 95),
      max: max,
      maxWishId: maxWishId,
    },
    latency: {
      queueP50: percentile(queueValues, 50),
      queueP95: percentile(queueValues, 95),
      acceptP50: percentile(acceptValues, 50),
      acceptP95: percentile(acceptValues, 95),
    },
    stalled: stalled,
    unverified: unverified,
    notes: notes,
  };
}
