// 飞书「建完库之后」的表单流转 argv 验收套件：只拆参数数组对着断言，不执行任何 lark-cli 命令。
// 守四件事：①--question-ids 与 --questions 的 10 条上限都必须切片，顺序即执行顺序；
// ②+form-questions-delete 每一条都必须同时带 --keep-field 和 --yes——缺前者会把列和列里的数据一起删掉，
//   缺后者这条 high-risk-write 会被拒（两句都是 lark-cli --help 原文）；
// ③只读命令（list / share-get）不许带任何写开关；④dryRun 与 --dry-run 一一对应。
import { deepStrictEqual, strictEqual } from "node:assert";
import { test } from "node:test";
import { WISH_FORM_FIELDS } from "../src/channels/feishu/schema.ts";
import {
  argsFormQuestionsDelete,
  argsFormQuestionsList,
  argsFormQuestionsUpdate,
  argsFormShareGet,
} from "../src/channels/feishu/provision.ts";
import type { FormQuestionPatch } from "../src/channels/feishu/provision.ts";

const BASE_TOKEN = "bascnProvision";
const TABLE_ID = "tblProvision";
const FORM_ID = "frmProvision";

// 表单收的 4 列之外的 16 个内部列：建完表单要把这些题目从表单里摘掉，
// 否则填表人会看见「状态」「看板卡ID」「验收时间」这些本该由 agent 回写的列。
const SIXTEEN_INTERNAL_FIELDS: string[] = [
  "需求方", "需求方open_id", "需求方类型", "需求来源", "提交方式", "标签",
  "状态", "需求ID", "提出时间", "期望完成时间", "看板卡ID", "Agent 回复",
  "最近回复时间", "验收通知时间", "验收意见", "验收时间",
];
strictEqual(SIXTEEN_INTERNAL_FIELDS.length, 16);

// 4 个表单列 + 16 个内部列必须正好是 20 列，且互不重叠——漏一个或多个都会在这里红
strictEqual(WISH_FORM_FIELDS.length + SIXTEEN_INTERNAL_FIELDS.length, 20);
for (const name of WISH_FORM_FIELDS) {
  strictEqual(SIXTEEN_INTERNAL_FIELDS.indexOf(name), -1, "内部列不该出现在表单列里：" + name);
}

// 11 条 patch：比 --questions 的上限（10）多一条，钉住 update 的切片边界
const ELEVEN_PATCHES: FormQuestionPatch[] = [
  { id: "fld01", title: "需求标题", required: true },
  { id: "fld02", title: "说明", required: true },
  { id: "fld03", title: "验收标准" },
  { id: "fld04", title: "优先级", required: true },
  { id: "fld05", title: "需求方" },
  { id: "fld06", title: "需求方类型" },
  { id: "fld07", title: "需求来源" },
  { id: "fld08", title: "提交方式" },
  { id: "fld09", title: "期望完成时间" },
  { id: "fld10", title: "验收意见" },
  { id: "fld11", title: "验收时间" },
];
strictEqual(ELEVEN_PATCHES.length, 11);

// 按标志取它后面那个值：取不到就抛错——不用非空断言收窄，把「少了个参数」变成指名道姓的失败
function valueOf(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index < 0) {
    throw new Error("argv 缺少标志：" + flag);
  }
  const value = args[index + 1];
  if (value === undefined) {
    throw new Error("argv 的标志没有取值：" + flag);
  }
  return value;
}

// 按序号取一条 argv：取不到就抛错——不用非空断言收窄，把「切片少了一条」变成指名道姓的失败
function callAt(calls: string[][], index: number): string[] {
  const args = calls[index];
  if (args === undefined) {
    throw new Error("切片数量不足：要第 " + index + " 条，实际只有 " + calls.length + " 条");
  }
  return args;
}

// 多值标志解析回数组：解析不出数组就指名道姓地抛错，不静默通过
function jsonArrayOf(args: string[], flag: string): unknown[] {
  const parsed: unknown = JSON.parse(valueOf(args, flag));
  if (!Array.isArray(parsed)) {
    throw new Error(flag + " 不是 JSON 数组");
  }
  return parsed;
}

// 把 JSON 值当「字段名 → 值」读，不做类型断言：unknown 只有过了 typeof 判定才允许当值用
function fieldsOf(value: unknown): Map<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new Error("不是对象：" + JSON.stringify(value));
  }
  const fields = new Map<string, unknown>();
  for (const [key, item] of Object.entries(value)) {
    fields.set(key, item);
  }
  return fields;
}

// 每条 argv 都必须带 --dry-run，且必须落在末尾（拼在末尾是 lark-cli 的既有约定）
function assertAllDryRun(calls: string[][]): void {
  for (const args of calls) {
    strictEqual(args[args.length - 1], "--dry-run");
    strictEqual(args.indexOf("--dry-run"), args.length - 1);
  }
}

// 每条 argv 都不许出现 --dry-run
function assertNoDryRun(calls: string[][]): void {
  for (const args of calls) {
    strictEqual(args.indexOf("--dry-run"), -1);
  }
}

test("16 个内部列给 delete → 恰好 2 条 argv（10 + 6），顺序不变", () => {
  const calls = argsFormQuestionsDelete(BASE_TOKEN, TABLE_ID, FORM_ID, SIXTEEN_INTERNAL_FIELDS, false);
  strictEqual(calls.length, 2);
  deepStrictEqual(jsonArrayOf(callAt(calls, 0), "--question-ids"), SIXTEEN_INTERNAL_FIELDS.slice(0, 10));
  deepStrictEqual(jsonArrayOf(callAt(calls, 1), "--question-ids"), SIXTEEN_INTERNAL_FIELDS.slice(10));
  strictEqual(jsonArrayOf(callAt(calls, 1), "--question-ids").length, 6);
});

test("delete 每一条都必须同时带 --keep-field 与 --yes（缺前者删列删数据，缺后者被拒）", () => {
  const calls = argsFormQuestionsDelete(BASE_TOKEN, TABLE_ID, FORM_ID, SIXTEEN_INTERNAL_FIELDS, false);
  for (const args of calls) {
    strictEqual(args.indexOf("--keep-field") >= 0, true, "缺 --keep-field 会把列和数据一起删掉");
    strictEqual(args.indexOf("--yes") >= 0, true, "缺 --yes 这条 high-risk-write 会被拒");
  }
});

test("11 条 patch 给 update → 恰好 2 条（10 + 1），且每条 --questions 里每项都带 id", () => {
  const calls = argsFormQuestionsUpdate(BASE_TOKEN, TABLE_ID, FORM_ID, ELEVEN_PATCHES, false);
  strictEqual(calls.length, 2);
  strictEqual(jsonArrayOf(callAt(calls, 0), "--questions").length, 10);
  strictEqual(jsonArrayOf(callAt(calls, 1), "--questions").length, 1);
  // 全量覆盖语义：每项必须带 id，漏了就等于让 lark-cli 拿不到要改的是哪条题目
  for (const args of calls) {
    for (const item of jsonArrayOf(args, "--questions")) {
      strictEqual(fieldsOf(item).get("id") === undefined, false, "patch 项缺少 id");
    }
  }
  const first = fieldsOf(jsonArrayOf(callAt(calls, 0), "--questions")[0]);
  strictEqual(first.get("title"), "需求标题");
  strictEqual(first.get("required"), true);
});

test("正好 10 条不切片；空数组不产生任何调用", () => {
  const tenIds = SIXTEEN_INTERNAL_FIELDS.slice(0, 10);
  strictEqual(argsFormQuestionsDelete(BASE_TOKEN, TABLE_ID, FORM_ID, tenIds, false).length, 1);
  strictEqual(argsFormQuestionsUpdate(BASE_TOKEN, TABLE_ID, FORM_ID, ELEVEN_PATCHES.slice(0, 10), false).length, 1);
  strictEqual(argsFormQuestionsDelete(BASE_TOKEN, TABLE_ID, FORM_ID, [], false).length, 0);
  strictEqual(argsFormQuestionsUpdate(BASE_TOKEN, TABLE_ID, FORM_ID, [], false).length, 0);
});

test("dryRun 双断言：true 时每一条都带 --dry-run 且在末尾，false 时一条都不带", () => {
  assertAllDryRun(argsFormQuestionsDelete(BASE_TOKEN, TABLE_ID, FORM_ID, SIXTEEN_INTERNAL_FIELDS, true));
  assertAllDryRun(argsFormQuestionsUpdate(BASE_TOKEN, TABLE_ID, FORM_ID, ELEVEN_PATCHES, true));
  assertAllDryRun([argsFormQuestionsList(BASE_TOKEN, TABLE_ID, FORM_ID, true)]);
  assertAllDryRun([argsFormShareGet(BASE_TOKEN, TABLE_ID, FORM_ID, true)]);

  assertNoDryRun(argsFormQuestionsDelete(BASE_TOKEN, TABLE_ID, FORM_ID, SIXTEEN_INTERNAL_FIELDS, false));
  assertNoDryRun(argsFormQuestionsUpdate(BASE_TOKEN, TABLE_ID, FORM_ID, ELEVEN_PATCHES, false));
  assertNoDryRun([argsFormQuestionsList(BASE_TOKEN, TABLE_ID, FORM_ID, false)]);
  assertNoDryRun([argsFormShareGet(BASE_TOKEN, TABLE_ID, FORM_ID, false)]);
});

test("只读命令 list / share-get：不带写开关，且三处标识都到位", () => {
  const reads: string[][] = [
    argsFormQuestionsList(BASE_TOKEN, TABLE_ID, FORM_ID, false),
    argsFormShareGet(BASE_TOKEN, TABLE_ID, FORM_ID, false),
  ];
  for (const args of reads) {
    strictEqual(args.indexOf("--yes"), -1, "只读命令不该带 --yes");
    strictEqual(args.indexOf("--keep-field"), -1, "只读命令不该带 --keep-field");
    strictEqual(args.indexOf("--enabled"), -1, "只读命令不该带 --enabled");
    strictEqual(valueOf(args, "--base-token"), BASE_TOKEN);
    strictEqual(valueOf(args, "--table-id"), TABLE_ID);
    strictEqual(valueOf(args, "--form-id"), FORM_ID);
  }
  strictEqual(callAt(reads, 0).indexOf("+form-questions-list") >= 0, true);
  strictEqual(callAt(reads, 1).indexOf("+form-share-get") >= 0, true);
});
