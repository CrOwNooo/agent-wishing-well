// 「验收通知时间」列的主要写入方（2026-12-24 RSI t3 提案 WW-DCE44FBC）。
// 另一处写入方是交互路径的 update --state 待验收（2026-12-29 RSI t3 提案 WW-AE839759）：
// 群里当场交付后直接 update 落表、不走 send --wish-id，那里在进入待验收且该列为空时补此刻。
//
// 为什么必须由发送路径写：这一列 12-21 之后停更 —— 读/写映射与 schema 里都有它，
// 但全仓没有任何地方赋值；3 条待验收行通知明明发出去了，列却是空的。
// 后果：超期计时只能回落「最近回复时间」（rules.ts acceptanceAnchorIso），
// 返工重进待验收时新旧锚点容易混，accept 时长也失去一个真实时刻。
//
// 判据刻意窄：只有「这一行此刻是待验收」或「正文本身就是验收通知（含『请验收』）」才写。
// 回执（已排期）、受阻通知等即使正文里带了 WW-… 也不许写 ——
// 那一列的含义是「验收通知发出的时刻」，不是「任何通知的时刻」。
// 留「正文含请验收」这条兜底是因为顺序可能反：载体先发通知再 report ready，
// 那一刻行还是「进行中」；通知已经发出去了，这一列就该记下这个时刻。
// 时间由调用方传入（deps.now()），本模块不取墙上时钟，测试才能钉死。

import { FEISHU_FIELDS } from "./field-map.ts";
import { pullWishes } from "./pull.ts";
import { updateColumns } from "./push.ts";
import type { LarkContext } from "./client.ts";

export interface NotifyTimeResult {
  ok: boolean;
  written: boolean;
  reason?: string;
  error?: string;
}

// 从正文里认需求ID：恰好一个 WW-… 才算数（多个就不知道该写哪一行，宁可不动）。
// 这是给「命令漏了 --wish-id」留的兜底 —— 但状态闸门仍会挡住非待验收的行。
export function extractWishId(text: string): string | undefined {
  const matches = text.match(/WW-[0-9A-F]{8}/g);
  if (matches === null) return undefined;
  const unique: string[] = [];
  for (const id of matches) {
    if (unique.indexOf(id) === -1) unique.push(id);
  }
  return unique.length === 1 ? unique[0] : undefined;
}

export function recordAcceptanceNotified(
  ctx: LarkContext,
  baseToken: string,
  tableId: string,
  wishId: string,
  nowIso: string,
  dryRun: boolean,
  markdown: string = "",
): NotifyTimeResult {
  if (wishId === "") return { ok: true, written: false, reason: "no-wish-id" };
  const pulled = pullWishes(ctx, baseToken, tableId, nowIso, 100);
  if (!pulled.ok) return { ok: false, written: false, error: pulled.error ?? "拉取需求失败" };
  let recordId = "";
  let state = "";
  for (const row of pulled.rows) {
    const demandId = row.fields[FEISHU_FIELDS.demandId];
    if (demandId === wishId || row.recordId === wishId) {
      recordId = row.recordId;
      state = row.wish.state;
      break;
    }
  }
  if (recordId === "") return { ok: false, written: false, error: "需求池里没有 " + wishId };
  // 只有待验收行、或正文本身就是验收通知时才写：这一列是验收通知的时刻，不是任何通知的时刻。
  const isAcceptanceNotice = markdown.indexOf("请验收") !== -1;
  if (state !== "待验收" && !isAcceptanceNotice) {
    return { ok: true, written: false, reason: "state=" + state };
  }
  const columns: Record<string, string> = {};
  columns[FEISHU_FIELDS.acceptanceNotifiedAt] = nowIso;
  const written = updateColumns(ctx, baseToken, tableId, recordId, columns, dryRun);
  if (!written.ok) return { ok: false, written: false, error: written.error ?? "写回失败" };
  return { ok: true, written: true };
}
