// collect 的窗口回补状态：<dataDir>/collect-backfill.json
//
// 为什么需要它（WW-E53CAAED）：collect 的时间窗是按「现在往前 90 分钟」算的，本身无状态。
// 但会话目录拉不到时整轮直接放弃，那一轮什么都没扫 —— 虽然下一轮的 90 分钟窗会盖住它，
// 只要失败持续得比窗口长（线上是连续 6 次 2200），窗口左端就会一路往前跑，最早那批消息永远补不回来。
// 所以：失败时把「该从哪一刻起补」记下来，下一轮（乃至恢复后的第一轮）把左端拉回到那一刻；成功后清掉。
// 只存一个 ISO 时刻，不存消息、不存游标 —— 幂等仍靠 message_id 派生的需求 id。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface BackfillState {
  pendingSince: string; // 尚未补扫的最早时刻（ISO 8601）
}

// 回补上限：再久也不把一轮的窗口拉到无穷大（一轮扫太多会话会把 5 分钟的节奏拖垮）。
// 6 小时 = 90 分钟窗的 4 倍，足够覆盖一次连续失败；更早的缺口由日志留痕、人工兜。
export const MAX_BACKFILL_HOURS = 6;

export function backfillPath(dataDir: string): string {
  return join(dataDir, "collect-backfill.json");
}

export function readPendingSince(dataDir: string): string | undefined {
  const path = backfillPath(dataDir);
  if (!existsSync(path)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const value = (parsed as Record<string, unknown>)["pendingSince"];
    if (typeof value !== "string" || value.trim() === "") return undefined;
    return Number.isFinite(Date.parse(value)) ? value : undefined;
  } catch {
    return undefined;
  }
}

// 只往更早的方向推：连续失败多次时保留最早那一刻，不许被后来的失败时刻盖掉。
export function markPendingSince(dataDir: string, iso: string): void {
  if (!Number.isFinite(Date.parse(iso))) return;
  const existing = readPendingSince(dataDir);
  if (existing !== undefined && Date.parse(existing) <= Date.parse(iso)) return;
  mkdirSync(dataDir, { recursive: true });
  const state: BackfillState = { pendingSince: iso };
  writeFileSync(backfillPath(dataDir), JSON.stringify(state), "utf8");
}

export function clearPendingSince(dataDir: string): void {
  const path = backfillPath(dataDir);
  if (!existsSync(path)) return;
  try {
    rmSync(path, { force: true });
  } catch {
    // 清不掉不影响本轮：下一轮还会再试一次，最坏是多扫一段重叠窗口（幂等由 message_id 派生保证）
  }
}

// 把窗口左端拉回到 pendingSince，并夹住回补上限。返回值就是本轮真正要用的左端。
export function applyBackfill(startIso: string, pendingSince: string | undefined, endIso: string): string {
  if (pendingSince === undefined) return startIso;
  const pending = Date.parse(pendingSince);
  const start = Date.parse(startIso);
  if (!Number.isFinite(pending) || !Number.isFinite(start)) return startIso;
  if (pending >= start) return startIso;
  const end = Date.parse(endIso);
  const floor = Number.isFinite(end) ? end - MAX_BACKFILL_HOURS * 3600000 : pending;
  return new Date(Math.max(pending, floor)).toISOString();
}
