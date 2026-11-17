// 需要真实宿主（会真实调用 dsh / openclaw 或跑全链路），手动运行，不进入默认 npm test。
// 移入 live/ 子目录后，相对导入层级下移一层：../ -> ../../。

import { OpenClawExecutor } from "../../adapters/openclaw/executor.ts";

const ex = new OpenClawExecutor({ agentId: "main", timeoutMs: 180000 });
console.log("capabilities:", JSON.stringify(ex.capabilities));

const out = await ex.submit({
  logical_run_key: "iss_test#1", issue_id: "iss_test", handler_id: "general.default",
  task_category: "general", title: "算术核验",
  description: "计算 21 乘 2 的值，并在交付物里给出结果。",
  acceptance_criteria: ["给出正确数值 42"],
  requested_deliverables: ["文本结果"],
  input_json: {}, workspace_dir: "/tmp",
} as never);
console.log("submit:", JSON.stringify(out));
if (out.accepted && out.external_task_id) {
  const res = await ex.collectResult(out.external_task_id, {} as never);
  console.log("success:", res.success, "| resultValid:", res.resultValid);
  console.log("deliverables:", JSON.stringify(res.deliverables));
}