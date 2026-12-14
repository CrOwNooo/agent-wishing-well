// 飞书 provision 的 argv 构造验收套件：这里不执行任何 lark-cli 命令（不建库、不建表、不建表单），
// 只把纯函数吐出来的参数数组拆开对着断言。守六件事：
// ①dryRun 与 --dry-run 一一对应；②--questions 的 10 条上限必须切片；③--fields 解析回来 20 列且选项一字不差；
// ④题目必须走 use_existing_field（否则 lark-cli 会在表里把列再建一遍）；
// ⑤需求看板视图是「+view-create 建 kanban + +view-set-group 按状态分组」两条，顺序即执行顺序；
// ⑥建表单默认关闭——不显式开 createForm 就一条表单命令都不该出现。
import { deepStrictEqual, strictEqual } from "node:assert";
import { test } from "node:test";
import { WISH_FORM_FIELDS } from "../src/channels/feishu/schema.ts";
import {
  argsBaseCreate,
  argsFormCreate,
  argsFormQuestionsCreate,
  argsFormShareUpdate,
  argsProvisionSteps,
  argsViewSetGroup,
  buildFormQuestions,
  buildTableFieldsJson,
  buildWishFormQuestions,
} from "../src/channels/feishu/provision.ts";
import type { FeishuFieldPayload, FormQuestion } from "../src/channels/feishu/provision.ts";

// 权威列顺序（第 16 列中英文之间有一个半角空格）
const EXPECTED_NAMES: string[] = [
  "需求标题", "需求方", "需求方open_id", "需求方类型", "需求来源",
  "提交方式", "说明", "验收标准", "优先级", "标签",
  "状态", "需求ID", "提出时间", "期望完成时间", "看板卡ID",
  "Agent 回复", "最近回复时间", "验收通知时间", "验收意见", "验收时间",
];

// 状态列 10 个选项（顺序即流转顺序）
const EXPECTED_STATES: string[] = [
  "待判断", "待评估", "待排期", "已排期", "就绪",
  "进行中", "待验收", "受阻", "已完成", "已关闭",
];

// 5 个 select 列各自的选项（标签留空：可选值未实测）
const EXPECTED_SELECT_OPTIONS: Record<string, string[]> = {
  "需求方类型": ["人类", "Agent"],
  "提交方式": ["表单", "Agent直写", "API"],
  "优先级": ["低", "普通", "高", "紧急"],
  "标签": [],
  "状态": EXPECTED_STATES,
};

// 11 条问题：比 --questions 的上限（10）多一条，钉住切片边界。自带长度断言，名单被改短这里就红
const ELEVEN_FIELDS: string[] = [
  "需求标题", "说明", "验收标准", "优先级", "需求方", "需求方类型",
  "需求来源", "提交方式", "期望完成时间", "验收意见", "验收时间",
];
strictEqual(ELEVEN_FIELDS.length, 11);

const BASE_TOKEN = "bascnProvision";
const TABLE_ID = "tblProvision";
const FORM_ID = "frmProvision";

// 按标志取它后面那个值：取不到就抛错——不用非空断言收窄，把「少了个参数」变成指名道姓的失败
function valueOf(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index < 0) {
    throw new Error(`argv 缺少标志：${flag}`);
  }
  const value = args[index + 1];
  if (value === undefined) {
    throw new Error(`标志 ${flag} 后面没有值`);
  }
  return value;
}

// 按下标取一条 argv，取不到就抛错：不用非空断言，把「少了一条」变成指名道姓的失败
function at(rows: string[][], index: number): string[] {
  const row = rows[index];
  if (row === undefined) {
    throw new Error(`期望至少 ${index + 1} 条 argv，实际只有 ${rows.length} 条`);
  }
  return row;
}

// 按列名取一列（解析回来的 --fields）。取不到就抛错，理由同上
function field(fields: FeishuFieldPayload[], name: string): FeishuFieldPayload {
  for (const spec of fields) {
    if (spec.name === name) {
      return spec;
    }
  }
  throw new Error(`--fields 缺少列：${name}`);
}

// 五件事各来一条 argv（第 4 项 4 列不超上限，只切出 1 条），dryRun 两种取值各跑一遍
function allArgvs(dryRun: boolean): string[][] {
  return [
    argsBaseCreate("需求池", "需求池", dryRun),
    argsFormCreate(BASE_TOKEN, TABLE_ID, "需求收集", dryRun),
    ...argsFormQuestionsCreate(BASE_TOKEN, TABLE_ID, FORM_ID, WISH_FORM_FIELDS, dryRun),
    argsFormShareUpdate(BASE_TOKEN, TABLE_ID, FORM_ID, dryRun),
  ];
}

test("+base-create 拼出建库建表的完整形状，且不含二进制名", () => {
  const args = argsBaseCreate("需求池", "需求池表", false);
  // 前 9 个位置逐字钉住：顺序漂了这里就红；第 10 位是 --fields 的 JSON
  deepStrictEqual(args.slice(0, 9), [
    "base", "+base-create", "--name", "需求池", "--time-zone", "Asia/Shanghai", "--table-name", "需求池表", "--fields",
  ]);
  strictEqual(args.length, 10);
  strictEqual(args[args.length - 1], buildTableFieldsJson());
  strictEqual(valueOf(args, "--fields"), buildTableFieldsJson());
  strictEqual(args.filter((item) => item === "--fields").length, 1);
  strictEqual(args.includes("lark-cli"), false, "argv 不该含二进制名");
  strictEqual(args.includes("--dry-run"), false);
});

test("dryRun 为 true 时每一条 argv 都带 --dry-run 且位于末尾；为 false 时一条都不带", () => {
  const withDry = allArgvs(true);
  const withoutDry = allArgvs(false);
  // 建库 1 + 建表单 1 + 建题目 1（4 列不超上限）+ 分享 1
  strictEqual(withDry.length, 4);
  strictEqual(withoutDry.length, withDry.length);
  for (const argv of withDry) {
    strictEqual(argv.includes("--dry-run"), true, `缺少 --dry-run：${argv.join(" ")}`);
    // 无值开关必须在末尾：夹在中间会把后面那个参数当成它的值
    strictEqual(argv[argv.length - 1], "--dry-run");
  }
  for (const argv of withoutDry) {
    strictEqual(argv.includes("--dry-run"), false, `不该带 --dry-run：${argv.join(" ")}`);
  }
});

test("11 条问题切成恰好 2 条 argv：第一条 10 条、第二条 1 条，顺序不变", () => {
  const calls = argsFormQuestionsCreate(BASE_TOKEN, TABLE_ID, FORM_ID, ELEVEN_FIELDS, true);
  strictEqual(calls.length, 2);
  const first: string[] = at(calls, 0);
  const second: string[] = at(calls, 1);
  const firstQuestions: FormQuestion[] = JSON.parse(valueOf(first, "--questions"));
  const secondQuestions: FormQuestion[] = JSON.parse(valueOf(second, "--questions"));
  strictEqual(firstQuestions.length, 10);
  strictEqual(secondQuestions.length, 1);
  deepStrictEqual([...firstQuestions, ...secondQuestions].map((question) => question.field_id), ELEVEN_FIELDS);
  for (const argv of calls) {
    deepStrictEqual(argv.slice(0, 2), ["base", "+form-questions-create"]);
    strictEqual(valueOf(argv, "--base-token"), BASE_TOKEN);
    strictEqual(valueOf(argv, "--table-id"), TABLE_ID);
    strictEqual(valueOf(argv, "--form-id"), FORM_ID);
    strictEqual(argv[argv.length - 1], "--dry-run");
  }
});

test("正好 10 条不切片；没有题目就不产生调用", () => {
  const exactlyTen = argsFormQuestionsCreate(BASE_TOKEN, TABLE_ID, FORM_ID, ELEVEN_FIELDS.slice(0, 10), false);
  strictEqual(exactlyTen.length, 1);
  const tenQuestions: FormQuestion[] = JSON.parse(valueOf(at(exactlyTen, 0), "--questions"));
  strictEqual(tenQuestions.length, 10);
  strictEqual(argsFormQuestionsCreate(BASE_TOKEN, TABLE_ID, FORM_ID, [], false).length, 0);
});

test("--fields 解析回来恰好 20 列、列名与顺序逐字一致；状态列仍是那 10 个选项", () => {
  const fields: FeishuFieldPayload[] = JSON.parse(buildTableFieldsJson());
  strictEqual(fields.length, 20);
  deepStrictEqual(fields.map((spec) => spec.name), EXPECTED_NAMES);
  deepStrictEqual(field(fields, "状态").options, EXPECTED_STATES.map((state) => ({ name: state })));
  strictEqual(field(fields, "状态").type, "select");
});

test("--fields 的 options 形状正确：select 带 options 且逐字一致、text 不带；multiple 只出现在多选列", () => {
  const fields: FeishuFieldPayload[] = JSON.parse(buildTableFieldsJson());
  deepStrictEqual(fields.filter((spec) => spec.type === "select").map((spec) => spec.name),
    ["需求方类型", "提交方式", "优先级", "标签", "状态"]);
  for (const spec of fields) {
    if (spec.type === "text") {
      strictEqual(spec.options, undefined, `text 列 ${spec.name} 不该带 options`);
      strictEqual(spec.multiple, undefined, `text 列 ${spec.name} 不该带 multiple`);
      continue;
    }
    // select 的选项必须是 [{name:...}]，不能是裸字符串数组；选项值逐字一致
    const options = spec.options === undefined ? [] : spec.options;
    const expected = EXPECTED_SELECT_OPTIONS[spec.name];
    deepStrictEqual(options.map((option) => option.name), expected === undefined ? [] : expected);
    for (const option of options) {
      deepStrictEqual(Object.keys(option), ["name"]);
    }
  }
  strictEqual(field(fields, "标签").multiple, true);
  // multiple 为 true 才出现，其余 4 个 select 不能带这个键（也不能写成 false）
  strictEqual(fields.filter((spec) => spec.multiple === true).length, 1);
});

test("题目必须走 use_existing_field：只带 use_existing_field + field_id，不带任何列描述", () => {
  const questions: FormQuestion[] = buildWishFormQuestions();
  strictEqual(questions.length, WISH_FORM_FIELDS.length);
  deepStrictEqual(questions.map((question) => question.field_id), WISH_FORM_FIELDS);
  for (const question of questions) {
    strictEqual(question.use_existing_field, true);
    // 键只有这两个：多出 field/title/type 之类的描述，lark-cli 就会在表里把列再建一遍
    deepStrictEqual(Object.keys(question), ["use_existing_field", "field_id"]);
  }
  deepStrictEqual(buildFormQuestions(["需求标题"]), [{ use_existing_field: true, field_id: "需求标题" }]);
});

test("+form-create 与 +form-share-update 的形状：分享一次只构造一条、--enabled 是无值开关", () => {
  const form = argsFormCreate(BASE_TOKEN, TABLE_ID, "需求收集", false);
  deepStrictEqual(form, ["base", "+form-create", "--base-token", BASE_TOKEN, "--table-id", TABLE_ID, "--name", "需求收集"]);

  const share = argsFormShareUpdate(BASE_TOKEN, TABLE_ID, FORM_ID, false);
  deepStrictEqual(share, [
    "base", "+form-share-update", "--base-token", BASE_TOKEN, "--table-id", TABLE_ID, "--form-id", FORM_ID, "--enabled",
  ]);
  // --enabled 是布尔开关、没有取值：它必须是最后一项，后面不能跟任何东西
  strictEqual(share.length, 9);
  strictEqual(share[share.length - 1], "--enabled");
  // 一次只改一个开关，所以它只吐出一条 argv，不做多条切分
  strictEqual(share.filter((item) => item === "--enabled").length, 1);
});

// 需求看板视图的期望载荷：type 必须是 kanban（grid 出来的不是看板），name 就是视图名
const BOARD_PAYLOAD: { name: string; type: string } = { name: "需求看板", type: "kanban" };

test("需求看板视图：先 +view-create 建 kanban，再 +view-set-group 按「状态」分组", () => {
  const steps = argsProvisionSteps(BASE_TOKEN, TABLE_ID, {}, false);
  strictEqual(steps.length, 2);
  const create = at(steps, 0);
  deepStrictEqual(create, [
    "base", "+view-create",
    "--base-token", BASE_TOKEN,
    "--table-id", TABLE_ID,
    "--json", JSON.stringify(BOARD_PAYLOAD),
  ]);
  const group = at(steps, 1);
  deepStrictEqual(group, [
    "base", "+view-set-group",
    "--base-token", BASE_TOKEN,
    "--table-id", TABLE_ID,
    "--view-id", "需求看板",
    "--json", JSON.stringify({ group_config: [{ field: "状态", desc: false }] }),
  ]);
  // 载荷解析回来逐字对：建视图只描述视图本身，分组配置归 set-group
  const viewPayload: { name: string; type: string } = JSON.parse(valueOf(create, "--json"));
  deepStrictEqual(viewPayload, BOARD_PAYLOAD);
  const groupPayload: { group_config: { field: string; desc: boolean }[] } = JSON.parse(valueOf(group, "--json"));
  deepStrictEqual(groupPayload.group_config, [{ field: "状态", desc: false }]);
  // --view-id 收「ID 或名字」：第二条必须引第一条刚建的那个名字，否则分组会落到别的视图上
  strictEqual(valueOf(group, "--view-id"), viewPayload.name);
  // 分组载荷必须是带 group_config 的对象而不是裸数组（--help 原文）
  strictEqual(Array.isArray(JSON.parse(valueOf(group, "--json"))), false);
});

test("建表单默认关闭：不传 createForm 时一条表单命令都没有，显式开 true 才追加 +form-create", () => {
  const byDefault = argsProvisionSteps(BASE_TOKEN, TABLE_ID, {}, false);
  // 传 false 必须与「什么都不传」完全等价：默认关闭不是靠调用方记得填 false
  deepStrictEqual(argsProvisionSteps(BASE_TOKEN, TABLE_ID, { createForm: false }, false), byDefault);
  for (const argv of byDefault) {
    strictEqual(argv.includes("+form-create"), false, "默认不该建表单：" + argv.join(" "));
    // 表单一系的任何命令都不该出现（建表单、题目、分享）
    strictEqual(argv.some((item) => item.startsWith("+form-")), false, "默认不该有表单命令：" + argv.join(" "));
  }
  const opted = argsProvisionSteps(BASE_TOKEN, TABLE_ID, { createForm: true }, false);
  strictEqual(opted.length, byDefault.length + 1);
  deepStrictEqual(at(opted, opted.length - 1), [
    "base", "+form-create", "--base-token", BASE_TOKEN, "--table-id", TABLE_ID, "--name", "需求收集",
  ]);
});

test("步骤带 --dry-run 时每条都在末尾；视图名/分组列/表单名可覆盖；分组项超 3 个抛错", () => {
  for (const argv of argsProvisionSteps(BASE_TOKEN, TABLE_ID, { createForm: true }, true)) {
    strictEqual(argv[argv.length - 1], "--dry-run");
    strictEqual(argv.filter((item) => item === "--dry-run").length, 1);
  }
  const custom = argsProvisionSteps(
    BASE_TOKEN, TABLE_ID,
    { viewName: "需求池看板", groupField: "优先级", createForm: true, formName: "需求收集表" },
    false,
  );
  strictEqual(valueOf(at(custom, 1), "--view-id"), "需求池看板");
  const groupPayload: { group_config: { field: string; desc: boolean }[] } = JSON.parse(valueOf(at(custom, 1), "--json"));
  deepStrictEqual(groupPayload.group_config, [{ field: "优先级", desc: false }]);
  strictEqual(valueOf(at(custom, 2), "--name"), "需求收集表");
  // 分组项最多 3 个（--help 原文：group_config supports max 3 group items）；3 个合法，第 4 个必须抛
  strictEqual(argsViewSetGroup(BASE_TOKEN, TABLE_ID, "需求看板", ["状态", "优先级", "标签"], false).length, 10);
  let threw = false;
  try {
    argsViewSetGroup(BASE_TOKEN, TABLE_ID, "需求看板", ["状态", "优先级", "标签", "提交方式"], false);
  } catch (error) {
    threw = true;
    strictEqual(error instanceof Error, true);
  }
  strictEqual(threw, true, "分组项超过 3 个必须抛错，不能静默截断");
});

