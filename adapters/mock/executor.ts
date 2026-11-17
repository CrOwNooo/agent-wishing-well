/**
 * Mock 执行器 — 仅用于测试与离线演示。生产禁用（specs 06 §3、08 G-23）。
 */
import type { TaskExecutor, SubmitInput, SubmitOutcome, LookupOutcome, RunStatusOutcome, ExecutorResult } from "../../contracts/task-executor.ts";
import type { Deliverable } from "../../contracts/protocol.ts";
import type { ErrorCode } from "../../contracts/domain-types.ts";

export interface MockOptions {
  /** 脚本化行为：每次提交按顺序取一个。 */
  outcomes: Array<"success" | "fail" | "unknown">;
  deliverables?: Deliverable[];
  /** 失败时回填的错误码：完整 ErrorCode 联合（PERMISSION_DENIED 这类不可重试码同样可模拟）。 */
  errorCode?: ErrorCode;
}

export class MockExecutor implements TaskExecutor {
  readonly executorId = "mock";
  readonly capabilities = {
    level: "mock" as const,
    canCancel: true,
    canQueryStatus: true,
    canLookupByKey: true,
    supportsResume: false,
    safeToRetryOnUnknown: false,
  };
  private readonly opts: MockOptions;
  private readonly submitted = new Map<string, string>();
  private readonly results = new Map<string, ExecutorResult>();
  private n = 0;

  constructor(opts: MockOptions) { this.opts = opts; }

  async submit(input: SubmitInput): Promise<SubmitOutcome> {
    const behavior = this.opts.outcomes[Math.min(this.n, this.opts.outcomes.length - 1)] ?? "success";
    this.n++;
    const taskId = `mock-${input.logical_run_key}-${this.n}`;
    if (behavior === "unknown") {
      // 提交结果不可知：不得返回 accepted，也不得伪造句柄
      return { accepted: false, error_code: "SUBMISSION_UNKNOWN", error_message: "模拟提交结果不可知" };
    }
    this.submitted.set(input.logical_run_key, taskId);
    if (behavior === "success") {
      // 注明为 Deliverable[]：默认字面量在赋值点被契约校验，而非靠断言消音
      const deliverables: Deliverable[] = this.opts.deliverables ?? [{ type: "text", payload: "mock 结果" }];
      this.results.set(taskId, { success: true, deliverables, resultValid: true });
    } else {
      this.results.set(taskId, { success: false, deliverables: [], error_code: this.opts.errorCode ?? "UPSTREAM_UNAVAILABLE", error_message: "模拟失败", resultValid: false });
    }
    return { accepted: true, external_task_id: taskId };
  }

  async lookupByKey(logicalRunKey: string): Promise<LookupOutcome> {
    const id = this.submitted.get(logicalRunKey);
    if (!id) return { kind: "NOT_FOUND", confirmed: true };
    const r = this.results.get(id)!;
    return { kind: "FOUND", state: r.success ? "SUCCEEDED" : "FAILED", external_task_id: id };
  }

  async getStatus(externalTaskId: string): Promise<RunStatusOutcome> {
    const r = this.results.get(externalTaskId);
    if (!r) return { known: false, reason: "未知任务" };
    return { known: true, state: r.success ? "SUCCEEDED" : "FAILED" };
  }

  async cancel(): Promise<{ cancelled: boolean; reason?: string }> {
    return { cancelled: true };
  }

  async collectResult(externalTaskId: string): Promise<ExecutorResult> {
    return this.results.get(externalTaskId) ?? { success: false, deliverables: [], error_code: "INTERNAL_ERROR", error_message: "无结果", resultValid: false };
  }
}
