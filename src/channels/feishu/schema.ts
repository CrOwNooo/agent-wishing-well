// 飞书「需求池」表的权威 schema：20 列的列名、控件类型与选项值。
// 列名与选项必须与 field-map.ts 的 FEISHU_FIELDS 及其允许值逐字一致；两份定义由 test/feishu-schema.test.ts 钉住，改漂一处就红。
// 本文件只描述表结构，不发任何网络请求：建表与补列由 provision 侧按此逐列对齐。
import type { Priority, RequesterKind, SubmitVia, WishState } from "../../types.ts";

export interface FeishuFieldSpec {
  name: string;
  type: "text" | "select";
  multiple?: boolean;
  options?: string[];
}

// 选项值直接取自领域类型：手写错一个字编译期即报错（与 field-map.ts 的 KINDS/VIAS/PRIORITIES/STATES 同源）
const KIND_OPTIONS: RequesterKind[] = ["人类", "Agent"];
const VIA_OPTIONS: SubmitVia[] = ["表单", "Agent直写", "API"];
const PRIORITY_OPTIONS: Priority[] = ["低", "普通", "高", "紧急"];
const STATE_OPTIONS: WishState[] = [
  "待判断", "待评估", "待排期", "已排期", "就绪",
  "进行中", "待验收", "受阻", "已完成", "已关闭",
];

// 20 列，数组顺序即表上的列顺序
export const FEISHU_TABLE_SCHEMA: FeishuFieldSpec[] = [
  { name: "需求标题", type: "text" },
  { name: "需求方", type: "text" },
  { name: "需求方open_id", type: "text" },
  { name: "需求方类型", type: "select", options: KIND_OPTIONS },
  { name: "需求来源", type: "text" },
  { name: "提交方式", type: "select", options: VIA_OPTIONS },
  { name: "说明", type: "text" },
  { name: "验收标准", type: "text" },
  { name: "优先级", type: "select", options: PRIORITY_OPTIONS },
  // 未实测：多选「标签」的可选值没从线上表实测过，故留空数组，建表时不预设任何选项
  { name: "标签", type: "select", multiple: true, options: [] },
  { name: "状态", type: "select", options: STATE_OPTIONS },
  { name: "需求ID", type: "text" },
  { name: "提出时间", type: "text" },
  { name: "期望完成时间", type: "text" },
  { name: "看板卡ID", type: "text" },
  // 第 16 列的列名是「Agent 回复」，中英文之间是一个半角空格，不可省
  { name: "Agent 回复", type: "text" },
  { name: "最近回复时间", type: "text" },
  { name: "验收通知时间", type: "text" },
  { name: "验收意见", type: "text" },
  { name: "验收时间", type: "text" },
];

// 飞书表单要收集的列：只收人类能当场填的四列，其余列由系统（Agent / API）回写
export const WISH_FORM_FIELDS: string[] = ["需求标题", "说明", "验收标准", "优先级"];
