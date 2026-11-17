/**
 * OpenClaw 执行器 — specs 04 §2.3。
 *
 * 已实测的命令契约（openclaw 2026.8.1）：
 *   openclaw agent --agent <id> --message-file <path> --json --timeout <sec>
 *   -> { runId, status:"ok", result:{ meta:{ agentMeta:{ sessionId }, finalAssistantVisibleText, stopReason } } }
 * 注意：--deliver 默认 false，必须显式不带该标志，避免把中间过程回灌到飞书通道（R24 边界）。
 * 与 DSH 同构：退出码不可作为成功判据，只认 status 与交付物（R23）。
 *
 * 能力等级 derived：宿主缺的四项能力全部走契约自带的降级通道，不抛异常、不伪造事实：
 *   · 无 status 接口 -> getStatus 答 known:false + reason（capabilities.canQueryStatus=false）；
 *   · 无 cancel 接口 -> cancel 答 cancelled:false + reason（capabilities.canCancel=false）；
 *     docs/OPENCLAW.md §五把这一格记为 specs 04 §2.3 的预授权降级路径，specs 07 §16.4 末段
 *     要求降级「明确、安全地阻塞并提供可操作核对路径」——所以给的是带理由的显式否决；
 *   · 无按 key 向宿主查询的接口 -> lookupByKey 只认本地提交索引，查不到答 UNKNOWN 而不是
 *     NOT_FOUND（远端到底存不存在无从确认，就不能声称 confirmed:true）；
 *   · 结果只存进程内存 -> 进程重启后 collectResult 只能答 CAPABILITY_UNAVAILABLE。
 * 刻意不抛「能力不支持」异常：service/tracker.ts 在对账循环里直接 await getStatus，
 * 抛异常会让整轮对账崩溃；而这些缺失在 specs 里被裁定为降级路径，属预授权行为而非故障。
 */
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExecutorCapabilities, SubmitInput, SubmitOutcome, RunStatusOutcome, ExecutorResult, TaskExecutor,
  LookupOutcome, RunStateLike,
} from "../../contracts/task-executor.ts";
import type { ErrorCode } from "../../contracts/domain-types.ts";
import { extractDeliverables } from "../dsh/executor.ts";

export interface OpenClawExecutorOptions {
  command?: string;
  agentId: string;
  timeoutMs?: number;
  extraArgs?: string[];
}

interface AgentJson {
  runId?: string;
  status?: string;
  error?: { code?: string; message?: string };
  result?: {
    meta?: {
      agentMeta?: { sessionId?: string };
      finalAssistantVisibleText?: string;
      finalAssistantRawText?: string;
      stopReason?: string;
    };
  };
}

/** 合法错误码：与契约 ErrorCode 同源，satisfies 保证契约变动时此处先编译失败（20 个字面量逐字对齐）。 */
const ERROR_CODES = [
  "INVALID_STATE", "STATE_TRANSITION_INVALID", "PERMISSION_DENIED",
  "VALIDATION_FAILED", "CAPABILITY_UNAVAILABLE", "RESOURCE_LOCKED",
  "TOO_MANY_IN_FLIGHT", "UPSTREAM_UNAVAILABLE", "UPSTREAM_REJECTED",
  "SUBMISSION_UNKNOWN", "ASSESSMENT_EXPIRED", "VERSION_CONFLICT",
  "HANDLER_NOT_FOUND", "INSTANCE_MISMATCH", "CAPABILITY_DISABLED",
  "ACCEPTANCE_FAILED", "CONTRACT_INVALID", "CREDENTIAL_UNAVAILABLE",
  "DUPLICATE_REQUEST", "INTERNAL_ERROR",
] as const satisfies readonly ErrorCode[];

/** 运行时收窄：error.code 来自宿主、error_code 来自模型，两者都是任意字符串，命中合法集合才可交给契约类型。 */
function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && ERROR_CODES.some(code => code === value);
}

/**
 * 取模型自报的 error_code —— 这是本适配器与宿主约定的协议字段（docs/OPENCLAW.md §四、
 * buildOpenClawPrompt 末句「failed 情况给 success:false 并附 error_code」）。
 * 共用的 extractDeliverables 只暴露 error 文本、不带 error_code，而 dsh/executor.ts 在本次
 * 边界之外不可改，故这里独立读同一块 JSON 补上该字段；结果按 unknown 返回，由 isErrorCode 收窄。
 */
function extractDeclaredErrorCode(text: string): unknown {
  const block = /```json\s*([\s\S]*?)```/i.exec(text)?.[1];
  if (!block) return undefined;
  let body: unknown;
  try { body = JSON.parse(block); } catch { return undefined; }
  if (typeof body !== "object" || body === null) return undefined;
  if (!("error_code" in body)) return undefined;
  return body["error_code"];
}

/** 本地提交索引的一条记录：宿主句柄 + 提交时就已确定的终态。 */
interface SessionRecord {
  externalTaskId: string;
  state: RunStateLike;
}

export function buildOpenClawPrompt(input: SubmitInput): string {
  return [
    `# 任务：${input.title}`,
    "",
    input.description,
    "",
    "## 验收标准",
    ...input.acceptance_criteria.map((c, i) => `${i + 1}. ${c}`),
    "",
    "## 交付物要求",
    ...input.requested_deliverables.map((d: string) => `- ${d}`),
    "",
    "## 输出格式（必须严格遵守）",
    "在回复末尾给出一个 JSON 代码块，内容形如：",
    '{"success":true,"deliverables":[{"type":"text","payload":"..."}]}',
    "failed 情况给 success:false 并附 error_code。",
  ].join("\n");
}

export class OpenClawExecutor implements TaskExecutor {
  /** 与 service/cli/aim.ts 的 executors 映射键同名（m.set("openclaw", …)），供 runs.executor_id 对账。 */
  readonly executorId = "openclaw";

  readonly capabilities: ExecutorCapabilities = {
    level: "derived",
    canCancel: false,
    canQueryStatus: false,
    canLookupByKey: false,
    supportsResume: false,
    safeToRetryOnUnknown: false,
  };

  private readonly command: string;
  private readonly agentId: string;
  private readonly timeoutMs: number;
  private readonly extraArgs: string[];
  private readonly pending = new Map<string, ExecutorResult>();
  /** logical_run_key -> 句柄与终态：宿主没有按 key 查询的接口，这是 derived 执行器唯一的查询依据。 */
  private readonly sessions = new Map<string, SessionRecord>();

  constructor(opts: OpenClawExecutorOptions) {
    this.command = opts.command ?? "openclaw";
    this.agentId = opts.agentId;
    this.timeoutMs = opts.timeoutMs ?? 600_000;
    this.extraArgs = opts.extraArgs ?? [];
  }

  private async runAgent(prompt: string, sessionId?: string): Promise<{ json?: AgentJson; raw: string; spawnError?: string }> {
    const dir = mkdtempSync(join(tmpdir(), "aim-oc-"));
    const msgFile = join(dir, "msg.txt");
    writeFileSync(msgFile, prompt, "utf8");
    const args = ["agent", "--agent", this.agentId, "--message-file", msgFile, "--json",
      "--timeout", String(Math.ceil(this.timeoutMs / 1000)), ...this.extraArgs];
    if (sessionId) args.push("--session-id", sessionId);

    return await new Promise((resolve) => {
      let out = "";
      let err = "";
      const child = spawn(this.command, args, { stdio: ["ignore", "pipe", "pipe"] });
      const timer = setTimeout(() => child.kill("SIGKILL"), this.timeoutMs + 30_000);
      // 回调参数显式标注：两个流给的是 Buffer、error 事件给的是 Error，不把类型交给上下文推断，
      // 缺 @types/node 的环境下也不会退化成隐式 any。
      child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      child.on("error", (error: Error) => { clearTimeout(timer); resolve({ raw: err, spawnError: error.message }); });
      child.on("close", () => {
        clearTimeout(timer);
        let json: AgentJson | undefined;
        const start = out.indexOf("{");
        if (start >= 0) {
          try {
            // 宿主 JSON 按声明形状取用：AgentJson 每个字段都是可选的，下方每处取值都做了空值兜底，
            // 故这一处按接口声明解析即可（与 dsh 适配器 parseHeadlessEvents 的形态一致）。
            const body: unknown = JSON.parse(out.slice(start));
            json = body as AgentJson;
          } catch { json = undefined; }
        }
        resolve({ json, raw: out });
      });
    });
  }

  async submit(input: SubmitInput): Promise<SubmitOutcome> {
    const prompt = buildOpenClawPrompt(input);
    const { json, raw, spawnError } = await this.runAgent(prompt);

    if (spawnError) {
      return { accepted: false, error_code: "UPSTREAM_UNAVAILABLE", error_message: spawnError };
    }
    if (!json) {
      // 输出不可解析 = 提交结果不可知，绝不当作失败直接重试
      return { accepted: false, error_code: "SUBMISSION_UNKNOWN", error_message: "openclaw 输出无法解析" };
    }
    if (json.status !== "ok") {
      const rawCode = json.error?.code;
      // 宿主回的是任意字符串（也可能缺失），必须带运行时校验地收窄：认证/凭据类归到凭据不可用，
      // 认不出来的归 UPSTREAM_REJECTED，绝不把任意字符串塞进契约的 ErrorCode 字段。
      const mapped: ErrorCode = /auth|credential/i.test(rawCode ?? "")
        ? "CREDENTIAL_UNAVAILABLE"
        : (isErrorCode(rawCode) ? rawCode : "UPSTREAM_REJECTED");
      return { accepted: false, error_code: mapped, error_message: json.error?.message ?? `status=${json.status}` };
    }

    const sessionId = json.result?.meta?.agentMeta?.sessionId ?? json.runId;
    if (!sessionId) {
      return { accepted: false, error_code: "SUBMISSION_UNKNOWN", error_message: "无可用的会话句柄" };
    }

    const text = json.result?.meta?.finalAssistantVisibleText
      ?? json.result?.meta?.finalAssistantRawText ?? "";
    const externalTaskId = `openclaw:${sessionId}`;
    const parsed = extractDeliverables(text);
    const ok = parsed !== null && parsed.success === true;
    // agent 是同步跑到结束的（runAgent 等到 close 才返回），提交返回时终态已定，直接记入本地索引：
    // lookupByKey 的全部依据就是这条记录，宿主侧没有可查询的接口（capabilities.canLookupByKey=false）。
    this.sessions.set(input.logical_run_key, { externalTaskId, state: ok ? "SUCCEEDED" : "FAILED" });

    if (!parsed) {
      // 回复里没有约定的 JSON 块（或该块不是合法 JSON）：自报结论不可解析，判失败且不产出交付物，
      // resultValid=false 让验收器按「结论不可用」处理（R23：执行器自报的东西不算数）。
      this.pending.set(sessionId, {
        success: false, resultValid: false, deliverables: [],
        error_code: "VALIDATION_FAILED",
        error_message: "回复中不含可解析的交付物 JSON 块",
      });
      return { accepted: true, external_task_id: externalTaskId };
    }

    // 协议里 success:false 要附 error_code，但它是模型给的任意字符串，故先按 unknown 取回再收窄；
    // 收不窄（缺字段或不在 20 个合法码内）时退回 ACCEPTANCE_FAILED，原文进 error_message 供人工核对。
    const declared = extractDeclaredErrorCode(text);
    const declaredCode = isErrorCode(declared) ? declared : undefined;
    const declaredText = typeof declared === "string" ? declared : undefined;
    this.pending.set(sessionId, {
      success: ok,
      resultValid: true,
      deliverables: parsed.deliverables,
      error_code: ok ? undefined : (declaredCode ?? "ACCEPTANCE_FAILED"),
      error_message: ok ? undefined : (parsed.error ?? declaredText ?? "交付物声明失败或缺失"),
    });
    return { accepted: true, external_task_id: externalTaskId };
  }

  /**
   * 按 logical_run_key 找回：只查本地提交索引（提交时写、不随结果取回而删除）。
   * 命中返回终态；未命中返回 UNKNOWN 而非 NOT_FOUND —— 宿主没有按 key 查询的接口，
   * 无法确认远端不存在，声称 confirmed:true 就是伪造事实（与 dsh 适配器同一取舍）。
   */
  async lookupByKey(logicalRunKey: string): Promise<LookupOutcome> {
    const record = this.sessions.get(logicalRunKey);
    if (!record) {
      return {
        kind: "UNKNOWN",
        reason: "openclaw 无按 key 查询接口（capabilities.canLookupByKey=false），本地提交索引里也没有这个 logical_run_key",
      };
    }
    return { kind: "FOUND", state: record.state, external_task_id: record.externalTaskId };
  }

  /** 宿主无状态查询接口（一次性同步调用）：按契约的降级通道答「不可知」，并给出理由而不是空壳。 */
  async getStatus(): Promise<RunStatusOutcome> {
    return { known: false, reason: "openclaw agent 是一次性同步调用，无 status 接口（capabilities.canQueryStatus=false）" };
  }

  /** 宿主无取消接口：显式答「没取消、原因是什么」，不谎报成功，也不抛异常打断上游降级流程。 */
  async cancel(): Promise<{ cancelled: boolean; reason?: string }> {
    return { cancelled: false, reason: "openclaw 无取消接口（capabilities.canCancel=false），已提交的运行无法中止" };
  }

  async collectResult(externalTaskId: string, input: SubmitInput): Promise<ExecutorResult> {
    const sessionId = externalTaskId.replace(/^openclaw:/, "");
    const cached = this.pending.get(sessionId);
    if (cached) { this.pending.delete(sessionId); return cached; }
    return {
      success: false, resultValid: false, deliverables: [],
      // 原文案写的是 RESULT_UNAVAILABLE，但它不在契约的 20 个合法 ErrorCode 里；这里的实情是
      // 「宿主没有按句柄取回结果的接口，结果只存进程内存」= 能力不可用，故用 CAPABILITY_UNAVAILABLE。
      // 消息里带上 logical_run_key，给人工留一条可操作的核对路径（specs 07 §16.4 末段要求）。
      error_code: "CAPABILITY_UNAVAILABLE",
      error_message: `无缓存的运行结果（derived 执行器不支持跨进程取回）：logical_run_key=${input.logical_run_key}，请人工核对宿主侧是否已产出，不要直接重跑`,
    };
  }
}
