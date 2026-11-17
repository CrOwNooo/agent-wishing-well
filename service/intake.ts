/**
 * 准入服务 — 提案生命周期 specs 03 §6.1、01 的 FR-AS-*。
 * 提案在接受评估前不入正式表；准入后生成正式工单。
 */
import type { Store } from "../core/store/store.ts";
import { ulid, nowIso } from "../core/store/store.ts";
import { fingerprint, rememberIdempotency, recallIdempotency, acceptInboxEvent } from "../core/domain/idempotency.ts";
import { createIssue, recordEvent, getIssue } from "../core/domain/issue-repo.ts";
import type { AssessmentVerdict, ErrorCode } from "../core/domain/state-machine.ts";
import type { RequestEnvelope } from "../contracts/protocol.ts";

export class IntakeError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) { super(message); this.code = code; this.name = "IntakeError"; }
}

export interface AssessmentInput {
  verdict: AssessmentVerdict;
  reason_code?: string;
  rationale?: string;
  evidence?: unknown;
}

export interface IntakeConfig {
  assessmentTtlSeconds: number;
  maxAssessmentAttempts: number;
}

export function createProposal(store: Store, env: RequestEnvelope, cfg: IntakeConfig) {
  return store.transaction(() => {
    const scope = `${env.instance_id}:proposal.create`;

    // 幂等键优先（A06：同一消息投递 10 次只产生 1 个提案）
    const prior = recallIdempotency(store, env.idempotency_key, scope);
    if (prior) {
      const row = store.db.prepare("SELECT * FROM proposals WHERE proposal_id = ?").get(prior);
      if (row) return { proposal: row, deduped: true as const };
    }

    // 来源消息防重放
    if (env.context.message_id) {
      const inv = acceptInboxEvent(store, `${env.context.chat_id ?? ""}:${env.context.message_id}`, "conversation", env);
      if (!inv.first) {
        const existing = store.db.prepare(
          "SELECT * FROM proposals WHERE fingerprint = ? AND instance_id = ? AND state NOT IN ('WITHDRAWN','EXPIRED')"
        ).get(fingerprint({ title: env.payload.title ?? "", description: env.payload.description ?? "", category: env.payload.task_category ?? "general" }), env.instance_id);
        if (existing) return { proposal: existing, deduped: true as const };
      }
    }

    const id = ulid("prp");
    const now = nowIso();
    const fp = fingerprint({
      title: env.payload.title ?? "",
      description: env.payload.description ?? "",
      category: env.payload.task_category ?? "general",
    });
    store.db.prepare(
      `INSERT INTO proposals(proposal_id, instance_id, state, request_type, task_category, title,
         description, requested_deliverables, acceptance_criteria, fingerprint, context_json,
         request_version, created_at, updated_at)
       VALUES (?,?,'RECEIVED',?,?,?,?,?,?,?,?,1,?,?)`
    ).run(id, env.instance_id, env.payload.type, env.payload.task_category ?? "general",
          env.payload.title ?? "", env.payload.description ?? "",
          JSON.stringify(env.payload.requested_deliverables ?? []),
          JSON.stringify(env.payload.acceptance_criteria ?? []),
          fp, JSON.stringify(env.context), now, now);

    recordEvent(store, { proposalId: id, eventType: "proposal.received", toState: "RECEIVED", actorType: env.context.actor_type, actorId: env.context.actor_id });
    rememberIdempotency(store, env.idempotency_key, scope, id);
    return { proposal: store.db.prepare("SELECT * FROM proposals WHERE proposal_id = ?").get(id), deduped: false as const };
  });
}

export function supplementProposal(store: Store, env: RequestEnvelope) {
  return store.transaction(() => {
    const id = env.payload.proposal_id ?? "";
    const row = store.db.prepare("SELECT * FROM proposals WHERE proposal_id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new IntakeError("INVALID_STATE", `提案不存在: ${id}`);
    const state = row["state"] as string;
    // 只有 NEED_INFO / RECEIVED / ASSESSING 可补充（A02：追加两次都能被合并）
    if (!["RECEIVED", "NEED_INFO", "ASSESSING"].includes(state)) {
      throw new IntakeError("INVALID_STATE", `状态 ${state} 不接受补充`);
    }
    store.db.prepare(
      "INSERT INTO proposal_messages(message_id, proposal_id, role, content, created_at) VALUES (?,?,?,?,?)"
    ).run(ulid("msg"), id, env.context.actor_type, env.payload.description ?? "", nowIso());

    const desc = [row["description"] as string, env.payload.description ?? ""].filter(Boolean).join("\n");
    // A27：只加不缺的字段，不因补充而清空既有期望交付物
    const newDeliv = (env.payload.requested_deliverables ?? []).length
      ? JSON.stringify(env.payload.requested_deliverables)
      : (row["requested_deliverables"] as string);
    const newAccept = (env.payload.acceptance_criteria ?? []).length
      ? JSON.stringify(env.payload.acceptance_criteria)
      : (row["acceptance_criteria"] as string);
    store.db.prepare(
      "UPDATE proposals SET description=?, requested_deliverables=?, acceptance_criteria=?," +
      " request_version=request_version+1, state=?, updated_at=? WHERE proposal_id=?"
    ).run(desc, newDeliv, newAccept, state === "NEED_INFO" ? "ASSESSING" : state, nowIso(), id);
    recordEvent(store, { proposalId: id, eventType: "proposal.supplemented", fromState: state, toState: state, actorType: env.context.actor_type, actorId: env.context.actor_id });
    return store.db.prepare("SELECT * FROM proposals WHERE proposal_id = ?").get(id);
  });
}

export function assessProposal(store: Store, env: RequestEnvelope, input: AssessmentInput, cfg: IntakeConfig) {
  return store.transaction(() => {
    const id = env.payload.proposal_id ?? "";
    const row = store.db.prepare("SELECT * FROM proposals WHERE proposal_id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new IntakeError("INVALID_STATE", `提案不存在: ${id}`);
    const state = row["state"] as string;
    if (["ADMITTED", "REJECTED", "WITHDRAWN", "EXPIRED"].includes(state)) {
      throw new IntakeError("INVALID_STATE", `状态 ${state} 不接受评估`);
    }
    const version = row["request_version"] as number;
    const existing = store.db.prepare(
      "SELECT assessment_id FROM assessments WHERE proposal_id = ? AND request_version = ?"
    ).get(id, version);
    // 同一版本重复评估是幂等的（A06 并发准入）
    if (existing) return { assessment: existing, deduped: true as const };

    const nextState: Record<AssessmentVerdict, string> = {
      ADMIT: "ASSESSING", NEED_INFO: "NEED_INFO", DEFER: "DEFERRED", REJECT: "REJECTED", DUPLICATE: "DUPLICATE",
    };
    const expires = input.verdict === "DEFER"
      ? new Date(Date.now() + cfg.assessmentTtlSeconds * 1000).toISOString()
      : null;
    const aid = ulid("asm");
    store.db.prepare(
      `INSERT INTO assessments(assessment_id, proposal_id, request_version, verdict, reason_code,
         rationale, evidence_json, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)`
    ).run(aid, id, version, input.verdict, input.reason_code ?? "", input.rationale ?? "",
          JSON.stringify(input.evidence ?? {}), expires, nowIso());
    store.db.prepare("UPDATE proposals SET state=?, updated_at=? WHERE proposal_id=?")
      .run(nextState[input.verdict], nowIso(), id);
    recordEvent(store, { proposalId: id, eventType: "proposal.assessed", fromState: state, toState: nextState[input.verdict],
      actorType: "system", reasonCode: input.reason_code ?? "", detail: { verdict: input.verdict } });
    return { assessment: store.db.prepare("SELECT * FROM assessments WHERE assessment_id = ?").get(aid), deduped: false as const };
  });
}

export function admitProposal(store: Store, env: RequestEnvelope) {
  return store.transaction(() => {
    const id = env.payload.proposal_id ?? "";
    const row = store.db.prepare("SELECT * FROM proposals WHERE proposal_id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) throw new IntakeError("INVALID_STATE", `提案不存在: ${id}`);
    if (row["issue_id"]) {
      // 已准入：返回既有工单，不重复建单（A06/A19）
      return { issue: getIssue(store, row["issue_id"] as string), deduped: true as const };
    }
    const verdictRow = store.db.prepare(
      "SELECT verdict FROM assessments WHERE proposal_id = ? ORDER BY created_at DESC LIMIT 1"
    ).get(id) as { verdict: string } | undefined;
    if (!verdictRow || verdictRow.verdict !== "ADMIT") {
      throw new IntakeError("PERMISSION_DENIED", "未通过准入评估（verdict 非 ADMIT），不得建单");
    }
    const issue = createIssue(store, {
      instance_id: row["instance_id"] as string,
      title: row["title"] as string,
      description: row["description"] as string,
      task_category: row["task_category"] as string,
      requested_deliverables: JSON.parse(row["requested_deliverables"] as string) as string[],
      acceptance_criteria: JSON.parse(row["acceptance_criteria"] as string) as string[],
      source_channel: "conversation",
      source_ref: id,
    });
    store.db.prepare("UPDATE proposals SET state='ADMITTED', issue_id=?, updated_at=? WHERE proposal_id=?")
      .run(issue.issue_id, nowIso(), id);
    recordEvent(store, { proposalId: id, eventType: "proposal.admitted", fromState: row["state"] as string, toState: "ADMITTED",
      actorType: "system", detail: { issue_id: issue.issue_id } });
    return { issue, deduped: false as const };
  });
}

/** 到期未评估的提案转 EXPIRED（A12 评估超时不阻塞）。 */
export function expireStaleProposals(store: Store): number {
  return store.transaction(() => {
    const rows = store.db.prepare(
      "SELECT proposal_id FROM proposals WHERE state IN ('RECEIVED','ASSESSING','DEFERRED')"
    ).all() as Array<{ proposal_id: string }>;
    let n = 0;
    for (const r of rows) {
      const a = store.db.prepare(
        "SELECT expires_at FROM assessments WHERE proposal_id = ? ORDER BY created_at DESC LIMIT 1"
      ).get(r.proposal_id) as { expires_at: string | null } | undefined;
      if (a?.expires_at && a.expires_at <= nowIso()) {
        store.db.prepare("UPDATE proposals SET state='EXPIRED', updated_at=? WHERE proposal_id=?").run(nowIso(), r.proposal_id);
        n++;
      }
    }
    return n;
  });
}
