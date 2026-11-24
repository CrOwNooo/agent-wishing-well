// 推送：把本地需求写回飞书表格。默认走影子模式（--dry-run），零真实写操作。
// 线格式与本地不同，依据 +record-list 实测回读形状：
//   下拉列 4 个（需求方类型/提交方式/优先级/状态）飞书只接受单元素数组，如 ["高"]
//   多选列 1 个（标签）接受字符串数组，如 ["成本表","看板"]；本地用逗号拼接
//   其余 15 个文本列接受裸字符串

import type { Wish } from "../../types.ts";
import { wishToFeishu } from "./field-map.ts";
import { argsRecordBatchCreate, argsRecordBatchUpdate, runLarkWithJson } from "./client.ts";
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

// 列值 → 线格式：单选/多选列飞书只接受数组，其余是裸字符串。只有这一处规则，新建、整行更新、局部更新共用
export function toWireValues(columns: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const column of Object.keys(columns)) {
    const value = columns[column] === undefined ? "" : columns[column];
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

export function toWireColumns(wish: Wish): Record<string, unknown> {
  return toWireValues(wishToFeishu(wish));
}

// 单行局部更新：只写这次真正要改的列，别的列一个字节都不碰。
// 为什么不复用整行推送：那个按整个 Wish 拼 16 列，拿它改状态会把「说明」等列一起覆盖成空值。
export function buildColumnUpdatePayload(recordId: string, columns: Record<string, string>): string {
  const updateRecords: Record<string, Record<string, unknown>> = {};
  updateRecords[recordId] = toWireValues(columns);
  return JSON.stringify({ update_records: updateRecords });
}

export function updateColumns(
  ctx: LarkContext,
  baseToken: string,
  tableId: string,
  recordId: string,
  columns: Record<string, string>,
  dryRun: boolean,
): PushResult {
  if (Object.keys(columns).length === 0) {
    return { ok: false, dryRun: dryRun, records: 0, error: "局部更新至少要给一列" };
  }
  const payload = buildColumnUpdatePayload(recordId, columns);
  const run = runLarkWithJson(ctx, argsRecordBatchUpdate(baseToken, tableId, payload, dryRun), payload);
  if (!run.ok) return { ok: false, dryRun: dryRun, records: 0, error: run.error };
  return { ok: true, dryRun: dryRun, records: 1 };
}

export function buildBatchUpdatePayload(items: PushItem[]): string {
  const updateRecords: Record<string, Record<string, unknown>> = {};
  for (const item of items) {
    updateRecords[item.recordId] = toWireColumns(item.wish);
  }
  return JSON.stringify({ update_records: updateRecords });
}

// 新建记录的载荷与批量更新同构：每条一次字段映射，唯一区别是外层键叫 create_records
export function buildCreatePayload(wishes: Wish[]): string {
  const createRecords: Record<string, unknown>[] = [];
  for (const wish of wishes) {
    createRecords.push(toWireColumns(wish));
  }
  return JSON.stringify({ create_records: createRecords });
}

// 新建需求：只认本地 Wish，字段映射与写回复用同一张表，避免「新建的列名和更新的列名不一样」
export function createWishes(
  ctx: LarkContext,
  baseToken: string,
  tableId: string,
  wishes: Wish[],
  dryRun: boolean,
): PushResult {
  if (wishes.length === 0) return { ok: true, dryRun: dryRun, records: 0 };
  if (wishes.length > MAX_RECORDS_PER_CALL) {
    return {
      ok: false,
      dryRun: dryRun,
      records: 0,
      error: "飞书单次新建上限 " + MAX_RECORDS_PER_CALL + " 条，本次 " + wishes.length + " 条",
    };
  }
  const payload = buildCreatePayload(wishes);
  const run = runLarkWithJson(ctx, argsRecordBatchCreate(baseToken, tableId, payload, dryRun), payload);
  if (!run.ok) return { ok: false, dryRun: dryRun, records: 0, error: run.error };
  return { ok: true, dryRun: dryRun, records: wishes.length };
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
  const payload = buildBatchUpdatePayload(items);
  const run = runLarkWithJson(ctx, argsRecordBatchUpdate(baseToken, tableId, payload, dryRun), payload);
  if (!run.ok) return { ok: false, dryRun: dryRun, records: 0, error: run.error };
  return { ok: true, dryRun: dryRun, records: items.length };
}
