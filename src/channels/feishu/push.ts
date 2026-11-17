// 推送：把本地需求写回飞书表格。默认走影子模式（--dry-run），零真实写操作。
// 线格式与本地不同，依据 +record-list 实测回读形状：
//   下拉列 4 个（需求方类型/提交方式/优先级/状态）飞书只接受单元素数组，如 ["高"]
//   多选列 1 个（标签）接受字符串数组，如 ["成本表","看板"]；本地用逗号拼接
//   其余 15 个文本列接受裸字符串

import type { Wish } from "../../types.ts";
import { wishToFeishu } from "./field-map.ts";
import { argsRecordBatchUpdate, runLark } from "./client.ts";
import type { LarkContext } from "./client.ts";

// 实测类型表：这 4 列是单选下拉，第 5 列是多选下拉，其余 15 列是文本
export const SELECT_COLUMNS: string[] = ["需求方类型", "提交方式", "优先级", "状态"];
export const MULTI_SELECT_COLUMNS: string[] = ["标签"];
export const MAX_RECORDS_PER_CALL = 200;

export interface PushItem {
  recordId: string;
  wish: Wish;
}

export interface PushResult {
  ok: boolean;
  dryRun: boolean;
  records: number;
  error?: string;
}

export function toWireColumns(wish: Wish): Record<string, unknown> {
  const mapped = wishToFeishu(wish);
  const out: Record<string, unknown> = {};
  for (const column of Object.keys(mapped)) {
    const value = mapped[column] === undefined ? "" : mapped[column];
    if (SELECT_COLUMNS.indexOf(column) !== -1) {
      out[column] = value === "" ? [] : [value];
      continue;
    }
    if (MULTI_SELECT_COLUMNS.indexOf(column) !== -1) {
      out[column] = value === "" ? [] : value.split(",").filter((x) => x !== "");
      continue;
    }
    out[column] = value;
  }
  return out;
}

export function buildBatchUpdatePayload(items: PushItem[]): string {
  const updateRecords: Record<string, Record<string, unknown>> = {};
  for (const item of items) {
    updateRecords[item.recordId] = toWireColumns(item.wish);
  }
  return JSON.stringify({ update_records: updateRecords });
}

export function pushWishes(
  ctx: LarkContext,
  baseToken: string,
  tableId: string,
  items: PushItem[],
  dryRun: boolean,
): PushResult {
  if (items.length === 0) return { ok: true, dryRun: dryRun, records: 0 };
  if (items.length > MAX_RECORDS_PER_CALL) {
    return {
      ok: false,
      dryRun: dryRun,
      records: 0,
      error: "飞书单次写回上限 " + MAX_RECORDS_PER_CALL + " 条，本次 " + items.length + " 条",
    };
  }
  const run = runLark(ctx, argsRecordBatchUpdate(baseToken, tableId, buildBatchUpdatePayload(items), dryRun));
  if (!run.ok) return { ok: false, dryRun: dryRun, records: 0, error: run.error };
  return { ok: true, dryRun: dryRun, records: items.length };
}
