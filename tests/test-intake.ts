import { rmSync } from "node:fs";
import { Store } from "../core/store/store.ts";
import { createProposal, assessProposal, admitProposal, supplementProposal } from "../service/intake.ts";
import { getIssue } from "../core/domain/issue-repo.ts";

const cfg = { assessmentTtlSeconds: 1800, maxAssessmentAttempts: 3 };
// 夹具固定路径：建库前先整体清空，否则上一轮残留的已准入提案会让本测试第二次运行即失败
rmSync("/tmp/aim4", { recursive: true, force: true });
const s = new Store({ dbPath: "/tmp/aim4/a.sqlite" });

function env(over: Record<string, unknown>) {
  return {
    schema_version: "aim.request.v1",
    request_id: "req-1",
    instance_id: "dsh-a",
    idempotency_key: "ik-1",
    context: { actor_type: "human" as const, actor_id: "u1", chat_id: "c1", message_id: "m1" },
    payload: { type: "new" as const, task_category: "dashboard" as const, title: "上周看板",
      description: "生成上周经营看板", requested_deliverables: ["看板链接"], acceptance_criteria: ["链接可访问"] },
    ...over,
  } as never;
}

// A06：同一消息投递 10 次只产生 1 个提案
const first = createProposal(s, env({}), cfg);
console.log("1st:", (first.proposal as any).proposal_id, "deduped=", first.deduped);
let dup = 0;
for (let i = 0; i < 9; i++) {
  const r = createProposal(s, env({}), cfg);
  if (r.deduped) dup++;
}
console.log("repeats deduped:", dup, "/9");
console.log("proposal count:", (s.db.prepare("SELECT COUNT(*) n FROM proposals").get() as any).n);

// A02：追加两次都能被合并
const pid = (first.proposal as any).proposal_id;
supplementProposal(s, env({ payload: { type: "supplement", proposal_id: pid, description: "补充：需要含环比" } }));
supplementProposal(s, env({ payload: { type: "supplement", proposal_id: pid, description: "再补充：按门店拆分" } }));
const after = s.db.prepare("SELECT description, request_version, requested_deliverables FROM proposals WHERE proposal_id=?").get(pid) as any;
console.log("merged desc:", JSON.stringify(after.description));
console.log("version:", after.request_version, "| delivs kept:", after.requested_deliverables);

// 准入：未评估不得建单
try { admitProposal(s, env({ payload: { type: "new", proposal_id: pid } })); console.log("BAD: admitted without verdict"); }
catch (e) { console.log("guard ok:", (e as any).code); }

assessProposal(s, env({ payload: { type: "new", proposal_id: pid } }), { verdict: "ADMIT", rationale: "清晰可执行" }, cfg);
const admitted = admitProposal(s, env({ payload: { type: "new", proposal_id: pid } }));
const issue = admitted.issue as any;
console.log("issue:", issue.issue_id, "state:", issue.state, "category:", issue.task_category);
console.log("deduped:", admitted.deduped);

// 重复准入不重复建单
const again = admitProposal(s, env({ payload: { type: "new", proposal_id: pid } }));
console.log("2nd admit deduped:", again.deduped, "| issue count:", (s.db.prepare("SELECT COUNT(*) n FROM issues").get() as any).n);

console.log("events:", (s.db.prepare("SELECT COUNT(*) n FROM issue_events").get() as any).n);
s.close();
console.log("INTAKE OK");
