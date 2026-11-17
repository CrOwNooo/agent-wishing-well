/**
 * 调度器 — specs 06 §2、01 的 FR-SC-*。
 * 按优先级/老化/上限选出可派工单，BACKLOG -> SCHEDULED。
 */
import type { Store } from "../core/store/store.ts";
import { ulid, nowIso } from "../core/store/store.ts";
import { changeState, listIssues } from "../core/domain/issue-repo.ts";
import { acquireLease } from "../core/domain/effects.ts";

export interface SchedulerConfig {
  agingDaysPerLevel: number;
  maxConcurrentRuns: number;
  dispatchInputMaxAgeSeconds: number;
}

export interface ScanResult {
  scanId: string;
  selected: string[];
  skipped: Array<{ issueId: string; reason: string }>;
}

function activeRunCount(store: Store): number {
  return (store.db.prepare(
    "SELECT COUNT(*) n FROM runs WHERE state IN ('PREPARED','SUBMITTING','SUBMISSION_UNKNOWN','RUNNING','CANCEL_REQUESTED')"
  ).get() as { n: number }).n;
}

/** 老化升级：等待越久优先级越高（A15 长尾不被饿死）。 */
function computeAgingLevel(createdAt: string, agingDaysPerLevel: number): number {
  const days = (Date.now() - new Date(createdAt).getTime()) / 86_400_000;
  return Math.floor(Math.max(0, days) / Math.max(1, agingDaysPerLevel));
}

export function runScan(store: Store, instanceId: string, cfg: SchedulerConfig, slot: string): ScanResult {
  return store.transaction(() => {
    // 同一时间槽只扫一次（cron 重复触发是幂等的）
    const existing = store.db.prepare("SELECT scan_id FROM scheduler_runs WHERE slot = ?").get(slot) as { scan_id: string } | undefined;
    if (existing) return { scanId: existing.scan_id, selected: [], skipped: [{ issueId: "-", reason: "duplicate-slot" }] };

    const scanId = ulid("scn");
    store.db.prepare(
      "INSERT INTO scheduler_runs(scan_id, slot, started_at, selected_count, detail_json) VALUES (?,?,?,0,'{}')"
    ).run(scanId, slot, nowIso());

    // 老化等级先回写，供排序使用
    const backlog = listIssues(store, instanceId, { state: "BACKLOG", limit: 500 });
    for (const i of backlog) {
      const lvl = computeAgingLevel(i.created_at, cfg.agingDaysPerLevel);
      if (lvl !== i.aging_level) {
        store.db.prepare("UPDATE issues SET aging_level=?, updated_at=? WHERE issue_id=?").run(lvl, nowIso(), i.issue_id);
      }
    }

    const capacity = Math.max(0, cfg.maxConcurrentRuns - activeRunCount(store));
    const skipped: Array<{ issueId: string; reason: string }> = [];
    const candidates = listIssues(store, instanceId, { state: "BACKLOG", limit: 500 })
      .filter(i => {
        // A05：dispatch_eligible=false 的工单不得被派发
        if (i.dispatch_eligible !== 1) { skipped.push({ issueId: i.issue_id, reason: "dispatch_eligible=false" }); return false; }
        if (i.scheduled_for && i.scheduled_for > nowIso()) { skipped.push({ issueId: i.issue_id, reason: "not-due" }); return false; }
        return true;
      })
      // 优先级升序（1 最高）+ 老化等级降序 + 先到先得
      .sort((a, b) => (a.aging_level - b.aging_level) || (a.priority - b.priority) || a.created_at.localeCompare(b.created_at));

    const selected: string[] = [];
    for (const cand of candidates) {
      if (selected.length >= capacity) { skipped.push({ issueId: cand.issue_id, reason: "capacity" }); continue; }
      changeState(store, cand.issue_id, "SCHEDULED", {
        actor: "system", eventType: "issue.scheduled", reasonCode: "scheduler.scan",
        patch: { aging_level: computeAgingLevel(cand.created_at, cfg.agingDaysPerLevel) },
      });
      selected.push(cand.issue_id);
    }

    store.db.prepare("UPDATE scheduler_runs SET finished_at=?, selected_count=?, detail_json=? WHERE scan_id=?")
      .run(nowIso(), selected.length, JSON.stringify({ skipped }), scanId);

    return { scanId, selected, skipped };
  });
}

/** RETRY_WAIT 到期回流 SCHEDULED（T11）。 */
export function releaseRetryWaits(store: Store, instanceId: string): number {
  const rows = store.db.prepare(
    "SELECT issue_id FROM issues WHERE instance_id=? AND state='RETRY_WAIT' AND (scheduled_for IS NULL OR scheduled_for <= ?)"
  ).all(instanceId, nowIso()) as Array<{ issue_id: string }>;
  for (const r of rows) {
    changeState(store, r.issue_id, "SCHEDULED", { actor: "system", eventType: "issue.scheduled", reasonCode: "retry-backoff-elapsed" });
  }
  return rows.length;
}
