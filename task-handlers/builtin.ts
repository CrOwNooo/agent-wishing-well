/**
 * 七个类别处理器 — specs 04 §3、01 §5。
 * 看板只是其中一类业务场景，不是管理核心的硬编码前提（R25、A42、A43）。
 */
import { registerHandler, validateDeliverables, type HandlerSpec } from "./registry.ts";
import type { TaskCategory } from "../contracts/protocol.ts";

function mk(
  handlerId: string,
  categories: TaskCategory[],
  opts: {
    requiresBoundAsset: boolean;
    deliverableTypes: HandlerSpec["deliverableTypes"];
    defaultAcceptanceMode: "auto" | "human";
    params?: HandlerSpec["params"];
    instruction: string;
  }
): HandlerSpec {
  return {
    handlerId, categories,
    requiresBoundAsset: opts.requiresBoundAsset,
    deliverableTypes: opts.deliverableTypes,
    defaultAcceptanceMode: opts.defaultAcceptanceMode,
    params: opts.params ?? [],
    buildPrompt({ title, description, params, acceptance }) {
      const p = Object.entries(params).map(([k, v]) => `- ${k}: ${JSON.stringify(v)}`).join("\n");
      return [
        `任务：${title}`,
        `需求：${description}`,
        p ? `参数：\n${p}` : "",
        `作业要求：${opts.instruction}`,
        acceptance.length ? `验收标准：\n${acceptance.map((a, i) => `${i + 1}. ${a}`).join("\n")}` : "",
        "交付要求：在最终回复中给出结构化结果，并声明每项交付物。",
      ].filter(Boolean).join("\n\n");
    },
    validate(result) { return validateDeliverables(result.deliverables, opts.deliverableTypes); },
  };
}

// 1) 看板：一类业务场景，需要绑定具体看板资产
registerHandler(mk("dashboard.default", ["dashboard"], {
  requiresBoundAsset: true,
  deliverableTypes: ["link", "file", "structured", "text"],
  defaultAcceptanceMode: "auto",
  params: [
    { name: "period", type: "string", required: true, description: "统计周期，如 last-7d / 2026-11" },
    { name: "dashboard_ref", type: "string", required: true, description: "目标看板标识或链接" },
  ],
  instruction: "按周期取数、生成或刷新看板，给出可访问链接与异常说明。不得编造数据；取数失败须明确报告失败原因。",
}));

// 2) 数据提取：产出结构化数据集或文件
registerHandler(mk("data_extract.default", ["data_extract"], {
  requiresBoundAsset: false,
  deliverableTypes: ["dataset", "file", "structured"],
  defaultAcceptanceMode: "auto",
  params: [
    { name: "source", type: "string", required: true, description: "数据来源（表/接口/文件）" },
    { name: "conditions", type: "object", required: false, description: "筛选条件；口径必须写明" },
    { name: "fields", type: "string[]", required: false, description: "需要提取的字段" },
  ],
  instruction: "必须明确说明口径（时间范围、过滤条件、去重规则），不得省略。缺失条件时先报告不确定项。",
}));

// 3) 数据处理：输入数据须存在
registerHandler(mk("data_process.default", ["data_process"], {
  requiresBoundAsset: false,
  deliverableTypes: ["structured", "dataset", "file", "text"],
  defaultAcceptanceMode: "auto",
  params: [
    { name: "input_ref", type: "string", required: true, description: "待处理数据的位置或标识" },
    { name: "operation", type: "string", required: true, description: "处理动作：清洗/聚合/对齐/校验" },
  ],
  instruction: "处理前后记录行数与关键指标变化，异常必须显式列出，不得静默丢弃数据。",
}));

// 4) 咨询：以文本交付为主，默认需人工确认价值
registerHandler(mk("consulting.default", ["consulting"], {
  requiresBoundAsset: false,
  deliverableTypes: ["text", "structured", "file"],
  defaultAcceptanceMode: "human",
  params: [{ name: "question", type: "string", required: false, description: "核心问题（可由标题推断）" }],
  instruction: "给出可执行结论与依据，明确区分「已验证事实」与「推断」，并列出不确定之处。",
}));

// 5) 通用兜底：不要求任何类别专属字段（A42）
registerHandler(mk("general.default", ["general"], {
  requiresBoundAsset: false,
  deliverableTypes: ["text", "structured", "file", "dataset", "link"],
  defaultAcceptanceMode: "human",
  instruction: "按需求完成即可；如实报告完成情况与限制。",
}));

// 6) 咨询即时问答：R28 —— 即时问答可不走工单，由会话回复适配器直接处理
registerHandler(mk("consulting.instant", ["consulting"], {
  requiresBoundAsset: false,
  deliverableTypes: ["text"],
  defaultAcceptanceMode: "auto",
  instruction: "直接回答，不创建工单；若判断需要长期跟踪，建议转为正式诉求。",
}));

// 7) 运维巡检：产出结构化体检报告
registerHandler(mk("ops.inspect", ["general"], {
  requiresBoundAsset: false,
  deliverableTypes: ["structured", "text"],
  defaultAcceptanceMode: "auto",
  instruction: "逐项检查并给出结论：通过/不通过 + 证据。",
}));

export function loadBuiltinHandlers(): void { /* 模块导入即注册 */ }
