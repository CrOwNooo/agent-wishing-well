/**
 * 任务处理器注册表 — specs 04 §3、R25/R27。
 * 处理器描述「做什么」，执行器描述「在哪跑」；两者解耦，管理者不得硬编码看板逻辑。
 */
import type { TaskCategory } from "../contracts/protocol.ts";

export interface HandlerParam {
  name: string;
  type: "string" | "number" | "boolean" | "string[]" | "object";
  required: boolean;
  description: string;
}

export interface HandlerSpec {
  handlerId: string;
  /** 适用类别（A42：一般任务不得因缺少类别专属字段被拒）。 */
  categories: TaskCategory[];
  /** 本处理器是否需要绑定业务资产（如某个看板/数据集）。 */
  requiresBoundAsset: boolean;
  /** 可产出的交付物类型。 */
  deliverableTypes: Array<"text" | "structured" | "file" | "dataset" | "link">;
  /** 默认验收方式：auto = 可按判据自动核验；human = 需人工确认。 */
  defaultAcceptanceMode: "auto" | "human";
  params: HandlerParam[];
  /** 组装交给执行器的提示词。 */
  buildPrompt(input: { title: string; description: string; params: Record<string, unknown>; acceptance: string[] }): string;
  /** 校验执行结果是否满足交付契约（R23：执行器自报成功不等于验收通过）。 */
  validate(result: { deliverables: Array<{ type: string; payload: unknown }> }): { valid: boolean; reason?: string };
}

const registry = new Map<string, HandlerSpec>();

export function registerHandler(spec: HandlerSpec): void {
  if (registry.has(spec.handlerId)) throw new Error(`处理器已注册: ${spec.handlerId}`);
  registry.set(spec.handlerId, spec);
}

export function getHandler(handlerId: string): HandlerSpec | undefined {
  return registry.get(handlerId);
}

export function listHandlers(): HandlerSpec[] {
  return Array.from(registry.values());
}

/** 按类别选择处理器；找不到时回退到 general（A43：新增类别无需复制状态机）。 */
export function resolveHandler(category: TaskCategory, preferredId?: string): HandlerSpec {
  if (preferredId) {
    const h = registry.get(preferredId);
    if (!h) throw new Error(`处理器不存在: ${preferredId}`);
    return h;
  }
  const exact = Array.from(registry.values()).find(h => h.categories.includes(category));
  if (exact) return exact;
  const general = registry.get("general.default");
  if (!general) throw new Error("缺少 general.default 处理器");
  return general;
}

/** 通用交付物校验：空交付、类型不符、结构不可解析都判为不通过。 */
export function validateDeliverables(
  deliverables: Array<{ type: string; payload: unknown }>,
  allowed: string[]
): { valid: boolean; reason?: string } {
  if (!Array.isArray(deliverables) || deliverables.length === 0) {
    return { valid: false, reason: "执行器未产出任何交付物" };
  }
  for (const d of deliverables) {
    if (!d || typeof d.type !== "string") return { valid: false, reason: "交付物缺少 type" };
    if (!allowed.includes(d.type)) return { valid: false, reason: `不支持的交付物类型: ${d.type}（允许 ${allowed.join("/")}）` };
    if (d.payload === undefined || d.payload === null) return { valid: false, reason: `交付物 ${d.type} 的 payload 为空` };
    if (d.type === "text" && typeof d.payload !== "string") return { valid: false, reason: "text 交付物必须是字符串" };
    if (d.type === "text" && (d.payload as string).trim().length === 0) return { valid: false, reason: "text 交付物为空内容" };
    if (d.type === "structured" && (typeof d.payload !== "object" || Array.isArray(d.payload))) {
      return { valid: false, reason: "structured 交付物必须是对象" };
    }
    if (d.type === "dataset" && !Array.isArray(d.payload)) return { valid: false, reason: "dataset 交付物必须是数组" };
    if ((d.type === "file" || d.type === "link") && typeof d.payload !== "string") {
      return { valid: false, reason: `${d.type} 交付物必须是路径或 URL 字符串` };
    }
    if (d.type === "link" && !/^https?:\/\//.test(d.payload as string)) {
      return { valid: false, reason: "link 交付物必须是 http(s) URL" };
    }
  }
  return { valid: true };
}
