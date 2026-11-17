// 需要真实宿主（会真实调用 dsh / openclaw 或跑全链路），手动运行，不进入默认 npm test。
// 移入 live/ 子目录后，相对导入层级下移一层：../ -> ../../。

import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Store } from "../../core/store/store.ts";
import { createProposal, assessProposal, admitProposal } from "../../service/intake.ts";
import { runScan } from "../../service/scheduler.ts";
import { tick } from "../../service/dispatcher.ts";
import { DshExecutor } from "../../adapters/dsh/executor.ts";
import { MockExecutor } from "../../adapters/mock/executor.ts";
import { getIssue } from "../../core/domain/issue-repo.ts";
import { loadBuiltinHandlers } from "../../task-handlers/builtin.ts";

loadBuiltinHandlers();
const DB = "/tmp/aim-e2e/a.sqlite";
const store = new Store({ dbPath: DB });
const instanceId = "dsh-a";
const intakeCfg = { assessmentTtlSeconds: 1800, maxAssessmentAttempts: 3 };
const schedCfg = { agingDaysPerLevel: 7, maxConcurrentRuns: 5, dispatchInputMaxAgeSeconds: 120 };
const dispCfg = {
  maxExecutionAttempts: 3, retryBackoffSeconds: [300, 900],
  dispatchInputMaxAgeSeconds: 120, unknownSubmissionPolicy: "block_and_reconcile" as const,
  workspaceDir: "/tmp",
};

const env = (key: string) => ({
  schema_version: "aim.request.v1", request_id: "r-" + key, instance_id: instanceId,
  idempotency_key: key,
  context: { actor_type: "human" as const, actor_id: "u1", chat_id: "c1", message_id: "m-" + key },
  payload: { type: "new" as const, task_category: "general" as const, title: "算术核验",
    description: "计算 1234 + 5678 并只给出最终数值。",
    requested_deliverables: ["文本结果"], acceptance_criteria: ["给出正确数值 6912"] },
} as never);

// ---- 真实 DSH 链路 ----
const p1 = createProposal(store, env("live-1"), intakeCfg);
const pid = (p1.proposal as any).proposal_id;
const withPid = { ...(env("live-1") as any), payload: { ...(env("live-1") as any).payload, proposal_id: pid } } as never;
assessProposal(store, withPid, { verdict: "ADMIT", rationale: "可执行" }, intakeCfg);
const a1 = admitProposal(store, withPid);
const issueId = (a1.issue as any).issue_id;
console.log("issue:", issueId, (getIssue(store, issueId) as any).state);

const scan = runScan(store, instanceId, schedCfg, "slot-live-1");
console.log("scan selected:", scan.selected.length);

// overlay 路径相对本文件解析（tests/live/ -> 仓库根），不写死宿主绝对路径。
const OVERLAY_PATH = fileURLToPath(new URL("../../configs/dsh-headless.overlay.yml", import.meta.url));

// DSH CLI 路径同理：环境变量优先，缺省回退到家目录下的标准 profile 位置。
const DSH_BIN =
  process.env["DSH_BIN"] ?? join(homedir(), ".dsh/profiles/node_modules/@deepseek-ai/dsh/lib/bin.js");

const realDsh = new DshExecutor({
  command: "node",
  argvPrefix: [DSH_BIN,
    "--profile", "headless", "--patch", OVERLAY_PATH],
  credentialEnv: "KONG_AI_API_KEY", timeoutMs: 180000,
});
const executors = new Map([["dsh", realDsh as any]]);

const t = await tick(store, instanceId, executors, "dsh", dispCfg);
console.log("dispatched:", t.dispatched, "| blocked:", JSON.stringify(t.blocked));

const final = getIssue(store, issueId) as any;
console.log("final state:", final.state);
console.log("summary:", JSON.stringify(final.result_summary));
const runRow = store.db.prepare("SELECT state, error_code FROM runs WHERE issue_id=?").get(issueId) as any;
console.log("run:", runRow.state, runRow.error_code ?? "");
const ev = store.db.prepare("SELECT event_type FROM issue_events WHERE issue_id=? ORDER BY rowid").all(issueId) as any[];
console.log("event chain:", ev.map(e => e.event_type).join(" -> "));
store.close();