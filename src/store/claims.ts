// 认领账本：<dataDir>/claims/<wishId>.json —— 与 workspace/scripts/ww-claim.sh 同一份文件、同一个格式。
//
// 为什么命令也要写它：许愿池有两个载体（监控 + 干活），同一件事的「已交付」结论必须让干活载体看得见，
// 否则它下一跳就会把这条已经做完的需求再取走做一遍。prompt 里写「记得 claim」靠不住（2026-12-01 那次
// 就是靠 prompt），所以 admit 在判定「群内已交付」时自己落这一笔。
//
// 格式与 ww-claim.sh 逐字一致：{wishId, owner, note, ref, ts(秒)}
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ClaimRecord {
  wishId: string;
  owner: string;
  note: string;
  ref: string;
  ts: number; // 秒，与 ww-claim.sh 的 date +%s 同单位
}

export function claimsDir(dataDir: string): string {
  return join(dataDir, "claims");
}

export function claimPath(dataDir: string, wishId: string): string {
  return join(claimsDir(dataDir), wishId + ".json");
}

export function writeClaim(dataDir: string, record: ClaimRecord): string {
  const dir = claimsDir(dataDir);
  mkdirSync(dir, { recursive: true });
  const path = claimPath(dataDir, record.wishId);
  writeFileSync(path, JSON.stringify(record), "utf8");
  return path;
}

export function hasClaim(dataDir: string, wishId: string): boolean {
  return existsSync(claimPath(dataDir, wishId));
}
