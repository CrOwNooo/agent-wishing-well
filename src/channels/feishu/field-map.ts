// 飞书渠道字段映射：以线上「需求池」表的 20 个真实列为准（字段 id 为实测留档）
import type { Priority, RequesterKind, SubmitVia, Wish, WishState } from "../../types.ts";

export interface FeishuFieldNames {
  title: string; requester: string; requesterOpenId: string; requesterKind: string;
  source: string; submitVia: string; detail: string; acceptanceCriteria: string;
  priority: string; tags: string; state: string; demandId: string;
  createdAt: string; expectedAt: string; boardCardId: string; agentReply: string;
  lastReplyAt: string; acceptanceNotifiedAt: string; acceptanceNote: string; acceptanceAt: string;
}

export const FEISHU_FIELDS: FeishuFieldNames = {
  title: "需求标题",
  requester: "需求方",
  requesterOpenId: "需求方open_id",
  requesterKind: "需求方类型",
  source: "需求来源",
  submitVia: "提交方式",
  detail: "说明",
  acceptanceCriteria: "验收标准",
  priority: "优先级",
  tags: "标签",
  state: "状态",
  demandId: "需求ID",
  createdAt: "提出时间",
  expectedAt: "期望完成时间",
  boardCardId: "看板卡ID",
  agentReply: "Agent 回复",
  lastReplyAt: "最近回复时间",
  acceptanceNotifiedAt: "验收通知时间",
  acceptanceNote: "验收意见",
  acceptanceAt: "验收时间",
};

export const FEISHU_FIELD_IDS: Record<string, string> = {
  "需求标题": "fldiy0hrtX",
  "需求方": "fldemsHsxE",
  "需求方open_id": "fldOcfPUX5",
  "需求方类型": "fldMb9XRBc",
  "需求来源": "fldRSuNutJ",
  "提交方式": "fldwVMGwQJ",
  "说明": "fldSRHKvdV",
  "验收标准": "fldweiJkDv",
  "优先级": "flddiWHp24",
  "标签": "fldeP9hRzo",
  "状态": "fldOKBXk8D",
  "需求ID": "flduRf9mb6",
  "提出时间": "fldRZ918rJ",
  "期望完成时间": "fldtom7SKY",
  "看板卡ID": "fld8RU9B4e",
  "Agent 回复": "fld83sql3N",
  "最近回复时间": "fldX3C1DxY",
  "验收通知时间": "fldmgjFLtC",
  "验收意见": "fldhI8oTEu",
  "验收时间": "fld8jA4LPe",
};

// 本地 Wish 里没有归宿的飞书列：往返一次即丢值。显式登记，避免静默丢数据
export const LOSSY_FIELDS: string[] = [
  "需求来源",
  "验收标准",
  "期望完成时间",
  "看板卡ID",
];

const STATES: WishState[] = [
  "待判断", "待评估", "待排期", "已排期", "就绪",
  "进行中", "待验收", "受阻", "已完成", "已关闭",
];
const KINDS: RequesterKind[] = ["人类", "Agent"];
const PRIORITIES: Priority[] = ["低", "普通", "高", "紧急"];
const VIAS: SubmitVia[] = ["表单", "Agent直写", "API"];

function pick<T>(allowed: T[], raw: string, fallback: T): T {
  for (const a of allowed) {
    if (a === raw) return a;
  }
  return fallback;
}

function str(fields: Record<string, string>, name: string): string {
  const v = fields[name];
  return v === undefined ? "" : v;
}

function opt(fields: Record<string, string>, name: string): string | undefined {
  const v = str(fields, name);
  return v === "" ? undefined : v;
}

// 注意：多选「标签」在 record-list 的二维行里如何编码尚未实测，此处按逗号分隔解析
//
// id 取「需求ID」列（WW-…），不是 recordId：观察账（rsi/observations.jsonl）与 report
// 都按 WW-… 记，id 一旦是 rec…，metrics 里 firstInProgress.get(wish.id) 永远 miss，
// queue/accept 延迟就恒为 0（2026-12-24 RSI 提案）。「需求ID」为空的表单老行才退回 recordId，
// 否则那类行会变成空 id、连按 id 索引都做不到。recordId 仍留在 externalId 里，需要它的地方
// （写回时定位行）照旧拿得到。
export function feishuToWish(fields: Record<string, string>, recordId: string): Wish {
  const rawTags = str(fields, FEISHU_FIELDS.tags);
  const tags = rawTags === "" ? [] : rawTags.split(",").map((s) => s.trim()).filter((s) => s !== "");
  const demandId = str(fields, FEISHU_FIELDS.demandId).trim();
  return {
    id: demandId === "" ? recordId : demandId,
    externalId: recordId,
    title: str(fields, FEISHU_FIELDS.title),
    detail: opt(fields, FEISHU_FIELDS.detail),
    state: pick<WishState>(STATES, str(fields, FEISHU_FIELDS.state), "待判断"),
    requester: opt(fields, FEISHU_FIELDS.requesterOpenId),
    requesterName: opt(fields, FEISHU_FIELDS.requester),
    requesterKind: pick<RequesterKind>(KINDS, str(fields, FEISHU_FIELDS.requesterKind), "人类"),
    priority: pick<Priority>(PRIORITIES, str(fields, FEISHU_FIELDS.priority), "普通"),
    tags: tags,
    submitVia: pick<SubmitVia>(VIAS, str(fields, FEISHU_FIELDS.submitVia), "API"),
    agentReply: opt(fields, FEISHU_FIELDS.agentReply),
    acceptanceNote: opt(fields, FEISHU_FIELDS.acceptanceNote),
    acceptanceNotifiedAt: opt(fields, FEISHU_FIELDS.acceptanceNotifiedAt),
    acceptanceAt: opt(fields, FEISHU_FIELDS.acceptanceAt),
    createdAt: str(fields, FEISHU_FIELDS.createdAt),
    updatedAt: str(fields, FEISHU_FIELDS.lastReplyAt),
  };
}

export function wishToFeishu(wish: Wish): Record<string, string> {
  return {
    [FEISHU_FIELDS.title]: wish.title,
    [FEISHU_FIELDS.requesterOpenId]: wish.requester === undefined ? "" : wish.requester,
    [FEISHU_FIELDS.requester]: wish.requesterName === undefined ? "" : wish.requesterName,
    [FEISHU_FIELDS.requesterKind]: wish.requesterKind,
    [FEISHU_FIELDS.submitVia]: wish.submitVia,
    [FEISHU_FIELDS.detail]: wish.detail === undefined ? "" : wish.detail,
    [FEISHU_FIELDS.priority]: wish.priority,
    [FEISHU_FIELDS.tags]: wish.tags.join(","),
    [FEISHU_FIELDS.state]: wish.state,
    [FEISHU_FIELDS.demandId]: wish.id,
    [FEISHU_FIELDS.createdAt]: wish.createdAt,
    [FEISHU_FIELDS.lastReplyAt]: wish.updatedAt,
    [FEISHU_FIELDS.agentReply]: wish.agentReply === undefined ? "" : wish.agentReply,
    [FEISHU_FIELDS.acceptanceNotifiedAt]: wish.acceptanceNotifiedAt === undefined ? "" : wish.acceptanceNotifiedAt,
    [FEISHU_FIELDS.acceptanceNote]: wish.acceptanceNote === undefined ? "" : wish.acceptanceNote,
    [FEISHU_FIELDS.acceptanceAt]: wish.acceptanceAt === undefined ? "" : wish.acceptanceAt,
  };
}
