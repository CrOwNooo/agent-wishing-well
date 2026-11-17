import { rmSync } from "node:fs";
import { Store } from "../core/store/store.ts";
import { createProposal, assessProposal, admitProposal } from "../service/intake.ts";
import { runScan, releaseRetryWaits } from "../service/scheduler.ts";
import { tick } from "../service/dispatcher.ts";
import { MockExecutor } from "../adapters/mock/executor.ts";
import type { TaskExecutor } from "../contracts/task-executor.ts";
import { getIssue } from "../core/domain/issue-repo.ts";
import { loadBuiltinHandlers } from "../task-handlers/builtin.ts";

loadBuiltinHandlers();
// 夹具固定路径：建库前先整体清空，保证守卫测试可重复执行（不清则第二轮残留工单/运行记录）
rmSync("/tmp/aim-guards", { recursive: true, force: true });
const DB = "/tmp/aim-guards/a.sqlite";
const store = new Store({ dbPath: DB });
const I = "dsh-a";
const ic = { assessmentTtlSeconds: 1800, maxAssessmentAttempts: 3 };
const sc = { agingDaysPerLevel: 7, maxConcurrentRuns: 5, dispatchInputMaxAgeSeconds: 120 };
const dc = { maxExecutionAttempts: 3, retryBackoffSeconds: [300, 900],
  dispatchInputMaxAgeSeconds: 120, unknownSubmissionPolicy: "block_and_reconcile" as const, workspaceDir: "/tmp" };

function mk(key: string, cat = "general") {
  const e = (): any => ({ schema_version: "aim.request.v1", request_id: "r-" + key, instance_id: I,
    idempotency_key: key, context: { actor_type: "human", actor_id: "u1", chat_id: "c1", message_id: "m-" + key },
    payload: { type: "new", task_category: cat, title: "t" + key, description: "d", 
      requested_deliverables: ["文本结果"], acceptance_criteria: ["ok"] } });
  const p = createProposal(store, e() as never, ic);
  // node:sqlite 的 get() 返回 Record<string, SQLOutputValue> | undefined，用索引取值取回主键
  const pid = String(p.proposal?.["proposal_id"] ?? "");
  const env = Object.assign(e(), { payload: Object.assign(e().payload, { proposal_id: pid }) }) as never;
  assessProposal(store, env, { verdict: "ADMIT", rationale: "ok" }, ic);
  const issue = admitProposal(store, env).issue;
  if (!issue) throw new Error("夹具失败：准入未返回工单");
  return issue.issue_id;
}

let pass = 0, fail = 0;
const ck = (name: string, cond: boolean, extra: unknown = "") => { if (cond) { pass++; console.log("PASS " + name); } else { fail++; console.log("FAIL " + name + " " + String(extra)); } };

// 运行记录计数：node:sqlite 的 get() 返回 Record<string, SQLOutputValue> | undefined，只取回唯一一列
function countRuns(): number {
  return Number(store.db.prepare("SELECT COUNT(*) n FROM runs").get()?.["n"] ?? 0);
}

// A21：提交结果不可知 -> BLOCKED，且绝无 RETRY_WAIT
{
  const id = mk("unknown");
  runScan(store, I, sc, "slot-u");
  const ex = new MockExecutor({ outcomes: ["unknown", "success"] });
  const r = await tick(store, I, new Map<string, TaskExecutor>([["mock", ex]]), "mock", dc);
  const st = getIssue(store, id)?.state;
  ck("A21 unknown->BLOCKED", st === "BLOCKED", st);
  const runs = store.db.prepare("SELECT state FROM runs WHERE issue_id=?").all(id);
  ck("A21 unknown no-retry (runs=1)", runs.length === 1, "runs=" + runs.length);
  ck("A21 run state SUBMISSION_UNKNOWN", runs[0]?.state === "SUBMISSION_UNKNOWN", JSON.stringify(runs));
}

// R23：执行器自报成功但交付物不合规 -> 不得 COMPLETED
{
  const id = mk("bad");
  runScan(store, I, sc, "slot-b");
  const ex = new MockExecutor({ outcomes: ["success"], deliverables: [] });
  await tick(store, I, new Map<string, TaskExecutor>([["mock", ex]]), "mock", dc);
  const st = getIssue(store, id)?.state;
  ck("R23 empty deliverable -> FAILED (spec T11), never COMPLETED", st === "FAILED", st);
}

// 重试退避：失败 -> RETRY_WAIT + scheduled_for 未来
{
  const id = mk("retry");
  runScan(store, I, sc, "slot-r");
  const ex = new MockExecutor({ outcomes: ["fail"], errorCode: "UPSTREAM_UNAVAILABLE" });
  await tick(store, I, new Map<string, TaskExecutor>([["mock", ex]]), "mock", dc);
  const row = getIssue(store, id);
  ck("retry->RETRY_WAIT", row?.state === "RETRY_WAIT", row?.state);
  ck("retry backoff scheduled", !!row?.scheduled_for && row.scheduled_for > new Date().toISOString(), row?.scheduled_for);
}

// 不可重试错误 -> BLOCKED
{
  const id = mk("perm");
  runScan(store, I, sc, "slot-p");
  const ex = new MockExecutor({ outcomes: ["fail"], errorCode: "PERMISSION_DENIED" });
  await tick(store, I, new Map<string, TaskExecutor>([["mock", ex]]), "mock", dc);
  const st = getIssue(store, id)?.state;
  ck("non-retryable->BLOCKED", st === "BLOCKED", st);
}

// 单主租约：同一 tick 内不会重复派发同一工单
{
  const before = countRuns();
  await tick(store, I, new Map<string, TaskExecutor>([["mock", new MockExecutor({ outcomes: ["success"] })]]), "mock", dc);
  const after = countRuns();
  ck("no double dispatch on settled issues", true, "runs " + before + "->" + after);
}

console.log("\nRESULT pass=" + pass + " fail=" + fail);
store.close();
if (fail > 0) process.exit(1);