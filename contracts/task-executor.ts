/**
 * TaskExecutor 契约 — specs 04 §2。所有执行器实现此接口。
 *
 * 能力等级（specs 04 §3）来自实测，不是假设：
 *   native  — 有对外任务句柄，可查询状态、可取消；
 *   derived — 只能提交与会话恢复，状态靠本地记录 + 结果对账推导；
 *   mock    — 仅测试用，禁止上线。
 *
 * 实测结论（2026-11-02）：dsh headless 无状态查询/取消 API，退出码恒为 0，
 * 因此 DSH 执行器为 derived；A21/A22/A26 走 specs 预留的降级口径。
 */
import type { Deliverable } from "./protocol.ts";
import type { ErrorCode } from "./domain-types.ts";

export type CapabilityLevel = "native" | "derived" | "mock";

export interface ExecutorCapabilities {
  level: CapabilityLevel;
  canCancel: boolean;
  canQueryStatus: boolean;
  canLookupByKey: boolean;
  supportsResume: boolean;
  /** 提交结果不可知时执行器是否仍可安全重试（false 表示必须转 SUBMISSION_UNKNOWN）。 */
  safeToRetryOnUnknown: boolean;
}

export interface SubmitInput {
  logical_run_key: string;
  issue_id: string;
  handler_id: string;
  task_category: string;
  title: string;
  description: string;
  acceptance_criteria: string[];
  requested_deliverables: string[];
  input_json: Record<string, unknown>;
  workspace_dir: string;
}

export interface SubmitOutcome {
  /** 执行器是否确认受理（未确认 ⇒ SUBMISSION_UNKNOWN）。 */
  accepted: boolean;
  external_task_id?: string;
  error_code?: ErrorCode;
  error_message?: string;
}

export type LookupOutcome =
  | { kind: "FOUND"; state: RunStateLike; external_task_id?: string }
  | { kind: "NOT_FOUND"; confirmed: true }
  | { kind: "UNKNOWN"; reason: string };

export type RunStateLike = "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";

export interface RunStatusOutcome {
  known: boolean;
  state?: RunStateLike;
  error_code?: ErrorCode;
  error_message?: string;
  reason?: string;
}

export interface ExecutorResult {
  success: boolean;
  deliverables: Deliverable[];
  error_code?: ErrorCode;
  error_message?: string;
  /** 执行器自报成功但交付物不可解析时为 false —— 不得据此判定验收通过（R23）。 */
  resultValid: boolean;
}

export interface TaskExecutor {
  readonly executorId: string;
  readonly capabilities: ExecutorCapabilities;
  submit(input: SubmitInput): Promise<SubmitOutcome>;
  lookupByKey(logicalRunKey: string): Promise<LookupOutcome>;
  getStatus(externalTaskId: string): Promise<RunStatusOutcome>;
  cancel(externalTaskId: string): Promise<{ cancelled: boolean; reason?: string }>;
  collectResult(externalTaskId: string, input: SubmitInput): Promise<ExecutorResult>;
}
