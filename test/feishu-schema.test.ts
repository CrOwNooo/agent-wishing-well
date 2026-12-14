// 飞书 schema 验收套件：20 列的权威定义必须与 field-map.ts 的 FEISHU_FIELDS 逐字对齐。
// 这里守两件事：①schema 自身的形状（20 条 / 5 个 select / 选项逐字 / 标签多选）；
// ②schema 与 field-map.ts 是同一个集合（无多无少）——两份列定义各自漂移，这里就会红。
import { deepStrictEqual, strictEqual } from "node:assert";
import { test } from "node:test";
import { FEISHU_FIELDS, feishuToWish } from "../src/channels/feishu/field-map.ts";
import { FEISHU_TABLE_SCHEMA, WISH_FORM_FIELDS } from "../src/channels/feishu/schema.ts";
import type { FeishuFieldSpec } from "../src/channels/feishu/schema.ts";
import type { Wish } from "../src/types.ts";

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

// 按列名取字段。取不到就抛错：不用非空断言收窄，把「缺列」变成一条指名道姓的失败
function field(name: string): FeishuFieldSpec {
  for (const spec of FEISHU_TABLE_SCHEMA) {
    if (spec.name === name) {
      return spec;
    }
  }
  throw new Error(`FEISHU_TABLE_SCHEMA 缺少列：${name}`);
}

test("恰好 20 列，列名与顺序逐字一致", () => {
  strictEqual(FEISHU_TABLE_SCHEMA.length, 20);
  deepStrictEqual(FEISHU_TABLE_SCHEMA.map((spec) => spec.name), EXPECTED_NAMES);
});

test("20 个列名与 field-map.ts 的 FEISHU_FIELDS 完全一致（同一个集合，无多无少）", () => {
  const mapped: string[] = Object.values(FEISHU_FIELDS);
  strictEqual(mapped.length, 20);
  strictEqual(FEISHU_TABLE_SCHEMA.length, 20);
  // 排序后比对：与位置无关，多一个、少一个、重一个都会红
  deepStrictEqual([...FEISHU_TABLE_SCHEMA.map((spec) => spec.name)].sort(), [...mapped].sort());
});

test("恰好 5 列为 select，其余 15 列为 text", () => {
  const selects = FEISHU_TABLE_SCHEMA.filter((spec) => spec.type === "select");
  strictEqual(selects.length, 5);
  deepStrictEqual(selects.map((spec) => spec.name), ["需求方类型", "提交方式", "优先级", "标签", "状态"]);
  strictEqual(FEISHU_TABLE_SCHEMA.filter((spec) => spec.type === "text").length, 15);
});

test("4 个有选项的 select 选项逐字一致；标签为多选且选项留空（未实测）", () => {
  deepStrictEqual(field("需求方类型").options, ["人类", "Agent"]);
  deepStrictEqual(field("提交方式").options, ["表单", "Agent直写", "API"]);
  deepStrictEqual(field("优先级").options, ["低", "普通", "高", "紧急"]);
  deepStrictEqual(field("状态").options, EXPECTED_STATES);
  deepStrictEqual(field("标签").options, []);
  strictEqual(field("标签").multiple, true);
});

test("text 列不带 options / multiple", () => {
  for (const spec of FEISHU_TABLE_SCHEMA) {
    if (spec.type === "text") {
      strictEqual(spec.options, undefined, `text 列 ${spec.name} 不该带 options`);
      strictEqual(spec.multiple, undefined, `text 列 ${spec.name} 不该带 multiple`);
    }
  }
});

test("schema 的每个 select 选项都被 field-map.ts 的 feishuToWish 原样认下（防手写拼错）", () => {
  const readers: { column: string; read: (wish: Wish) => string }[] = [
    { column: FEISHU_FIELDS.requesterKind, read: (wish) => wish.requesterKind },
    { column: FEISHU_FIELDS.submitVia, read: (wish) => wish.submitVia },
    { column: FEISHU_FIELDS.priority, read: (wish) => wish.priority },
    { column: FEISHU_FIELDS.state, read: (wish) => wish.state },
  ];
  let probed = 0;
  for (const reader of readers) {
    const spec = field(reader.column);
    const options: string[] = spec.options === undefined ? [] : spec.options;
    for (const option of options) {
      const parsed = reader.read(feishuToWish({ [reader.column]: option }, "rec-schema-probe"));
      strictEqual(parsed, option, `${reader.column} 的选项「${option}」未被 field-map.ts 接受`);
      probed = probed + 1;
    }
  }
  // 2 + 3 + 4 + 10：标签选项留空（未实测）不参与探测；数量对不上说明上面的循环空转了
  strictEqual(probed, 19);
});

test("WISH_FORM_FIELDS 恰好四列、顺序逐字，且都是 schema 里已有的列", () => {
  deepStrictEqual(WISH_FORM_FIELDS, ["需求标题", "说明", "验收标准", "优先级"]);
  for (const name of WISH_FORM_FIELDS) {
    field(name);
  }
});
