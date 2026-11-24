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

export function runLark(ctx: LarkContext, args: string[]): LarkResult {
  try {
    const stdout = execFileSync(ctx.bin, args, {
      cwd: ctx.workdir,
      encoding: "utf8",
      env: { ...process.env, OPENCLAW_HOME: ctx.home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: stdout };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, stdout: "", error: message };
  }
}
