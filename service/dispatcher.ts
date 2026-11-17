/**
 * 派发器 — specs 04 §5、05 §2、01 的 FR-DP-*。
 *
 * 三条不可动摇的边界：
 *   1. SUBMISSION_UNKNOWN 是终态分支，**禁止自动重试** —— 必须转 BLOCKED 并交由 tracker 对账；
 *   2. 执行器自报成功不算验收通过（R23）；VALIDATING 必须过处理器交付物校验；
 *   3. 派发输入超过 dispatch_input_max_age 秒则放弃本次派发，重新入队（防陈旧输入）。
 */
import type { Store } from "../core/store/store.ts";
import { ulid, nowIso } from "../core/store/store.ts";
import { changeState, getIssue, type IssueRow } from "../core/domain/issue-repo.ts";
import { logicalRunKey } from "../core/domain/idempotency.ts";
import { acquireResourceLock, releaseResourceLock, acquireLease, releaseLease } from "../core/domain/effects.ts";
import { isRetryable, type ErrorCode } from "../core/domain/state-machine.ts";
import type { TaskExecutor, SubmitInput } from "../contracts/task-executor.ts";
import { resolveHandler } from "../task-handlers/registry.ts";

export interface DispatcherConfig {
  maxExecutionAttempts: number;
  retryBackoffSeconds: number[];
  dispatchInputMaxAgeSeconds: number;
  unknownSubmissionPolicy: "block_and_reconcile" | "fail";
  workspaceDir: string;
}

export interface TickResult {
  dispatched: string[];
  blocked: Array<{ issueId: string; reason: string }>;
  skipped: Array<{ issueId: string; reason: string }>;
}

function nextAttemptNo(store: Store, issueId: string): number {
  return (store.db.prepare("SELECT COUNT(*) n FROM runs WHERE issue_id = ?").get(issueId) as { n: number }).n + 1;
}

function backoffFor(cfg: DispatcherConfig, attemptNo: number): number {
  const idx = Math.min(Math.max(0, attemptNo - 1), cfg.retryBackoffSeconds.length - 1);
  return cfg.retryBackoffSeconds[idx] ?? 300;
}

function buildSubmitInput(issue: IssueRow, handlerId: string, runKey: string, cfg: DispatcherConfig): SubmitInput {
  return {
    logical_run_key: runKey,
    issue_id: issue.issue_id,
    handler_id: handlerId,
    task_category: issue.task_category,
    title: issue.title,
    description: issue.description,
    acceptance_criteria: JSON.parse(issue.acceptance_criteria) as string[],
    requested_deliverables: JSON.parse(issue.requested_deliverables) as string[],
    input_json: {},
    workspace_dir: cfg.workspaceDir,
  };
}

export async function tick(store: Store, instanceId: string, executors: Map<string, TaskExecutor>,
  executorId: string, cfg: DispatcherConfig): Promise<TickResult> {
  const ownerId = `dispatcher:${process.pid}`;
  // 单主租约：多实例/多进程下只有一个派发器在动（A16）
  if (!acquireLease(store, `dispatcher:${instanceId}`, ownerId, 120)) {
    return { dispatched: [], blocked: [], skipped: [{ issueId: "-", reason: "lease-held-by-another" }] };
  }
  const executor = executors.get(executorId);
  if (!executor) {
    releaseLease(store, `dispatcher:${instanceId}`, ownerId);
    return { dispatched: [], blocked: [], skipped: [{ issueId: "-", reason: `executor-not-found:${executorId}` }] };
  }

  const result: TickResult = { dispatched: [], blocked: [], skipped: [] };
  try {
    const due = store.db.prepare(
      "SELECT * FROM issues WHERE instance_id=? AND state='SCHEDULED' ORDER BY aging_level DESC, priority ASC, created_at ASC LIMIT 20"
    ).all(instanceId) as unknown as IssueRow[];

    for (const issue of due) {
      const handler = resolveHandler(issue.task_category as never);
      const attemptNo = nextAttemptNo(store, issue.issue_id);
      if (attemptNo > cfg.maxExecutionAttempts) {
        changeState(store, issue.issue_id, "FAILED", {
          actor: "system", eventType: "issue.failed", reasonCode: "RETRY_EXHAUSTED",
          patch: { result_summary: `重试次数已达上限 ${cfg.maxExecutionAttempts}` },
        });
        result.blocked.push({ issueId: issue.issue_id, reason: "retry-exhausted" });
        continue;
      }

      // 资源锁：绑定同一资产的工单不得并发（05 §3）
      const resourceKey = issue.bound_asset ?? `issue:${issue.issue_id}`;
      if (!acquireResourceLock(store, resourceKey, issue.issue_id)) {
        result.skipped.push({ issueId: issue.issue_id, reason: "resource-locked" });
        continue;
      }

      const runKey = logicalRunKey(issue.issue_id, attemptNo);
      const runId = ulid("run");
      const frozenAt = nowIso();

      // DISPATCHING 先落库，再提交 —— 崩溃后可凭 runs 表对账
      changeState(store, issue.issue_id, "DISPATCHING", {
        actor: "system", eventType: "issue.dispatching", reasonCode: "dispatcher.tick",
        detail: { run_id: runId, attempt_no: attemptNo, executor_id: executorId },
      });
      store.db.prepare(
        `INSERT INTO runs(run_id, issue_id, attempt_no, logical_run_key, state, executor_id,
           handler_id, input_frozen_at, input_json, created_at, updated_at)` +
        " VALUES (?,?,?,?,'PREPARED',?,?,?,?,?,?)"
      ).run(runId, issue.issue_id, attemptNo, runKey, executorId, handler.handlerId,
            frozenAt, JSON.stringify({ title: issue.title }), nowIso(), nowIso());

      const input = buildSubmitInput(issue, handler.handlerId, runKey, cfg);
      let outcome;
      try {
        store.db.prepare("UPDATE runs SET state='SUBMITTING', submitted_at=?, updated_at=? WHERE run_id=?")
          .run(nowIso(), nowIso(), runId);
        outcome = await executor.submit(input);
      } catch (err) {
        // 提交过程抛异常 = 提交结果不可知，绝不当成失败重试
        outcome = { accepted: false, error_code: "SUBMISSION_UNKNOWN" as ErrorCode,
          error_message: err instanceof Error ? err.message : String(err) };
      }

      if (!outcome.accepted) {
        const code = (outcome.error_code ?? "UPSTREAM_UNAVAILABLE") as ErrorCode;
        const isUnknown = code === "SUBMISSION_UNKNOWN";
        store.db.prepare("UPDATE runs SET state=?, error_code=?, error_message=?, finished_at=?, updated_at=? WHERE run_id=?")
          .run(isUnknown ? "SUBMISSION_UNKNOWN" : "FAILED", code, outcome.error_message ?? null, nowIso(), nowIso(), runId);
        releaseResourceLock(store, resourceKey, issue.issue_id);

        if (isUnknown) {
          // 唯一不自动重试的分支：转 BLOCKED 交给 tracker 对账
          changeState(store, issue.issue_id, "BLOCKED", {
            actor: "system", eventType: "issue.blocked", reasonCode: "SUBMISSION_UNKNOWN",
            patch: { blocked_reason: "提交结果不可知，等待对账确认（禁止自动重试）" },
            detail: { run_id: runId },
          });
          result.blocked.push({ issueId: issue.issue_id, reason: "submission-unknown" });
          continue;
        }

        if (isRetryable(code) && attemptNo < cfg.maxExecutionAttempts) {
          const delay = backoffFor(cfg, attemptNo);
          changeState(store, issue.issue_id, "RETRY_WAIT", {
            actor: "system", eventType: "run.retry_wait", reasonCode: code,
            patch: { scheduled_for: new Date(Date.now() + delay * 1000).toISOString() },
            detail: { attempt_no: attemptNo, delay_seconds: delay },
          });
        } else {
          changeState(store, issue.issue_id, "BLOCKED", {
            actor: "system", eventType: "issue.blocked", reasonCode: code,
            patch: { blocked_reason: outcome.error_message ?? code },
          });
          result.blocked.push({ issueId: issue.issue_id, reason: code });
        }
        continue;
      }

      // 受理成功
      store.db.prepare(
        "UPDATE runs SET state='RUNNING', external_task_id=?, started_at=?, updated_at=? WHERE run_id=?"
      ).run(outcome.external_task_id ?? null, nowIso(), nowIso(), runId);
      changeState(store, issue.issue_id, "RUNNING", {
        actor: "system", eventType: "run.started",
        patch: { started_at: nowIso() },
        detail: { run_id: runId, external_task_id: outcome.external_task_id },
      });
      result.dispatched.push(issue.issue_id);

      // derived 执行器在 submit 内已同步跑完，直接收结果
      if (outcome.external_task_id) {
        await settleRun(store, runId, issue.issue_id, outcome.external_task_id, input, executor, cfg, resourceKey);
      }
    }
  } finally {
    releaseLease(store, `dispatcher:${instanceId}`, ownerId);
  }
  return result;
}

/** 收结果 -> 校验 -> COMPLETED / AWAITING_ACCEPTANCE / 重试。 */
export async function settleRun(store: Store, runId: string, issueId: string, externalTaskId: string,
  input: SubmitInput, executor: TaskExecutor, cfg: DispatcherConfig, resourceKey: string): Promise<void> {
  const res = await executor.collectResult(externalTaskId, input);
  const issue = getIssue(store, issueId)!;
  const state = issue.state;
  releaseResourceLock(store, resourceKey, issueId);

  if (!res.success) {
    const code = (res.error_code ?? "INTERNAL_ERROR") as ErrorCode;
    store.db.prepare("UPDATE runs SET state='FAILED', error_code=?, error_message=?, finished_at=?, updated_at=? WHERE run_id=?")
      .run(code, res.error_message ?? null, nowIso(), nowIso(), runId);
    const attemptNo = (store.db.prepare("SELECT attempt_no n FROM runs WHERE run_id=?").get(runId) as { n: number }).n;
    if (isRetryable(code) && attemptNo < cfg.maxExecutionAttempts && state === "RUNNING") {
      const delay = backoffFor(cfg, attemptNo);
      changeState(store, issueId, "RETRY_WAIT", {
        actor: "system", eventType: "run.retry_wait", reasonCode: code,
        patch: { scheduled_for: new Date(Date.now() + delay * 1000).toISOString() },
      });
    } else if (state === "RUNNING") {
      changeState(store, issueId, "BLOCKED", {
        actor: "system", eventType: "issue.blocked", reasonCode: code,
        patch: { blocked_reason: res.error_message ?? code },
      });
    }
    return;
  }

  // 成功：先落结果，再进 VALIDATING
  store.db.prepare("UPDATE runs SET state='SUCCEEDED', finished_at=?, updated_at=? WHERE run_id=?")
    .run(nowIso(), nowIso(), runId);
  const deliverableType = res.deliverables[0]?.type ?? "structured";
  store.db.prepare(
    "INSERT INTO run_results(run_id, deliverable_type, payload_json, validated, created_at) VALUES (?,?,?,0,?)" +
    " ON CONFLICT(run_id) DO UPDATE SET payload_json=excluded.payload_json"
  ).run(runId, deliverableType, JSON.stringify(res.deliverables), nowIso());

  changeState(store, issueId, "VALIDATING", {
    actor: "system", eventType: "run.succeeded", detail: { run_id: runId },
  });
  validateAndSettle(store, runId, issueId, res.deliverables, cfg);
}

/** R23：执行器自报成功必须再过交付物校验，校验不过一律不得 COMPLETED。 */
export function validateAndSettle(store: Store, runId: string, issueId: string,
  deliverables: Array<{ type: string; payload: unknown }>, _cfg: DispatcherConfig): void {
  const issue = getIssue(store, issueId)!;
  const handler = resolveHandler(issue.task_category as never);
  const check = handler.validate({ deliverables });

  if (!check.valid) {
    store.db.prepare("UPDATE run_results SET validated=0, validation_error=? WHERE run_id=?")
      .run(check.reason ?? "交付物校验不通过", runId);
    store.db.prepare("UPDATE runs SET state='FAILED', error_code='VALIDATION_FAILED', error_message=?, updated_at=? WHERE run_id=?")
      .run(check.reason ?? null, nowIso(), runId);
    // specs 03 T11：VALIDATING -> FAILED（验收不通过且不可重试）。
    // 交付物内容不合规属于确定性失败，重跑同样结果，因此不进 RETRY_WAIT。
    changeState(store, issueId, "FAILED", {
      actor: "system", eventType: "issue.failed", reasonCode: "ACCEPTANCE_FAILED",
      patch: { result_summary: `交付物校验不通过：${check.reason}` },
    });
    return;
  }

  store.db.prepare("UPDATE run_results SET validated=1, validation_error=NULL WHERE run_id=?").run(runId);

  const urls = deliverables
    .filter(d => d.type === "link" && typeof d.payload === "string")
    .map(d => d.payload as string);
  const summary = deliverables
    .filter(d => d.type === "text" && typeof d.payload === "string")
    .map(d => d.payload as string).join("\n").slice(0, 2000);

  const needsHuman = issue.acceptance_mode === "human" || handler.defaultAcceptanceMode === "human";
  const done = {
    actor: "system" as const,
    eventType: "issue.awaiting_acceptance",
    patch: {
      result_summary: summary || `交付物：${deliverables.map(d => d.type).join(",")}`,
      artifact_urls: JSON.stringify(urls),
    },
    effects: [{ dedupeKey: `notify:${issueId}:completed`, effectType: "notify.completed", payload: { issueId } }],
  };

  if (needsHuman) {
    changeState(store, issueId, "AWAITING_ACCEPTANCE", done);
  } else {
    changeState(store, issueId, "COMPLETED", {
      ...done,
      eventType: "issue.completed",
      patch: { ...done.patch, completed_at: nowIso() },
    });
  }
}
