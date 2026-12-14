// 观察账：<dataDir>/rsi/observations.jsonl —— RSI 的事实层。
//
// 与 runs.jsonl 的分工：runs.jsonl 记「我们执行了什么命令」，这里记「这条需求进展到哪了」。
// 同一套一致性策略：只追加、不整体重写、坏行跳过、补换行封住残行。
//
// 一条硬规则：**outcome 没变就不追加**。重复写同一个 outcome 会把观察账变成又一份噪声台账，
// 而且会让「最近进展时刻」被反复刷新 —— 那正是线上那条一天被写 202 次的需求从未触发停滞自愈的原因。

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { WishOutcome, WishState } from "../types.ts";
import type { TaskClass } from "../domain/task-class.ts";
import { countsAsProgress } from "../domain/outcome.ts";
import { endsWithNewline } from "../log.ts";

// 单次读取上限：一天最多几十条，5000 条够用一个月；上限存在的意义是让读取开销与文件长度无关。
const READ_LIMIT = 5000;

export interface Observation {
  ts: string;
  wishId: string;
  outcome: WishOutcome;
  state?: WishState; // 写下这条时的状态
  class?: TaskClass; // 任务类别（决定能不能自动改）
  evidence?: string[]; // 证据指针：文件、链接、查询 id —— 没有证据的 ready 不算验证过
  needs?: string; // 在等谁：person / data / ci
  note?: string;
}

function rsiDir(dataDir: string): string {
  return join(dataDir, "rsi");
}

export function observationsPath(dataDir: string): string {
  return join(rsiDir(dataDir), "observations.jsonl");
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((x) => typeof x === "string");
}

// 只做形状判定，不做业务校验：判不成就跳过，绝不抛。
function toObservation(parsed: unknown): Observation | undefined {
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const fields = parsed as Record<string, unknown>;
  const ts = fields["ts"];
  const wishId = fields["wishId"];
  const outcome = fields["outcome"];
  if (typeof ts !== "string" || typeof wishId !== "string" || wishId === "") return undefined;
  if (typeof outcome !== "string" || outcome === "") return undefined;
  const obs: Observation = { ts: ts, wishId: wishId, outcome: outcome as WishOutcome };
  const state = fields["state"];
  if (typeof state === "string" && state !== "") obs.state = state as WishState;
  const taskClass = fields["class"];
  if (typeof taskClass === "string" && taskClass !== "") obs.class = taskClass as TaskClass;
  const evidence = fields["evidence"];
  if (isStringArray(evidence)) obs.evidence = evidence;
  const needs = fields["needs"];
  if (typeof needs === "string" && needs !== "") obs.needs = needs;
  const note = fields["note"];
  if (typeof note === "string" && note !== "") obs.note = note;
  return obs;
}

export function appendObservation(dataDir: string, obs: Observation): boolean {
  try {
    mkdirSync(rsiDir(dataDir), { recursive: true });
    const filePath = observationsPath(dataDir);
    const line = JSON.stringify(obs) + "\n";
    appendFileSync(filePath, endsWithNewline(filePath) ? line : "\n" + line, "utf8");
    return true;
  } catch {
    // 记账失败不回滚业务动作：观察账缺一条顶多让指标少一点，不能让 update 因此失败。
    return false;
  }
}

export function readObservations(dataDir: string, limit?: number): Observation[] {
  const filePath = observationsPath(dataDir);
  if (!existsSync(filePath)) return [];
  let lines: string[];
  try {
    lines = readFileSync(filePath, "utf8").split("\n");
  } catch {
    return [];
  }
  const cap = limit === undefined ? READ_LIMIT : Math.max(0, limit);
  const start = Math.max(0, lines.length - cap);
  const out: Observation[] = [];
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // 半行 / 截断行
    }
    const obs = toObservation(parsed);
    if (obs !== undefined) out.push(obs);
  }
  return out;
}

export function lastObservationOf(dataDir: string, wishId: string): Observation | undefined {
  const all = readObservations(dataDir);
  for (let index = all.length - 1; index >= 0; index -= 1) {
    const obs = all[index];
    if (obs !== undefined && obs.wishId === wishId) return obs;
  }
  return undefined;
}

// 「最近真有进展」的时刻：只看算作进展的 outcome，不看写了多少次。
export function lastProgressAtOf(dataDir: string, wishId: string): string | undefined {
  const all = readObservations(dataDir);
  for (let index = all.length - 1; index >= 0; index -= 1) {
    const obs = all[index];
    if (obs !== undefined && obs.wishId === wishId && countsAsProgress(obs.outcome)) return obs.ts;
  }
  return undefined;
}

// 把 lastProgressAt 灌回本轮拉到的需求上：停滞判定与 pool 退避都读这个字段。
// 不灌的后果是两条规则永远只认 updatedAt —— 也就是永远不触发。
export function hydrateProgress(wishes: { id: string; lastProgressAt?: string }[], lookup: (wishId: string) => string | undefined): void {
  for (const wish of wishes) {
    const progress = lookup(wish.id);
    if (progress !== undefined) wish.lastProgressAt = progress;
  }
}
