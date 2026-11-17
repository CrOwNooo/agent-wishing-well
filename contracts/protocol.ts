/**
 * 统一协议契约 — specs 04 §1（§8.2 逻辑操作 + §8.3 请求信封）。
 * 所有字段名均为拟建，不是已验证的原生命令。
 */
import type { AssessmentVerdict, IssueState, RunState, ErrorCode } from "./domain-types.ts";

export const SCHEMA_VERSION = "aim.request.v1";

export type TaskCategory = "dashboard" | "data_extract" | "data_process" | "consulting" | "general";
export const TASK_CATEGORIES: TaskCategory[] = ["dashboard", "data_extract", "data_process", "consulting", "general"];

export type RequestType = "new" | "supplement" | "cancel" | "accept" | "retry" | "reopen" | "unblock" | "query";

export type ActorType = "human" | "agent" | "service" | "operator";

export interface RequestContext {
  actor_type: ActorType;
  actor_id: string;
  on_behalf_of?: string;
  chat_id?: string;
  thread_id?: string;
  message_id?: string;
}

export interface Deliverable {
  type: "text" | "structured" | "file" | "dataset" | "link";
  payload: unknown;
}

export interface RequestPayload {
  type: RequestType;
  task_category?: TaskCategory;
  title?: string;
  description?: string;
  requested_deliverables?: string[];
  acceptance_criteria?: string[];
  issue_id?: string;
  proposal_id?: string;
  reason?: string;
  extra?: Record<string, unknown>;
}

export interface RequestEnvelope {
  schema_version: string;
  request_id: string;
  instance_id: string;
  idempotency_key: string;
  context: RequestContext;
  payload: RequestPayload;
}

export type Operations =
  | "proposal.create" | "proposal.supplement" | "proposal.assess" | "proposal.admit"
  | "issue.get" | "issue.list" | "issue.change" | "issue.cancel" | "issue.retry"
  | "issue.reopen" | "issue.unblock" | "issue.accept"
  | "scheduler.scan" | "dispatcher.tick" | "tracker.reconcile"
  | "ops.pause" | "ops.resume" | "ops.doctor";

export const OPERATIONS: Operations[] = [
  "proposal.create", "proposal.supplement", "proposal.assess", "proposal.admit",
  "issue.get", "issue.list", "issue.change", "issue.cancel", "issue.retry",
  "issue.reopen", "issue.unblock", "issue.accept",
  "scheduler.scan", "dispatcher.tick", "tracker.reconcile",
  "ops.pause", "ops.resume", "ops.doctor",
];

export interface ApiResult<T = unknown> {
  ok: boolean;
  request_id: string;
  error_code?: ErrorCode;
  error_message?: string;
  data?: T;
}

export function ok<T>(requestId: string, data: T): ApiResult<T> {
  return { ok: true, request_id: requestId, data };
}

export function fail(requestId: string, code: ErrorCode, message: string): ApiResult {
  return { ok: false, request_id: requestId, error_code: code, error_message: message };
}

export interface IssueSummary {
  issue_id: string;
  title: string;
  state: IssueState;
  task_category: TaskCategory;
  priority: number;
  aging_level: number;
  due_at?: string;
  blocked_reason?: string;
  acceptance_mode: string;
}

export interface ProposalSummary {
  proposal_id: string;
  state: string;
  title: string;
  task_category: TaskCategory;
  verdict?: AssessmentVerdict;
}

export interface RunSummary {
  run_id: string;
  issue_id: string;
  attempt_no: number;
  state: RunState;
  executor_id: string;
  error_code?: ErrorCode;
}
