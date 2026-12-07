// 认领账本：<dataDir>/claims/<wishId>.json —— 同一件事只做一遍的锁。
//
// 为什么命令也要写它：许愿池有两个载体（监控 + 干活），同一件事的「已交付」结论必须让干活载体看得见，
// 否则它下一跳就会把这条已经做完的需求再取走做一遍。prompt 里写「记得 claim」靠不住（2026-12-01 那次
// 就是靠 prompt），所以 admit 在判定「群内已交付」时自己落这一笔。
//
// 格式：{wishId, owner, note, ref, ts(秒)}
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ClaimRecord {
  wishId: string;
  owner: string;
  note: string;
  ref: string;
  ts: number; // Unix 秒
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

// ── 认领闸门（同一件事只做一遍的锁）────────────────────────────────────────────
// 为什么在包里而不是外部脚本：prompt 曾经引用一个宿主机器上的 shell 脚本，
// 那个脚本不在包内 —— 装到别的机器上闸门就静默失效，重复做活立刻复发。
// 现在判据随包分发，账本落在 <dataDir>/claims/<wishId>.json。

export interface PendingRecord {
  wishId: string;
  messageId?: string;
  senderId?: string;
  chatId?: string;
  content?: string;
  ts: number; // 秒
}

export function pendingDir(dataDir: string): string {
  return join(dataDir, "pending");
}

export function pendingPath(dataDir: string, wishId: string): string {
  return join(pendingDir(dataDir), wishId + ".json");
}

// 认领闸门的三种结论。BUSY = 别人正在干，本轮必须让位。
export type ClaimVerdict =
  | { state: "FREE"; wishId: string; detail: string }
  | { state: "STALE"; wishId: string; detail: string }
  | { state: "BUSY"; wishId: string; detail: string };

export interface ClaimCheckOptions {
  staleMinutes: number; // 认领多久没更新算失效
  pendingMinutes: number; // 在场标记多久内算「交互会话可能在做」
  nowSeconds: number;
}

export const DEFAULT_STALE_MINUTES = 120;
export const DEFAULT_PENDING_MINUTES = 45;

function readJson<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined; // 半截文件/坏 JSON 当作不存在：宁可放行，也不能因为读不动就永远卡住
  }
}

// 纯读、不联网、不写盘。三态判定：
//   1. 没有认领文件 → 先看在场标记（新鲜就让位），否则 FREE；
//   2. 认领备注以 DONE 开头 → FREE（已完成，谁都不许再做）；
//   3. 超过 staleMinutes 没更新 → STALE（可接手）；
//   4. 其余 → BUSY。
export function checkClaim(dataDir: string, wishId: string, options: ClaimCheckOptions): ClaimVerdict {
  const claim = readJson<ClaimRecord>(claimPath(dataDir, wishId));
  if (claim === undefined) {
    const pending = readJson<PendingRecord>(pendingPath(dataDir, wishId));
    if (pending !== undefined) {
      const age = Math.floor((options.nowSeconds - Number(pending.ts ?? 0)) / 60);
      if (age <= options.pendingMinutes) {
        const content = String(pending.content ?? "").slice(0, 60).replace(/\n/g, " ");
        return {
          state: "BUSY",
          wishId: wishId,
          detail:
            "BUSY " + wishId + " owner=交互会话在场 age=" + String(age) +
            "m note=消息刚到，交互会话可能已在做 content=" + content,
        };
      }
    }
    return { state: "FREE", wishId: wishId, detail: "FREE " + wishId };
  }
  const age = Math.floor((options.nowSeconds - Number(claim.ts ?? 0)) / 60);
  const note = String(claim.note ?? "");
  if (note.startsWith("DONE")) {
    return {
      state: "FREE",
      wishId: wishId,
      detail: "FREE " + wishId + " (已完成: " + note.slice(4).trim().slice(0, 60) + ")",
    };
  }
  if (age > options.staleMinutes) {
    return {
      state: "STALE",
      wishId: wishId,
      detail: "STALE " + wishId + " owner=" + String(claim.owner ?? "") + " age=" + String(age) + "m note=" + note,
    };
  }
  return {
    state: "BUSY",
    wishId: wishId,
    detail:
      "BUSY " + wishId + " owner=" + String(claim.owner ?? "") + " age=" + String(age) +
      "m note=" + note + " ref=" + String(claim.ref ?? ""),
  };
}

// 完成/释放：与 claim 写同一份文件，只把 note 前缀改成 DONE（shell 版 done 就是这个语义）。
export function markClaimDone(dataDir: string, wishId: string, owner: string, note: string): string {
  return writeClaim(dataDir, { wishId: wishId, owner: owner, note: "DONE " + note, ref: "", ts: Math.floor(Date.now() / 1000) });
}
