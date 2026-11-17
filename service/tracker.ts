/**
 * 跟踪器 — specs 04 §6、05 §6、01 的 FR-TK-*。
 *
 * 职责：把 runs 表里的在途运行与执行器侧的真实状态对账，并修复不一致。
 * 关键约束（R23/R24 同族）：对账只依据执行器可观测的事实，不推测。
 *   - SUBMISSION_UNKNOWN：执行器不可查证 -> 保持 BLOCKED，绝不擅自判失败或重派；
 *   - BLOCKED 且已有 external_task_id：找回原运行（T14/T20），不是重新派发；
 *   - derived 执行器无状态查询能力时，明确返回 unknown，不做假推断。
 */
import type { Store } from "../core/store/store.ts";
import { nowIso } from "../core/store/store.ts";
import { changeState, getIssue, type IssueRow } from "../core/domain/issue-repo.ts";
import { releaseResourceLock } from "../core/domain/effects.ts";
import { acquireLease, releaseLease } from "../core/domain/effects.ts";
import type { TaskExecutor } from "../contracts/task-executor.ts";
import { settleRun } from "./dispatcher.ts";
import { resolveHandler } from "../task-handlers/registry.ts";

export interface TrackerConfig {
  maxExecutionAttempts: number;
  retryBackoffSeconds: number[];
  dispatchInputMaxAgeSeconds: number;
  unknownSubmissionPolicy: "block_and_reconcile" | "fail";
  workspaceDir: string;
}

export interface ReconcileResult {
  examined: number;
  recovered: string[];
  stillUnknown: string[];
  closed: string[];
}

interface RunRow {
  run_id: string; issue_id: string; attempt_no: number; state: string;
  external_task_id: string | null; executor_id: string; handler_id: string;
}

export async function reconcile(store: Store, instanceId: string,
  executors: Map<string, TaskExecutor>, cfg: TrackerConfig): Promise<ReconcileResult> {
  const ownerId = `tracker:${process.pid}`;
  if (!acquireLease(store, `tracker:${instanceId}`, ownerId, 120)) {
    return { examined: 0, recovered: [], stillUnknown: [], closed: [] };
  }
  const out: ReconcileResult = { examined: 0, recovered: [], stillUnknown: [], closed: [] };
  try {
    const live = store.db.prepare(
      "SELECT * FROM runs WHERE state IN ('SUBMITTED','SUBMITTING','SUBMISSION_UNKNOWN','RUNNING','CANCEL_REQUESTED')"
    ).all() as unknown as RunRow[];

    for (const run of live) {
      out.examined++;
      const executor = executors.get(run.executor_id);
      if (!executor) continue;

      // 1) 卡在 SUBMITTING 的运行：进程可能已崩溃，提交结果不可知
      if (run.state === "SUBMITTING") {
        const ageSec = (Date.now() - new Date(
          (store.db.prepare("SELECT updated_at u FROM runs WHERE run_id=?").get(run.run_id) as { u: string }).u
        ).getTime()) / 1000;
        if (ageSec > 120) {
          store.db.prepare("UPDATE runs SET state='SUBMISSION_UNKNOWN', updated_at=? WHERE run_id=?")
            .run(nowIso(), run.run_id);
          const issue = getIssue(store, run.issue_id);
          if (issue && issue.state === "DISPATCHING") {
            changeState(store, run.issue_id, "BLOCKED", {
              actor: "tracker", eventType: "issue.blocked", reasonCode: "SUBMISSION_UNKNOWN",
              patch: { blocked_reason: "提交过程中断，执行结果不可知（禁止自动重试）" },
            });
          }
          out.stillUnknown.push(run.issue_id);
        }
        continue;
      }

      // 2) 有句柄的运行：查执行器真实状态
      if (!run.external_task_id) {
        out.stillUnknown.push(run.issue_id);
        continue;
      }
      if (!executor.capabilities.canQueryStatus) {
        // derived / mock：无法查证。不推测、不擅自收尾。
        out.stillUnknown.push(run.issue_id);
        continue;
      }
      const status = await executor.getStatus(run.external_task_id);
      if (!status.known) {
        out.stillUnknown.push(run.issue_id);
        continue;
      }

      const issue: IssueRow | undefined = getIssue(store, run.issue_id);
      if (!issue) continue;
      const input = {
        logical_run_key: `${run.issue_id}#${run.attempt_no}`,
        issue_id: issue.issue_id, issue, handler_id: run.handler_id,
        task_category: issue.task_category, title: issue.title, description: issue.description,
        acceptance_criteria: JSON.parse(issue.acceptance_criteria) as string[],
        requested_deliverables: JSON.parse(issue.requested_deliverables) as string[],
        input_json: {}, workspace_dir: cfg.workspaceDir,
      } as never;

      if (status.state === "SUCCEEDED") {
        if (issue.state === "RUNNING") {
          const resourceKey = issue.bound_asset ?? `issue:${issue.issue_id}`;
          releaseResourceLock(store, resourceKey, issue.issue_id);
          store.db.prepare("UPDATE runs SET state='SUCCEEDED', finished_at=?, updated_at=? WHERE run_id=?")
            .run(nowIso(), nowIso(), run.run_id);
          changeState(store, issue.issue_id, "VALIDATING", {
            actor: "tracker", eventType: "run.succeeded_candidate", detail: { run_id: run.run_id },
          });
          const res = await executor.collectResult(run.external_task_id, input);
          const handler = resolveHandler(issue.task_category as never);
          const check = handler.validate({ deliverables: res.deliverables });
          if (check.valid) {
            changeState(store, issue.issue_id, "AWAITING_ACCEPTANCE", {
              actor: "tracker", eventType: "issue.awaiting_acceptance",
              patch: { result_summary: (res.deliverables[0]?.payload as string) ?? "" },
            });
          } else {
            changeState(store, issue.issue_id, "FAILED", {
              actor: "tracker", eventType: "issue.failed", reasonCode: "ACCEPTANCE_FAILED",
              patch: { result_summary: `交付物校验不通过：${check.reason}` },
            });
          }
          out.closed.push(issue.issue_id);
        }
        continue;
      }

      if (status.state === "FAILED" && issue.state === "RUNNING") {
        const code = status.error_code ?? "INTERNAL_ERROR";
        store.db.prepare("UPDATE runs SET state='FAILED', error_code=?, finished_at=?, updated_at=? WHERE run_id=?")
          .run(code, nowIso(), nowIso(), run.run_id);
        const resourceKey = issue.bound_asset ?? `issue:${issue.issue_id}`;
        releaseResourceLock(store, resourceKey, issue.issue_id);
        changeState(store, issue.issue_id, "BLOCKED", {
          actor: "tracker", eventType: "issue.blocked", reasonCode: code,
          patch: { blocked_reason: status.error_message ?? code },
        });
        out.closed.push(issue.issue_id);
      }
    }

    // 3) BLOCKED 但仍有可用句柄：找回原运行（T14/T20），不重派
    const blocked = store.db.prepare(
      "SELECT * FROM runs WHERE state='SUBMISSION_UNKNOWN'"
    ).all() as unknown as RunRow[];
    for (const run of blocked) {
      const executor = executors.get(run.executor_id);
      if (!executor || !executor.capabilities.canLookupByKey || !run.external_task_id) continue;
      const found = await executor.lookupByKey(`${run.issue_id}#${run.attempt_no}`);
      // LookupOutcome 以 kind 判别；只有 FOUND 分支带 external_task_id
      if (found.kind !== "FOUND") continue;
      const issue = getIssue(store, run.issue_id);
      if (!issue || issue.state !== "BLOCKED") continue;
      store.db.prepare("UPDATE runs SET state='RUNNING', updated_at=? WHERE run_id=?").run(nowIso(), run.run_id);
      changeState(store, issue.issue_id, "RUNNING", {
        actor: "tracker", eventType: "run.recovered",
        detail: { run_id: run.run_id, external_task_id: found.external_task_id },
      });
      out.recovered.push(issue.issue_id);
    }
  } finally {
    releaseLease(store, `tracker:${instanceId}`, ownerId);
  }
  return out;
}
