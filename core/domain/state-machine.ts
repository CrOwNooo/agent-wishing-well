/**
 * 状态机 — specs 03 §6.2 的 12 个正式工单状态 + T01~T22 转移表。
 * 状态枚举逐字取自需求文档 §7.2，PAUSED/HANDED_OFF 不是正式工单状态。
 *
 * 类型下沉：契约层要能独立发布，不能依赖未发布的 core/，所以 IssueState / RunState /
 * AssessmentVerdict / ErrorCode 四个类型名定义在 contracts/domain-types.ts，这里原样再导出。
 * 下面这 4 张运行时表仍留在本文件，消费方（service/*、task-handlers/*）取用路径与签名不变。
 */

import type { AssessmentVerdict, ErrorCode, IssueState, RunState } from "../../contracts/domain-types.ts";

export type { AssessmentVerdict, ErrorCode, IssueState, RunState };

export const ISSUE_STATES = [
  "BACKLOG", "SCHEDULED", "DISPATCHING", "RUNNING", "VALIDATING",
  "AWAITING_ACCEPTANCE", "RETRY_WAIT", "BLOCKED", "CANCEL_REQUESTED",
  "COMPLETED", "FAILED", "CANCELLED",
] as const;

export const TERMINAL_STATES: IssueState[] = ["COMPLETED", "FAILED", "CANCELLED"];

export const PROPOSAL_STATES = [
  "RECEIVED", "ASSESSING", "NEED_INFO", "DEFERRED", "REJECTED",
  "DUPLICATE", "ADMITTED", "WITHDRAWN", "EXPIRED",
] as const;
export type ProposalState = (typeof PROPOSAL_STATES)[number];

export const RUN_STATES = [
  "PREPARED", "SUBMITTING", "SUBMISSION_UNKNOWN", "RUNNING",
  "SUCCEEDED", "FAILED", "CANCEL_REQUESTED", "CANCELLED",
] as const;

export const ASSESSMENT_VERDICTS = ["ADMIT", "NEED_INFO", "DEFER", "REJECT", "DUPLICATE"] as const;

export const ERROR_CODES = [
  "INVALID_STATE", "STATE_TRANSITION_INVALID", "PERMISSION_DENIED",
  "VALIDATION_FAILED", "CAPABILITY_UNAVAILABLE", "RESOURCE_LOCKED",
  "TOO_MANY_IN_FLIGHT", "UPSTREAM_UNAVAILABLE", "UPSTREAM_REJECTED",
  "SUBMISSION_UNKNOWN", "ASSESSMENT_EXPIRED", "VERSION_CONFLICT",
  "HANDLER_NOT_FOUND", "INSTANCE_MISMATCH", "CAPABILITY_DISABLED",
  "ACCEPTANCE_FAILED", "CONTRACT_INVALID", "CREDENTIAL_UNAVAILABLE",
  "DUPLICATE_REQUEST", "INTERNAL_ERROR",
] as const;

/**
 * SUBMISSION_UNKNOWN 是唯一禁止自动重试的错误码（05 §2、specs 04 §5）。
 */
export const NON_RETRYABLE_CODES: ErrorCode[] = [
  "SUBMISSION_UNKNOWN", "PERMISSION_DENIED", "CAPABILITY_UNAVAILABLE",
  "VALIDATION_FAILED", "INSTANCE_MISMATCH", "CREDENTIAL_UNAVAILABLE",
  "CONTRACT_INVALID", "HANDLER_NOT_FOUND", "CAPABILITY_DISABLED",
  "STATE_TRANSITION_INVALID", "INVALID_STATE", "ASSESSMENT_EXPIRED",
  "UPSTREAM_REJECTED", "ACCEPTANCE_FAILED",
];

export function isRetryable(code: ErrorCode): boolean {
  return !NON_RETRYABLE_CODES.includes(code);
}

export interface TransitionRule {
  id: string;
  from: IssueState | IssueState[];
  to: IssueState;
  actor: "human" | "system" | "tracker";
  event: string;
}

/** T01~T22：完整转移表（specs 03 §6.4）。 */
export const TRANSITIONS: TransitionRule[] = [
  { id: "T01", from: "BACKLOG",    to: "SCHEDULED",           actor: "system",  event: "issue.scheduled" },
  { id: "T02", from: "SCHEDULED",  to: "DISPATCHING",        actor: "system",  event: "issue.dispatching" },
  { id: "T03", from: "DISPATCHING", to: "RUNNING",            actor: "system",  event: "run.started" },
  { id: "T04", from: "DISPATCHING", to: "BLOCKED",            actor: "system",  event: "issue.blocked" },
  { id: "T05", from: "RUNNING",    to: "VALIDATING",         actor: "system",  event: "run.succeeded" },
  { id: "T06", from: "VALIDATING", to: "COMPLETED",          actor: "system",  event: "issue.completed" },
  { id: "T07", from: "VALIDATING", to: "AWAITING_ACCEPTANCE", actor: "system", event: "issue.awaiting_acceptance" },
  { id: "T08", from: "AWAITING_ACCEPTANCE", to: "COMPLETED", actor: "human",   event: "issue.completed" },
  { id: "T09", from: "RUNNING",    to: "RETRY_WAIT",         actor: "system",  event: "run.retry_wait" },
  { id: "T10", from: "VALIDATING", to: "RETRY_WAIT",         actor: "system",  event: "run.retry_wait" },
  { id: "T11", from: "VALIDATING", to: "FAILED",             actor: "system",  event: "issue.failed" },
  { id: "T11b", from: "RETRY_WAIT", to: "SCHEDULED",         actor: "system",  event: "issue.scheduled" },
  { id: "T12", from: "RUNNING",    to: "BLOCKED",            actor: "system",  event: "issue.blocked" },
  { id: "T13", from: "BLOCKED",    to: "SCHEDULED",          actor: "human",   event: "issue.unblocked" },
  { id: "T13b", from: "BLOCKED",   to: "FAILED",             actor: "human",   event: "issue.failed" },
  { id: "T14", from: "BLOCKED",    to: "RUNNING",            actor: "tracker", event: "run.recovered" },
  { id: "T15", from: "SCHEDULED",  to: "CANCELLED",          actor: "human",   event: "issue.cancelled" },
  { id: "T16", from: "RUNNING",    to: "CANCEL_REQUESTED",   actor: "human",   event: "issue.cancel_requested" },
  { id: "T17", from: "CANCEL_REQUESTED", to: "CANCELLED",    actor: "system",  event: "issue.cancelled" },
  { id: "T18", from: "VALIDATING", to: "AWAITING_ACCEPTANCE", actor: "system", event: "issue.awaiting_acceptance" },
  { id: "T19", from: "AWAITING_ACCEPTANCE", to: "COMPLETED", actor: "human",   event: "issue.completed" },
  { id: "T20", from: "BLOCKED",    to: "RUNNING",            actor: "tracker", event: "run.recovered" },
  { id: "T21", from: "COMPLETED",  to: "BACKLOG",            actor: "human",   event: "issue.reopened" },
  { id: "T22", from: "FAILED",     to: "BACKLOG",            actor: "human",   event: "issue.reopened" },
];

// 另有授权取消入口：BACKLOG / RETRY_WAIT / 无活动执行的 BLOCKED 可直接取消（§7.3）
export const DIRECT_CANCEL_STATES: IssueState[] = ["BACKLOG", "RETRY_WAIT"];

export class StateMachineError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) { super(message); this.code = code; this.name = "StateMachineError"; }
}

export function findTransition(from: IssueState, to: IssueState): TransitionRule | undefined {
  return TRANSITIONS.find(t => {
    const f = Array.isArray(t.from) ? t.from : [t.from];
    return f.includes(from) && t.to === to;
  });
}

export function assertTransition(from: IssueState, to: IssueState, actor: TransitionRule["actor"]): TransitionRule {
  const rule = findTransition(from, to);
  if (!rule) {
    throw new StateMachineError("STATE_TRANSITION_INVALID", `非法转移 ${from} -> ${to}`);
  }
  // 人工专属转移不得由系统代做（A18：只有授权确认才能完成）
  if (rule.actor === "human" && actor !== "human") {
    throw new StateMachineError("PERMISSION_DENIED", `${from} -> ${to} 需要人工授权`);
  }
  return rule;
}
