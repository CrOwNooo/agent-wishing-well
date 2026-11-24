// 飞书「需求池」建库阶段的 argv 构造：只把 lark-cli 的命令形状拼成参数数组，不执行、不解析、不做任何 I/O。
// 约定：①返回值不含二进制名（lark-cli 由调用方给），可直接喂给 client.ts 的 runLark；
// ②全部是同步纯函数——本文件不 execFileSync、不读写文件、不发网络；
// ③dryRun 为 true 时在末尾追加 --dry-run，为 false 时一个都不带；
// ④硬约束（来自 lark-cli --help 原文）：+form-questions-create 的 --questions 最多 10 条，问题数超限
//   必须切成多条 argv（返回顺序即执行顺序）；+form-share-update 一次只改一个开关，故它不做切分。
// 另注：+form-create 会把表里所有字段自动变成题目，此时再 +form-questions-create 会报
// 「This field is already a question in the form.」——何时调用由调用方决定，本文件只负责拼参数。
// ⑤视图硬约束（来自 lark-cli --help 原文）：+view-create 的 --json 只描述视图本身（name + type，
//   type 默认 grid，范围 grid/kanban/gallery/calendar/gantt，且明确「不要把 form 当视图类型传」）；
//   +view-set-group 的 --json 必须是带 group_config 的对象（不是裸数组）、最多 3 个分组项，
//   支持的视图类型是 grid/kanban/gantt，--view-id 收「ID 或名字」，所以建完视图可以直接用视图名设分组。
// ⑥建表单默认关闭：argsProvisionSteps 只在 options.createForm 为 true 时才吐出 +form-create，
//   默认（不传/传 false）一条表单命令都不出现。
import { FEISHU_TABLE_SCHEMA, WISH_FORM_FIELDS } from "./schema.ts";
import type { FeishuFieldSpec } from "./schema.ts";

// +form-questions-create 的 --questions 上限（lark-cli --help 原文：最多 10 条）
const MAX_QUESTIONS_PER_CALL = 10;

// --fields / --json 的单列形状：与 +field-create 的 --json 同形
export interface FeishuFieldPayload {
  name: string;
  type: string;
  options?: { name: string }[];
  multiple?: boolean;
}

// 表单题目的形状：只引用表上已有的列，不重新描述一遍列。
// 必须走 use_existing_field——换成 field 描述会让 lark-cli 在表里把这一列再建一遍，表上就多出重复列。
export interface FormQuestion {
  use_existing_field: true;
  field_id: string;
}

// 单列 → --fields 元素：name/type 直传；select 带 options:[{name:...}]；multiple 只在为 true 时出现（省略而非写 false）
function toFieldPayload(spec: FeishuFieldSpec): FeishuFieldPayload {
  if (spec.type === "text") {
    return { name: spec.name, type: "text" };
  }
  const payload: FeishuFieldPayload = { name: spec.name, type: "select" };
  const options = spec.options === undefined ? [] : spec.options;
  payload.options = options.map((option) => ({ name: option }));
  if (spec.multiple === true) {
    payload.multiple = true;
  }
  return payload;
}

// FEISHU_TABLE_SCHEMA（20 列，顺序即表上列顺序）→ +base-create 的 --fields JSON
export function buildTableFieldsJson(): string {
  const payloads: FeishuFieldPayload[] = FEISHU_TABLE_SCHEMA.map((spec) => toFieldPayload(spec));
  return JSON.stringify(payloads);
}

// 列名 → 表单题目数组：一条列名一条题目，全部走 use_existing_field
export function buildFormQuestions(fieldNames: string[]): FormQuestion[] {
  return fieldNames.map((name) => ({ use_existing_field: true, field_id: name }));
}

// 表单要收集的列（WISH_FORM_FIELDS）→ 题目数组
export function buildWishFormQuestions(): FormQuestion[] {
  return buildFormQuestions(WISH_FORM_FIELDS);
}

// 建 Base + 首表：一次 +base-create 就把 20 列建齐（--fields 即 buildTableFieldsJson 的结果）
export function argsBaseCreate(baseName: string, tableName: string, dryRun: boolean): string[] {
  const args = [
    "base", "+base-create",
    "--name", baseName,
    "--time-zone", "Asia/Shanghai",
    "--table-name", tableName,
    "--fields", buildTableFieldsJson(),
  ];
  if (dryRun) args.push("--dry-run");
  return args;
}

// +view-set-group 的 group_config 上限（lark-cli --help 原文：group_config supports max 3 group items）
const MAX_GROUP_ITEMS = 3;

// 需求看板视图的默认形状：kanban 类型 + 按「状态」列分组（状态列就是 schema.ts 里那 10 个选项的流转列）
const BOARD_VIEW_NAME = "需求看板";
const BOARD_VIEW_TYPE = "kanban";
const BOARD_GROUP_FIELD = "状态";
const DEFAULT_FORM_NAME = "需求收集";

// 视图分组项：field 是表上的列名或列 ID，desc 为 true 表示降序（默认升序按选项/时间排）
export interface ViewGroupItem {
  field: string;
  desc: boolean;
}

// 建视图：--json 只有 name + type（--help 原文示例：
// +view-create --base-token <base_token> --table-id <table_id> --json '{"name":"Main","type":"grid"}'）。
// 看板视图走 type=kanban——表单不在这里建（--help 原文：不要传 form 当视图类型，表单走 +form-* 系列）。
export function argsViewCreate(
  baseToken: string,
  tableId: string,
  viewName: string,
  viewType: string,
  dryRun: boolean,
): string[] {
  const args = [
    "base", "+view-create",
    "--base-token", baseToken,
    "--table-id", tableId,
    "--json", JSON.stringify({ name: viewName, type: viewType }),
  ];
  if (dryRun) args.push("--dry-run");
  return args;
}

// 设视图分组：载荷必须是「带 group_config 数组的对象」（--help 原文示例：
// --json '{"group_config":[{"field":"Status","desc":false}]}'；清空分组传 {"group_config":[]}）。
// 分组项超过 3 个服务端会拒，这里提前抛错而不是静默截断——截断等于悄悄改了调用方要的分组。
export function argsViewSetGroup(
  baseToken: string,
  tableId: string,
  viewId: string,
  groupFields: string[],
  dryRun: boolean,
): string[] {
  if (groupFields.length > MAX_GROUP_ITEMS) {
    throw new Error("+view-set-group 最多 " + MAX_GROUP_ITEMS + " 个分组项，收到 " + groupFields.length + " 个");
  }
  const groupConfig: ViewGroupItem[] = groupFields.map((field) => ({ field, desc: false }));
  const args = [
    "base", "+view-set-group",
    "--base-token", baseToken,
    "--table-id", tableId,
    "--view-id", viewId,
    "--json", JSON.stringify({ group_config: groupConfig }),
  ];
  if (dryRun) args.push("--dry-run");
  return args;
}

// 建表单：表单挂在某个 Base 的某张表上，名字由调用方给
export function argsFormCreate(baseToken: string, tableId: string, formName: string, dryRun: boolean): string[] {
  const args = [
    "base", "+form-create",
    "--base-token", baseToken,
    "--table-id", tableId,
    "--name", formName,
  ];
  if (dryRun) args.push("--dry-run");
  return args;
}

// 建表单单问题：--questions 一次最多 10 条，超了必须分多次调用，所以这里返回多条 argv（顺序即执行顺序）。
// 传空列表返回空数组：没有题目就不该产生任何调用。
export function argsFormQuestionsCreate(
  baseToken: string,
  tableId: string,
  formId: string,
  fieldNames: string[],
  dryRun: boolean,
): string[][] {
  const calls: string[][] = [];
  for (let start = 0; start < fieldNames.length; start = start + MAX_QUESTIONS_PER_CALL) {
    const chunk = fieldNames.slice(start, start + MAX_QUESTIONS_PER_CALL);
    const args = [
      "base", "+form-questions-create",
      "--base-token", baseToken,
      "--table-id", tableId,
      "--form-id", formId,
      "--questions", JSON.stringify(buildFormQuestions(chunk)),
    ];
    if (dryRun) args.push("--dry-run");
    calls.push(args);
  }
  return calls;
}

// 表单分享：一次 +form-share-update 只改一个开关，所以这里故意不做多条切分，只构造「打开分享」这一条。
// --enabled 是无值布尔开关（文档原样：先 +form-share-update --enabled，再 --access-scope tenant）；
// 要改第二个开关（如 --access-scope tenant），由调用方再跑一次、自己拼那一条，不要塞进这里。
export function argsFormShareUpdate(baseToken: string, tableId: string, formId: string, dryRun: boolean): string[] {
  const args = [
    "base", "+form-share-update",
    "--base-token", baseToken,
    "--table-id", tableId,
    "--form-id", formId,
    "--enabled",
  ];
  if (dryRun) args.push("--dry-run");
  return args;
}

// +form-questions-update 的载荷项：更新是「全量覆盖」而不是打补丁（--help 原文：full question overwrite semantics），
// 所以每项必须带 id；省略的字段会被写成空/默认值——想保留的字段必须自己带上。
export interface FormQuestionPatch {
  id: string;
  title?: string;
  required?: boolean;
}

// 读表单题目（只读）：返回的 id 就是 update / delete 要用的 id（--help 原文：question IDs are field IDs）。
// 只读命令不受 10 条上限约束，不做切分。
export function argsFormQuestionsList(baseToken: string, tableId: string, formId: string, dryRun: boolean): string[] {
  const args = [
    "base", "+form-questions-list",
    "--base-token", baseToken,
    "--table-id", tableId,
    "--form-id", formId,
  ];
  if (dryRun) args.push("--dry-run");
  return args;
}

// 改题目：全量覆盖语义，每项必须带 id。--questions 与 create 同一个上限（最多 10 条）→ 按 10 切片。
// 传空数组返回空数组：没有题目就不该产生任何调用。
export function argsFormQuestionsUpdate(
  baseToken: string,
  tableId: string,
  formId: string,
  patches: FormQuestionPatch[],
  dryRun: boolean,
): string[][] {
  const calls: string[][] = [];
  for (let start = 0; start < patches.length; start = start + MAX_QUESTIONS_PER_CALL) {
    const chunk = patches.slice(start, start + MAX_QUESTIONS_PER_CALL);
    const args = [
      "base", "+form-questions-update",
      "--base-token", baseToken,
      "--table-id", tableId,
      "--form-id", formId,
      "--questions", JSON.stringify(chunk),
    ];
    if (dryRun) args.push("--dry-run");
    calls.push(args);
  }
  return calls;
}

// 把题目从表单里摘掉：--question-ids 同样最多 10 条 → 按 10 切片。
// 两个开关都必须带，缺一个就出事：
// ① --keep-field 必须带——--help 原文「Default behavior is destructive: it deletes the underlying fields and
//    all record data in those fields」，不带就是把列和列里的数据一起删掉；
// ② --yes 必须带——这条命令是 high-risk-write，没有它会被拒。
export function argsFormQuestionsDelete(
  baseToken: string,
  tableId: string,
  formId: string,
  questionIds: string[],
  dryRun: boolean,
): string[][] {
  const calls: string[][] = [];
  for (let start = 0; start < questionIds.length; start = start + MAX_QUESTIONS_PER_CALL) {
    const chunk = questionIds.slice(start, start + MAX_QUESTIONS_PER_CALL);
    const args = [
      "base", "+form-questions-delete",
      "--base-token", baseToken,
      "--table-id", tableId,
      "--form-id", formId,
      "--question-ids", JSON.stringify(chunk),
      "--keep-field",
      "--yes",
    ];
    if (dryRun) args.push("--dry-run");
    calls.push(args);
  }
  return calls;
}

// 读表单分享状态（只读）：返回里的 data.share_url 就是发给填表人的那条链接。
// 只读命令不做切分。要打开分享得用 argsFormShareUpdate。
export function argsFormShareGet(baseToken: string, tableId: string, formId: string, dryRun: boolean): string[] {
  const args = [
    "base", "+form-share-get",
    "--base-token", baseToken,
    "--table-id", tableId,
    "--form-id", formId,
  ];
  if (dryRun) args.push("--dry-run");
  return args;
}

// 建库建表之后要跑的步骤（返回顺序即执行顺序）：先建「需求看板」视图，再给这个视图按状态分组。
// 建视图与设分组必须拆成两条——+view-create 的 --json 只描述视图本身，分组配置归 +view-set-group。
// 建表单默认关闭：options.createForm 不是 true 时，这里一条 +form-* 命令都不吐。
export interface ProvisionStepOptions {
  // 看板视图名，缺省「需求看板」
  viewName?: string;
  // 看板分组列名，缺省「状态」
  groupField?: string;
  // 是否建表单，缺省 false（默认关闭）
  createForm?: boolean;
  // 建表单时的表单名，缺省「需求收集」
  formName?: string;
}

// 步骤编排：视图 2 条必出；建表单只有显式 createForm === true 才有，且只到 +form-create 为止——
// 后面的题目与分享步骤要 --form-id，只有拿到 +form-create 的输出才拼得出来（调用方接 argsFormQuestions* /
// argsFormShareUpdate，本文件不猜 ID）。
export function argsProvisionSteps(
  baseToken: string,
  tableId: string,
  options: ProvisionStepOptions,
  dryRun: boolean,
): string[][] {
  const viewName = options.viewName === undefined ? BOARD_VIEW_NAME : options.viewName;
  const groupField = options.groupField === undefined ? BOARD_GROUP_FIELD : options.groupField;
  const steps: string[][] = [
    argsViewCreate(baseToken, tableId, viewName, BOARD_VIEW_TYPE, dryRun),
    argsViewSetGroup(baseToken, tableId, viewName, [groupField], dryRun),
  ];
  if (options.createForm === true) {
    const formName = options.formName === undefined ? DEFAULT_FORM_NAME : options.formName;
    steps.push(argsFormCreate(baseToken, tableId, formName, dryRun));
  }
  return steps;
}
