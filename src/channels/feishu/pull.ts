// 拉取：把飞书表格读回本地。飞书返回的两种 JSON 形状完全不同，必须分开解析：
//   +field-list   → payload.data.fields[] 是对象数组 { id, name, type, ... }，列名取 .name
//   +record-list  → payload.data.fields[] 是裸字符串数组（列名），payload.data.data[] 是二维字符串行（按列序）

import type { Wish } from "../../types.ts";
import { FEISHU_FIELDS, feishuToWish } from "./field-map.ts";
import { argsRecordList, runLark } from "./client.ts";
import type { LarkContext } from "./client.ts";

export const RECORD_ID_KEY = "__recordId";

export interface PulledRow {
  recordId: string;
  fields: Record<string, string>;
  wish: Wish;
}

export interface PullResult {
  ok: boolean;
  rows: PulledRow[];
  error?: string;
  // 触到分页上限时为 true：rows 是前 N 页，不是整张表。
  // 为什么必须显式标出来：去重（collect/admit）依赖「整张表」，半张表会让同一条消息重复建单；
  // 而 pool/tick 只需要看得见行，截断不影响正确性。两类调用方必须能分辨，所以不在这里抛错。
  truncated?: boolean;
}

// 类型谓词：typeof x === "object" 只收窄到 object，收不到 Record<string, unknown>，必须显式写出形状
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  return value;
}

// 字段名清单：两种响应的 data.fields 形状不同——field-list 是对象数组（列名在 .name），
// record-list 是裸字符串数组（元素本身就是列名）；两种顺序都即列序
export function parseFieldNames(payload: unknown): string[] {
  const top = asRecord(payload);
  if (top === undefined) throw new Error("飞书 field-list/record-list 返回不是对象");
  const data = asRecord(top["data"]);
  if (data === undefined) throw new Error("飞书 field-list/record-list 返回缺少 data，顶层键=" + Object.keys(top).join(","));
  const fields = data["fields"];
  if (!Array.isArray(fields)) throw new Error("飞书 field-list/record-list 返回缺少 data.fields，data 键=" + Object.keys(data).join(","));
  const names: string[] = [];
  for (const entry of fields) {
    // record-list：元素是字符串，直接就是列名
    if (typeof entry === "string") {
      if (entry !== "") names.push(entry);
      continue;
    }
    // field-list：元素是对象，列名取 .name；其他类型一律跳过
    const item = asRecord(entry);
    if (item === undefined) continue;
    const name = item["name"];
    if (typeof name === "string" && name !== "") names.push(name);
  }
  return names;
}

// 行解析：data.data 是二维字符串数组，靠 columnNames 的列序对齐；行值不带字段名
export function parseRecordList(payload: unknown, columnNames: string[]): Record<string, string>[] {
  const top = asRecord(payload);
  if (top === undefined) throw new Error("飞书 record-list 返回不是对象");
  const data = asRecord(top["data"]);
  if (data === undefined) throw new Error("飞书 record-list 返回缺少 data，顶层键=" + Object.keys(top).join(","));
  const rows = data["data"];
  if (!Array.isArray(rows)) throw new Error("飞书 record-list 返回缺少 data.data，data 键=" + Object.keys(data).join(","));
  const idRaw = data["record_id_list"];
  const ids: unknown[] = Array.isArray(idRaw) ? idRaw : [];
  const out: Record<string, string>[] = [];
  for (let i = 0; i < rows.length; i++) {
    const cells = rows[i];
    const line: Record<string, string> = {};
    if (Array.isArray(cells)) {
      for (let c = 0; c < columnNames.length; c++) {
        // noUncheckedIndexedAccess 下标访问含 undefined，先绑定到 const 再判空，才可当索引用
        const name = columnNames[c];
        if (name === undefined) continue;
        const cell = cells[c];
        line[name] = cell === undefined || cell === null ? "" : String(cell);
      }
    }
    const id = ids[i];
    line[RECORD_ID_KEY] = typeof id === "string" ? id : "";
    out.push(line);
  }
  return out;
}

// has_more 只在严格为 true 时继续翻页：字段缺失或不是布尔都当作「没有更多」，宁可少翻也不空转
function readHasMore(payload: unknown): boolean {
  const top = asRecord(payload);
  if (top === undefined) return false;
  const data = asRecord(top["data"]);
  if (data === undefined) return false;
  return data["has_more"] === true;
}

// 表单新建的行没有「最近回复时间 / 提出时间」，用本轮时刻兜底，否则 updatedAt 为空串会让停滞自愈永远不触发
function toPulledRow(raw: Record<string, string>, nowIso: string): PulledRow {
  const recordIdRaw = raw[RECORD_ID_KEY];
  const recordId = recordIdRaw === undefined ? "" : recordIdRaw;
  const fields: Record<string, string> = {};
  for (const name of Object.keys(raw)) {
    if (name === RECORD_ID_KEY) continue;
    const value = raw[name];
    if (value === undefined) continue;
    fields[name] = value;
  }
  const wish = feishuToWish(fields, recordId);
  if (wish.createdAt === "") wish.createdAt = nowIso;
  if (wish.updatedAt === "") wish.updatedAt = nowIso;
  return { recordId: recordId, fields: fields, wish: wish };
}

// 安全上限：单次 +record-list 默认最多 100 条，靠 data.has_more + --offset 翻页；
// 万一服务端 has_more 恒为 true，翻到上限即停，绝不死循环
export const MAX_RECORD_PAGES = 50;

export function pullWishes(ctx: LarkContext, baseToken: string, tableId: string, nowIso: string, limit: number): PullResult {
  // 必须翻页：+record-list 单次默认只返回前 100 条，后面的行会被静默丢弃（不报错），需求超过 100 条时数据就少了
  const rows: PulledRow[] = [];
  let offset = 0;
  // 循环外声明：跑满上限时还要用它判断「服务端是否仍说 has_more」。
  let more = false;
  for (let page = 0; page < MAX_RECORD_PAGES; page++) {
    // 每轮都带上当前 offset：offset=0 时参数与旧版完全一致
    const recordRun = runLark(ctx, argsRecordList(baseToken, tableId, limit, offset));
    // 任一轮失败即整体失败：保持「要么整张表、要么报错」的语义，不返回半张表
    if (!recordRun.ok) return { ok: false, rows: [], error: recordRun.error };

    let pageCount = 0;
    try {
      const payload = JSON.parse(recordRun.stdout);
      // 列名取本轮自己的 payload：跨轮复用列名，列序一变就会静默串列
      const pageRows = parseRecordList(payload, parseFieldNames(payload));
      for (const raw of pageRows) rows.push(toPulledRow(raw, nowIso));
      pageCount = pageRows.length;
      more = readHasMore(payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, rows: [], error: message };
    }

    // 下一轮的起点 = 已取回的行数；服务端说没有更多就停
    offset += pageCount;
    if (!more) break;
  }
  // 跑到上限还没见到 has_more=false：表比我们的翻页能力大，返回的是一部分。
  if (more) {
    return { ok: true, rows: rows, truncated: true };
  }
  return { ok: true, rows: rows };
}
