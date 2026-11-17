/**
 * DSH 执行器适配器 — 能力等级 derived。
 *
 * 实测事实（2026-11-02，00-environment-discovery.md §3.1）：
 *   1. `dsh --profile headless` 只接受 task / --json / --session-id 三个参数；
 *   2. **没有** status / cancel / lookup API —— 故 canQueryStatus=false, canCancel=false,
 *      canLookupByKey=false, capabilities.level="derived"；
 *   3. **退出码恒为 0**，即使运行彻底失败（凭据缺失时仍 exit 0），
 *      因此 R23 红线在此具体化：禁止用退出码判定成功，只能解析 NDJSON 事件流。
 *
 * 推论（specs 04 §3 降级口径）：DSH 侧无法对外部任务做可靠取消与状态查询，
 * 提交后只能等待本地进程结束并从事件流取结论；重提必须依赖 logical_run_key
 * 与本地 runs 表对账，不能寄望执行器侧幂等。
 */
import { spawn } from "node:child_process";
import { readCredential } from "./credentials.ts";
import type { TaskExecutor, SubmitInput, SubmitOutcome, LookupOutcome,
  RunStatusOutcome, ExecutorResult } from "../../contracts/task-executor.ts";
import type { Deliverable } from "../../contracts/protocol.ts";

export interface DshExecutorOptions {
  command: string;
  argvPrefix: string[];
  timeoutMs?: number;
  env?: Record<string, string>;
  /** 需要从共享凭据库注入的环境变量名（如 KONG_AI_API_KEY）。 */
  credentialEnv?: string;
}

interface RunOutcome {
  finalText: string;
  sessionId?: string;
  /** 事件流里出现过的错误码；null 表示未观察到错误。 */
  errorCode: string | null;
  errorMessage: string | null;
  /** 进程退出码 —— 注意它不可信，仅作诊断。 */
  exitCode: number | null;
}

export function parseHeadlessEvents(stdout: string): RunOutcome {
  const out: RunOutcome = { finalText: "", errorCode: null, errorMessage: null, exitCode: null };
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t || !t.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try { ev = JSON.parse(t) as Record<string, unknown>; } catch { continue; }
    if (ev["type"] === "session" && typeof ev["sessionId"] === "string") out.sessionId = ev["sessionId"];
    if (ev["type"] === "final" && typeof ev["text"] === "string") out.finalText = ev["text"];
    // status.turn_end.reason 携带真实失败原因：这是唯一可靠的成功判据来源
    if (ev["type"] === "status" && ev["phase"] === "turn_end") {
      const reason = ev["reason"] as { error?: { message?: string; code?: string } } | undefined;
      if (reason?.error) {
        out.errorCode = reason.error.code ?? "INTERNAL_ERROR";
        out.errorMessage = reason.error.message ?? null;
      }
    }
  }
  return out;
}

export class DshExecutor implements TaskExecutor {
  readonly executorId = "dsh";
  readonly capabilities = {
    level: "derived" as const,
    canCancel: false,        // 无 cancel API
    canQueryStatus: false,   // 无 status API
    canLookupByKey: false,   // 无 lookup API
    supportsResume: true,    // --session-id 可 resume
    safeToRetryOnUnknown: false,
  };
  private readonly opts: DshExecutorOptions;
  private readonly outcomes = new Map<string, RunOutcome>();
  private readonly sessions = new Map<string, string>();

  constructor(opts: DshExecutorOptions) { this.opts = opts; }

  /** 从共享凭据库补齐 apiKeyEnv —— 3080 实例用的就是同一份，无需新增任何 key。 */
  private credentialOverrides(): Record<string, string> {
    const ref = this.opts.credentialEnv;
    if (!ref || process.env[ref]) return {};
    const value = readCredential(ref);
    return value ? { [ref]: value } : {};
  }

  private buildPrompt(input: SubmitInput): string {
    return [
      `# 任务 ${input.title}`,
      input.description,
      input.acceptance_criteria.length
        ? `# 验收标准\n${input.acceptance_criteria.map((a, i) => `${i + 1}. ${a}`).join("\n")}`
        : "",
      "# 输出格式（严格遵守）",
      "在回复最后输出一个 JSON 代码块，形如：",
      "```json",
      '{"success": true, "deliverables": [{"type": "text", "payload": "..."}]}',
      "```",
      "若未完成，success 必须是 false 并在 error 中说明原因。不得用退出码或链接代替完成证据。",
    ].filter(Boolean).join("\n\n");
  }

  submit(input: SubmitInput): Promise<SubmitOutcome> {
    // derived 执行器：提交即同步执行到结束。提交确认来自「是否产生了 final 事件」，
    // 而不是退出码（实测退出码恒为 0，不可信）。
    return new Promise<SubmitOutcome>((resolve) => {
      const args = [...this.opts.argvPrefix, "--json", "-"];
      // 注：实际 argv 由 configs 组装为 [bin.js, --profile, headless, --patch, <overlay>, --json, -]
      const child = spawn(this.opts.command, args, {
        cwd: input.workspace_dir,
        env: { ...process.env, ...(this.opts.env ?? {}), ...(this.credentialOverrides() ) },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch { /* 已退出 */ }
      }, this.opts.timeoutMs ?? 600_000);

      child.stdout.on("data", (b: Buffer) => { stdout += b.toString("utf8"); });
      child.stderr.on("data", (b: Buffer) => { stderr += b.toString("utf8"); });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ accepted: false, error_code: "UPSTREAM_UNAVAILABLE", error_message: err.message });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        const parsed = parseHeadlessEvents(stdout);
        parsed.exitCode = code;
        // 提交确认判据：拿到 session 事件即说明任务已被接受并开始执行
        const accepted = parsed.sessionId !== undefined;
        const taskId = accepted ? `dsh:${parsed.sessionId}` : undefined;
        if (taskId) { this.outcomes.set(taskId, parsed); this.sessions.set(input.logical_run_key, taskId); }
        if (!accepted) {
          resolve({ accepted: false, error_code: "UPSTREAM_UNAVAILABLE",
            error_message: (parsed.errorMessage ?? stderr).slice(0, 500) || "dsh 未产生 session 事件" });
          return;
        }
        resolve({ accepted: true, external_task_id: taskId });
      });
      child.stdin.write(this.buildPrompt(input));
      child.stdin.end();
    });
  }

  async lookupByKey(logicalRunKey: string): Promise<LookupOutcome> {
    const id = this.sessions.get(logicalRunKey);
    if (!id) return { kind: "UNKNOWN", reason: "derived 执行器无法按键查询远端；只能凭本地记录" };
    const o = this.outcomes.get(id)!;
    return { kind: "FOUND", state: o.errorCode ? "FAILED" : "SUCCEEDED", external_task_id: id };
  }

  async getStatus(): Promise<RunStatusOutcome> {
    // 明确的能力缺absent：不猜测、不伪造
    return { known: false, reason: "DSH 无状态查询 API（capabilities.canQueryStatus=false）" };
  }

  async cancel(): Promise<{ cancelled: boolean; reason?: string }> {
    return { cancelled: false, reason: "DSH 无取消 API（capabilities.canCancel=false）" };
  }

  async collectResult(externalTaskId: string, input: SubmitInput): Promise<ExecutorResult> {
    const o = this.outcomes.get(externalTaskId);
    if (!o) return { success: false, deliverables: [], error_code: "INTERNAL_ERROR", resultValid: false, error_message: "无本地运行记录" };
    if (o.errorCode) {
      return { success: false, deliverables: [], error_code: "UPSTREAM_UNAVAILABLE",
        error_message: o.errorMessage ?? o.errorCode, resultValid: false };
    }
    const parsed = extractDeliverables(o.finalText);
    if (!parsed) {
      // 退出码 0 且无错误，但交付物不可解析 —— 这才是 R23 要防的真实现象
      return { success: false, deliverables: [], error_code: "VALIDATION_FAILED",
        error_message: "执行器已结束，但回复中不含可解析的交付物 JSON", resultValid: false };
    }
    return { success: parsed.success, deliverables: parsed.deliverables,
      resultValid: parsed.success && parsed.deliverables.length > 0,
      error_message: parsed.error };
  }
}

/** 合法交付物类型：与契约 Deliverable.type 同源，satisfies 保证契约变动时此处先编译失败。 */
const DELIVERABLE_TYPES = ["text", "structured", "file", "dataset", "link"] as const satisfies readonly Deliverable["type"][];

/** 运行时收窄：type 来自模型输出，是任意字符串，命中合法集合才可交给契约类型。 */
function isDeliverableType(v: unknown): v is Deliverable["type"] {
  return typeof v === "string" && DELIVERABLE_TYPES.some(t => t === v);
}

/** 从最终文本中抽取约定 JSON 代码块。 */
export function extractDeliverables(text: string):
  { success: boolean; deliverables: Deliverable[]; error?: string } | null {
  const fence = text.match(/```json\s*([\s\S]*?)```/i);
  const block = fence?.[1];
  if (!block) return null;
  try {
    const obj = JSON.parse(block) as {
      success?: boolean; deliverables?: Array<{ type?: string; payload?: unknown }>; error?: string };
    if (typeof obj.success !== "boolean") return null;
    const list = Array.isArray(obj.deliverables) ? obj.deliverables : [];
    return {
      success: obj.success,
      deliverables: list
        .filter((d): d is { type: Deliverable["type"]; payload?: unknown } => isDeliverableType(d?.type))
        .map((d): Deliverable => ({ type: d.type, payload: d.payload })),
      error: obj.error,
    };
  } catch { return null; }
}
