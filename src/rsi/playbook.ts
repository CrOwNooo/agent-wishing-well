// 变异层：可回滚的"经验文件"。
//
// 为什么不是直接改提示词：提示词住在 install.ts 里，install 一跑就覆盖，改了等于没改；
// 而且提示词是所有人共用的，一条经验写错会同时污染所有任务。这里按任务类别分文件、
// 只允许追加、每次写都有备份与回滚指针 —— 三个条件缺一个，经验就会变成慢性中毒。

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskClass } from "../domain/task-class.ts";

// 经验文件必须小：它每轮都会进 prompt，长一倍就是每轮多付一倍输入成本。
// 到顶了不是继续加，而是先淘汰一条 —— 强制"哪条真的有用"的判断。
export const PLAYBOOK_MAX_BYTES = 6 * 1024;

export type MutationTier = "t1" | "t2" | "t3" | "t4";

export interface MutationRecord {
  id: string;
  ts: string;
  taskClass: TaskClass | "none";
  tier: MutationTier;
  kind: string; // 改了什么（参数名 / 规则摘要）
  baseline: string; // 改之前的指标值
  expected: string; // 期望往哪个方向变
  rollback: string; // 回滚指针（备份文件路径，或 "git:<sha>"）
  windowRuns: number; // 观察多少个样本后判定
  status: "open" | "kept" | "rolled-back";
}

export interface ApplyResult {
  ok: boolean;
  path?: string;
  backup?: string;
  error?: string;
}

function rsiDir(dataDir: string): string {
  return join(dataDir, "rsi");
}

export function playbookPath(dataDir: string, taskClass: TaskClass): string {
  return join(rsiDir(dataDir), "playbook", taskClass + ".md");
}

export function mutationsPath(dataDir: string): string {
  return join(rsiDir(dataDir), "mutations.jsonl");
}

export function readPlaybook(dataDir: string, taskClass: TaskClass): string {
  const path = playbookPath(dataDir, taskClass);
  if (!existsSync(path)) return "";
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

// 只追加，且带备份。规则文本必须有证据指针 —— 没有出处的经验就是猜测。
export function appendRule(
  dataDir: string,
  taskClass: TaskClass,
  rule: { ts: string; text: string; evidence: string },
): ApplyResult {
  const text = rule.text.trim();
  if (text === "") return { ok: false, error: "规则为空" };
  if (rule.evidence.trim() === "") return { ok: false, error: "规则必须带证据指针（失败码 / 需求ID / 台账行）" };
  const path = playbookPath(dataDir, taskClass);
  const current = readPlaybook(dataDir, taskClass);
  const line = "- " + text + "（" + rule.evidence.trim() + "，" + rule.ts + "）\n";
  if (Buffer.byteLength(current + line, "utf8") > PLAYBOOK_MAX_BYTES) {
    return { ok: false, error: "经验文件超过 " + PLAYBOOK_MAX_BYTES + " 字节上限：先淘汰一条再追加" };
  }
  try {
    mkdirSync(join(rsiDir(dataDir), "playbook"), { recursive: true });
    let backup: string | undefined;
    if (current !== "") {
      backup = path + ".bak-" + String(Date.parse(rule.ts));
      copyFileSync(path, backup);
    }
    const header = current === "" ? "# 经验（" + taskClass + " 类）\n\n只追加、可回滚；每行末尾是证据指针。\n\n" : "";
    writeFileSync(path, current + header + line, "utf8");
    const result: ApplyResult = { ok: true, path: path };
    if (backup !== undefined) result.backup = backup;
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

// 回滚：把备份原样写回。备份不存在就是失败，不许"当成回滚成功"。
export function rollbackPlaybook(dataDir: string, taskClass: TaskClass, backupPath: string): ApplyResult {
  const path = playbookPath(dataDir, taskClass);
  if (!existsSync(backupPath)) return { ok: false, error: "备份不存在：" + backupPath };
  try {
    copyFileSync(backupPath, path);
    return { ok: true, path: path, backup: backupPath };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

export function recordMutation(dataDir: string, record: MutationRecord): boolean {
  try {
    mkdirSync(rsiDir(dataDir), { recursive: true });
    const filePath = mutationsPath(dataDir);
    const line = JSON.stringify(record) + "\n";
    const prefix = existsSync(filePath) ? (readFileSync(filePath, "utf8").endsWith("\n") ? "" : "\n") : "";
    writeFileSync(filePath, prefix + line, { encoding: "utf8", flag: "a" });
    return true;
  } catch {
    return false;
  }
}

export function readMutations(dataDir: string): MutationRecord[] {
  const filePath = mutationsPath(dataDir);
  if (!existsSync(filePath)) return [];
  const out: MutationRecord[] = [];
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const fields = parsed as Record<string, unknown>;
    const id = fields["id"];
    const ts = fields["ts"];
    const status = fields["status"];
    if (typeof id !== "string" || typeof ts !== "string") continue;
    out.push({
      id: id,
      ts: ts,
      taskClass: (typeof fields["taskClass"] === "string" ? (fields["taskClass"] as TaskClass | "none") : "none"),
      tier: (typeof fields["tier"] === "string" ? (fields["tier"] as MutationTier) : "t2"),
      kind: typeof fields["kind"] === "string" ? fields["kind"] : "",
      baseline: typeof fields["baseline"] === "string" ? fields["baseline"] : "",
      expected: typeof fields["expected"] === "string" ? fields["expected"] : "",
      rollback: typeof fields["rollback"] === "string" ? fields["rollback"] : "",
      windowRuns: typeof fields["windowRuns"] === "number" ? fields["windowRuns"] : 7,
      status: status === "kept" || status === "rolled-back" ? status : "open",
    });
  }
  return out;
}
