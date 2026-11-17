/**
 * 工单仓储 — 所有状态变更必须经此，保证「转移 + 事件 + outbox」在同一事务内（specs 03 §5、05 §3）。
 */
import type { Store } from "../store/store.ts";
import { ulid, nowIso } from "../store/store.ts";
import { assertTransition, StateMachineError, type IssueState, type ErrorCode } from "./state-machine.ts";
import { enqueueEffect } from "./effects.ts";

export interface IssueRow {
  issue_id: string; instance_id: string; state: IssueState;
  request_type: string; task_category: string; priority: number;
  title: string; description: string;
  requested_deliverables: string; acceptance_criteria: string;
  acceptance_mode: string; deliverable_types: string; priority_locked: number;
  bound_asset: string | null; owner: string; blocked_reason: string;
  dispatch_eligible: number; aging_level: number; request_version: number;
  sync_status: string; notification_state: string;
  source_channel: string; source_ref: string; external_record_id: string | null;
  result_summary: string | null; result_url: string | null; artifact_urls: string;
  scheduled_for: string | null; due_at: string | null;
  started_at: string | null; completed_at: string | null;
  created_at: string; updated_at: string;
}

export interface CreateIssueInput {
  instance_id: string;
  title: string; description: string;
  task_category: string; request_type?: string;
  priority?: number;
  requested_deliverables?: string[];
  acceptance_criteria?: string[];
  deliverable_types?: string[];
  acceptance_mode?: "auto" | "human";
  binding_asset?: string;
  due_at?: string;
  source_channel?: string; source_ref?: string;
}

export function getIssue(store: Store, issueId: string): IssueRow | undefined {
  return store.db.prepare("SELECT * FROM issues WHERE issue_id = ?").get(issueId) as unknown as IssueRow | undefined;
}

export function listIssues(store: Store, instanceId: string, filter: { state?: IssueState; category?: string; limit?: number } = {}): IssueRow[] {
  const where: string[] = ["instance_id = ?"];
  const args: unknown[] = [instanceId];
  if (filter.state) { where.push("state = ?"); args.push(filter.state); }
  if (filter.category) { where.push("task_category = ?"); args.push(filter.category); }
  const limit = Math.min(filter.limit ?? 100, 500);
  return store.db.prepare(
    `SELECT * FROM issues WHERE ${where.join(" AND ")} ORDER BY priority ASC, created_at ASC LIMIT ?`
  ).all(...(args as never[]), limit) as unknown as IssueRow[];
}

export function createIssue(store: Store, input: CreateIssueInput): IssueRow {
  const id = ulid("iss");
  const now = nowIso();
  // A42：咨询类与一般类不要求看板字段 —— 不因缺少业务字段而拒绝（R25）
  store.db.prepare(
    `INSERT INTO issues(issue_id, instance_id, state, request_type, task_category, priority,
       title, description, requested_deliverables, acceptance_criteria, acceptance_mode,
       deliverable_types, bound_asset, dispatch_eligible, source_channel, source_ref,
       due_at, created_at, updated_at)
     VALUES (?,?,'BACKLOG',?,?,?,?,?,?,?,?,?,?,1,?,?,?,?,?)`
  ).run(
    id, input.instance_id, input.request_type ?? "new", input.task_category,
    input.priority ?? 2, input.title, input.description,
    JSON.stringify(input.requested_deliverables ?? []),
    JSON.stringify(input.acceptance_criteria ?? []),
    input.acceptance_mode ?? "auto", JSON.stringify(input.deliverable_types ?? []),
    input.binding_asset ?? null,
    input.source_channel ?? "", input.source_ref ?? "",
    input.due_at ?? null, now, now
  );
  recordEvent(store, { issueId: id, eventType: "issue.created", toState: "BACKLOG", actorType: "system" });
  return getIssue(store, id)!;
}

export interface RecordEventInput {
  issueId?: string; proposalId?: string;
  eventType: string;
  fromState?: string; toState?: string;
  actorType: string; actorId?: string;
  reasonCode?: string; detail?: unknown;
  correlationId?: string;
}

export function recordEvent(store: Store, input: RecordEventInput): string {
  const id = ulid("evt");
  store.db.prepare(
    `INSERT INTO issue_events(event_id, issue_id, proposal_id, event_type, from_state, to_state,
       actor_type, actor_id, reason_code, detail_json, correlation_id, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(id, input.issueId ?? null, input.proposalId ?? null, input.eventType,
        input.fromState ?? null, input.toState ?? null, input.actorType,
        input.actorId ?? "", input.reasonCode ?? "",
        JSON.stringify(input.detail ?? {}), input.correlationId ?? null, nowIso());
  return id;
}

export interface ChangeStateOptions {
  actor: "human" | "system" | "tracker";
  actorId?: string;
  eventType: string;
  reasonCode?: string;
  detail?: unknown;
  /** 额外同事务副作用（如表同步、通知）—— 保证 at-least-once 而不重复。 */
  effects?: Array<{ dedupeKey: string; effectType: string; payload: unknown }>;
  patch?: Partial<Pick<IssueRow, "blocked_reason" | "scheduled_for" | "started_at" |
    "completed_at" | "result_summary" | "result_url" | "artifact_urls" |
    "aging_level" | "external_record_id" | "sync_status" | "notification_state" |
    "priority" | "dispatch_eligible" | "request_version" | "owner" | "acceptance_mode">>;
}

/** 单一状态变更入口：校验转移 → 更新 → 记事件 → 入队副作用，全在一个事务内。 */
export function changeState(store: Store, issueId: string, to: IssueState, opts: ChangeStateOptions): IssueRow {
  return store.transaction(() => {
    const row = getIssue(store, issueId);
    if (!row) throw new StateMachineError("INVALID_STATE", `工单不存在: ${issueId}`);
    if (row.state === to) return row; // 幂等：已是目标态则 no-op（A06/A19）
    assertTransition(row.state, to, opts.actor);

    const sets: string[] = ["state = ?", "updated_at = ?"];
    const args: unknown[] = [to, nowIso()];
    if (opts.patch) {
      for (const [k, v] of Object.entries(opts.patch)) {
        if (v === undefined) continue;
        sets.push(`${k} = ?`); args.push(v as never);
      }
    }
    store.db.prepare(`UPDATE issues SET ${sets.join(", ")} WHERE issue_id = ?`).run(...(args as never[]), issueId);

    recordEvent(store, {
      issueId, eventType: opts.eventType, fromState: row.state, toState: to,
      actorType: opts.actor, actorId: opts.actorId, reasonCode: opts.reasonCode, detail: opts.detail,
    });

    for (const e of opts.effects ?? []) {
      enqueueEffect(store, { dedupeKey: e.dedupeKey, effectType: e.effectType, issueId, payload: e.payload });
    }
    return getIssue(store, issueId)!;
  });
}

export function appendArtifacts(store: Store, issueId: string, urls: string[]): void {
  const row = getIssue(store, issueId);
  if (!row) return;
  const cur = JSON.parse(row.artifact_urls) as string[];
  const merged = Array.from(new Set([...cur, ...urls]));
  store.db.prepare("UPDATE issues SET artifact_urls=?, updated_at=? WHERE issue_id=?")
    .run(JSON.stringify(merged), nowIso(), issueId);
}
