/**
 * 共享凭据解析 — 复用 ~/.dsh/.credentials.yaml（3080 实例已在用同一份）。
 * 只读，不写入、不修改任何已安装插件本体。
 */
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function credentialsPath(): string {
  return process.env["DSH_CREDENTIALS_FILE"] ?? join(homedir(), ".dsh", ".credentials.yaml");
}

/**
 * 从凭据库读取某个 ref 的值。文件是极简 YAML（refs: 下两空格缩进的 key: value），
 * 这里只做行解析，避免引入 YAML 依赖。
 */
export function readCredential(ref: string): string | undefined {
  const fromEnv = process.env[ref];
  if (fromEnv) return fromEnv;
  const path = credentialsPath();
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  let inRefs = false;
  for (const line of text.split("\n")) {
    if (/^refs:\s*$/.test(line)) { inRefs = true; continue; }
    if (/^[A-Za-z_]/.test(line)) { inRefs = false; continue; }
    if (!inRefs) continue;
    const m = line.match(/^\s+([A-Za-z0-9_]+):\s*(.*)$/);
    if (m && m[1] === ref) return m[2]?.trim();
  }
  return undefined;
}
