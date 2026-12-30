// 飞书命令行客户端的薄封装：只负责拼参数与执行，不做任何字段语义解释
// --json 不是可选装饰：实测不带它，+field-list/+record-list 打印的是人类可读表格（还夹一行反引号提示），
// JSON.parse 一定失败 —— 拉取路径必须逐条带 --json，这也是本项目里唯一允许出现 --json 语义的地方
// 注意：lark-cli 必须带 OPENCLAW_HOME 且在工作区内运行，这两个值由调用方传入

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface LarkContext {
  bin: string;
  home: string;
  workdir: string;
}

export interface LarkResult {
  ok: boolean;
  stdout: string;
  error?: string;
}

export function argsFieldList(baseToken: string, tableId: string): string[] {
  return ["base", "+field-list", "--base-token", baseToken, "--table-id", tableId, "--as", "user", "--limit", "200", "--json"];
}

// limit/offset 都显式传入：offset=0 时不追加 --offset，参数数组与旧版逐字节相同，只有翻页时才带上
export function argsRecordList(baseToken: string, tableId: string, limit: number, offset: number): string[] {
  const args = ["base", "+record-list", "--base-token", baseToken, "--table-id", tableId, "--as", "user", "--limit", String(limit), "--json"];
  if (offset > 0) args.push("--offset", String(offset));
  return args;
}

export function argsRecordBatchUpdate(baseToken: string, tableId: string, recordsJson: string, dryRun: boolean): string[] {
  const args = ["base", "+record-batch-update", "--base-token", baseToken, "--table-id", tableId, "--as", "user", "--json", recordsJson];
  if (dryRun) args.push("--dry-run");
  return args;
}

// 新建记录：与批量更新同形，但载荷键是 create_records（--help 原文：create_records 是一组字段映射，最多 200 条）
export function argsRecordBatchCreate(baseToken: string, tableId: string, recordsJson: string, dryRun: boolean): string[] {
  const args = ["base", "+record-batch-create", "--base-token", baseToken, "--table-id", tableId, "--as", "user", "--json", recordsJson];
  if (dryRun) args.push("--dry-run");
  return args;
}

// 1.0.93 起 --json 不认内联 JSON：它先自己写成临时文件再读回，读回那步直接失败
//（实测 rc=2 "cannot open JSON file lark_inline_….json"），@文件 才是可用形式。
// 所以参数照旧按内联拼（看日志一眼能读懂），只在执行前把内联值换成 @临时文件，执行完即删。
export function runLarkWithJson(ctx: LarkContext, args: string[], payload: string): LarkResult {
  let dir = "";
  try {
    dir = mkdtempSync(join(tmpdir(), "wishing-well-json-"));
    const file = join(dir, "payload.json");
    writeFileSync(file, payload, "utf8");
    const patched: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (arg === undefined) continue;
      patched.push(arg);
      if (arg !== "--json") continue;
      const value = args[i + 1];
      if (value !== undefined) {
        patched.push("@" + file);
        i += 1;
      }
    }
    return runLark(ctx, patched);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, stdout: "", error: "写临时 JSON 失败：" + message };
  } finally {
    if (dir !== "") {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // 临时目录清理失败不影响本次结果，下一轮 mkdtemp 会换新目录
      }
    }
  }
}

// 卡住的 lark-cli 会让这一轮永不结束：cron 的下一跳因为「上一跳还在跑」被跳过，
// 整条链路停摆，而 runs.jsonl 里一行记录都不会有 —— 这是最坏的一种静默。
const LARK_TIMEOUT_MS = 60_000;

// 默认 maxBuffer 是 1 MiB：+record-list 翻页或 +chat-messages-list 的 stdout 一超就被
// execFileSync 抛成 ENOBUFS，被下面的 catch 收成「这个会话读失败」，混进 failedChats。
const LARK_MAX_BUFFER = 64 * 1024 * 1024;

// 从 execFileSync 抛出的错误里取失败类别码（ENOBUFS / ETIMEDOUT / SIGTERM…）。
// 只做形状判定：不是对象、或字段不是字符串时一律返回 undefined。
function failureCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const fields = err as Record<string, unknown>;
  const code = fields["code"];
  if (typeof code === "string" && code !== "") return code;
  const signal = fields["signal"];
  if (typeof signal === "string" && signal !== "") return signal;
  return undefined;
}

export function runLark(ctx: LarkContext, args: string[]): LarkResult {
  try {
    const stdout = execFileSync(ctx.bin, args, {
      cwd: ctx.workdir,
      encoding: "utf8",
      env: { ...process.env, OPENCLAW_HOME: ctx.home },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: LARK_TIMEOUT_MS,
      maxBuffer: LARK_MAX_BUFFER,
    });
    return { ok: true, stdout: stdout };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = failureCode(err);
    // 超时与缓冲溢出必须与「参数写错」区分开：前者是环境/规模问题，重试可能有用；后者重试无用。
    if (code === "ETIMEDOUT" || code === "SIGTERM") {
      return { ok: false, stdout: "", error: "timeout(" + LARK_TIMEOUT_MS + "ms): " + message };
    }
    if (code === "ENOBUFS") {
      return { ok: false, stdout: "", error: "stdout-too-large(" + LARK_MAX_BUFFER + "B): " + message };
    }
    return { ok: false, stdout: "", error: message };
  }
}

// ── retryable 重试（WW-E53CAAED）──────────────────────────────────────────────
// 线上实况：im +chat-list 会间歇性回 2200 server_error（"check incr user_access_token scope fail"），
// lark-cli 自己在 JSON 里标了 "retryable": true。而 collect 的会话目录只拉一次 ——
// 失败即整轮放弃：窗口一个会话都没扫，5 分钟窗口的消息就永久丢了。
// 所以：只对 retryable 的失败做指数退避重试；参数写错这类非 retryable 一次都不重试（重试只是浪费）。
export interface LarkRetryOptions {
  attempts: number; // 总尝试次数（含首次）
  baseDelayMs: number; // 首次重试前等待；之后每次翻倍
  sleep?: (ms: number) => void; // 测试注入：不真睡
}

export const LARK_RETRY_DEFAULTS: LarkRetryOptions = { attempts: 3, baseDelayMs: 1500 };

// 测试要能不等真实退避（否则一轮单测多睡 4.5 秒）：环境变量只覆盖等待时长，不改次数。
function defaultRetryOptions(): LarkRetryOptions {
  const raw = process.env.WISHING_WELL_LARK_RETRY_BASE_MS;
  const parsed = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return LARK_RETRY_DEFAULTS;
  return { attempts: LARK_RETRY_DEFAULTS.attempts, baseDelayMs: parsed };
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(sab), 0, 0, ms);
}

// 判据只认两条硬信号：lark-cli JSON 里的 "retryable": true，或我们自己的超时。
// 绝不按「错误文案像不像」去猜 —— 文案会变，字段不会。
export function isRetryableLarkFailure(result: LarkResult): boolean {
  if (result.ok) return false;
  const text = result.error ?? "";
  if (/"retryable"\s*:\s*true/.test(text)) return true;
  if (text.startsWith("timeout(")) return true;
  return false;
}

export interface LarkRetryResult extends LarkResult {
  attempts: number;
}

export function runLarkWithRetry(ctx: LarkContext, args: string[], retry?: LarkRetryOptions): LarkRetryResult {
  const resolved = retry ?? defaultRetryOptions();
  const attempts = Math.max(1, resolved.attempts);
  const sleep = resolved.sleep ?? sleepSync;
  let last: LarkResult = { ok: false, stdout: "", error: "未执行" };
  let used = 0;
  for (let i = 1; i <= attempts; i++) {
    used = i;
    last = runLark(ctx, args);
    if (last.ok) break;
    if (i >= attempts || !isRetryableLarkFailure(last)) break;
    sleep(resolved.baseDelayMs * Math.pow(2, i - 1));
  }
  return { ...last, attempts: used };
}
