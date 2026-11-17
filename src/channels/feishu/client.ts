// 飞书命令行客户端的薄封装：只负责拼参数与执行，不做任何字段语义解释
// 注意：lark-cli 必须带 OPENCLAW_HOME 且在工作区内运行，这两个值由调用方传入

import { execFileSync } from "node:child_process";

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
  return ["base", "+field-list", "--base-token", baseToken, "--table-id", tableId, "--as", "user", "--limit", "200"];
}

// limit/offset 都显式传入：offset=0 时不追加 --offset，参数数组与旧版逐字节相同，只有翻页时才带上
export function argsRecordList(baseToken: string, tableId: string, limit: number, offset: number): string[] {
  const args = ["base", "+record-list", "--base-token", baseToken, "--table-id", tableId, "--as", "user", "--limit", String(limit)];
  if (offset > 0) args.push("--offset", String(offset));
  return args;
}

export function argsRecordBatchUpdate(baseToken: string, tableId: string, recordsJson: string, dryRun: boolean): string[] {
  const args = ["base", "+record-batch-update", "--base-token", baseToken, "--table-id", tableId, "--as", "user", "--json", recordsJson];
  if (dryRun) args.push("--dry-run");
  return args;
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
