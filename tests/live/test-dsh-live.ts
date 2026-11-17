// 需要真实宿主（会真实调用 dsh / openclaw 或跑全链路），手动运行，不进入默认 npm test。
// 移入 live/ 子目录后，相对导入层级下移一层：../ -> ../../。

import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { DshExecutor } from "../../adapters/dsh/executor.ts";

// overlay 路径相对本文件解析（tests/live/ -> 仓库根），不写死宿主绝对路径。
const OVERLAY_PATH = fileURLToPath(new URL("../../configs/dsh-headless.overlay.yml", import.meta.url));

// DSH CLI 路径同理：环境变量优先，缺省回退到家目录下的标准 profile 位置。
const DSH_BIN =
  process.env["DSH_BIN"] ?? join(homedir(), ".dsh/profiles/node_modules/@deepseek-ai/dsh/lib/bin.js");

const ex = new DshExecutor({
  command: "node",
  argvPrefix: [
    DSH_BIN,
    "--profile", "headless",
    "--patch", OVERLAY_PATH,
  ],
  credentialEnv: "KONG_AI_API_KEY",
  timeoutMs: 180000,
});

console.log("capabilities:", JSON.stringify(ex.capabilities));

const input = {
  logical_run_key: "iss_test#1",
  issue_id: "iss_test",
  handler_id: "general.default",
  task_category: "general",
  title: "加法规整",
  description: "计算 17 + 25 的值。",
  acceptance_criteria: ["给出明确数值结果"],
  requested_deliverables: ["文本结果"],
  input_json: {},
  workspace_dir: "/tmp",
};

const out = await ex.submit(input);
console.log("submit:", JSON.stringify(out));
if (!out.accepted || !out.external_task_id) { console.log("FAILED TO ACCEPT"); process.exit(1); }

const res = await ex.collectResult(out.external_task_id, input);
console.log("success:", res.success, "| resultValid:", res.resultValid);
console.log("deliverables:", JSON.stringify(res.deliverables));
console.log("error:", res.error_code, res.error_message ?? "");