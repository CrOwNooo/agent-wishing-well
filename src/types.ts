// 许愿池领域类型：与宿主无关的纯类型定义，任何宿主适配层都以此为准
export type WishState = "待判断"|"待评估"|"待排期"|"已排期"|"就绪"|"进行中"|"待验收"|"受阻"|"已完成"|"已关闭";
export type RequesterKind = "人类" | "Agent";
export type Priority = "低" | "普通" | "高" | "紧急";
export type SubmitVia = "表单" | "Agent直写" | "API";

// 执行结果枚举（对应 superagent 的 Report）：由干活的一方**报事实**，不由它自己判质量。
// 状态与它分开：状态是给人看的位置，outcome 是给机器算的进展。
export type WishOutcome = "progress" | "waiting" | "ready" | "blocked" | "failed" | "dropped";

export interface Wish {
  id: string;
  externalId?: string;
  title: string;
  detail?: string;
  state: WishState;
  requester?: string;
  requesterName?: string;
  requesterKind: RequesterKind;
  priority: Priority;
  tags: string[];
  submitVia: SubmitVia;
  agentReply?: string;
  acceptanceNote?: string;
  acceptanceNotifiedAt?: string;
  acceptanceAt?: string;
  createdAt: string;
  updatedAt: string;
  // 最近一次「真有进展」的时刻（状态变化或 outcome 变化）。刻意与 updatedAt 分开：
  // updatedAt 是「我们最后一次动过这一行」，会被人看得见的新回复推着走；
  // 用它判停滞，等于允许「每 5 分钟写一句废话」把停滞永久压住 —— 线上真发生过：
  // 一条需求一天被写了 202 次，从没进入停滞自愈。
  lastProgressAt?: string;
}

// 一次 tick 产出的行动计划：mechanical 由代码直接执行，judgment 交给 agent
export interface MechanicalAction {
  kind: string;
  wishId: string;
  detail: string;
}

export interface JudgmentAction {
  kind: "judge-feasibility" | "execute" | "self-heal";
  wishId: string;
  prompt: string;
  // 判断动作可选附带的人类可读说明（如停滞时长），由 tick 侧填充
  detail?: string;
}

export interface ActionPlan {
  now: string;
  mechanical: MechanicalAction[];
  judgment: JudgmentAction[];
  notes: string[];
}
