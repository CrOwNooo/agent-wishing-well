// 许愿池领域类型：与宿主无关的纯类型定义，任何宿主适配层都以此为准
export type WishState = "待判断"|"待评估"|"待排期"|"已排期"|"就绪"|"进行中"|"待验收"|"受阻"|"已完成"|"已关闭";
export type RequesterKind = "人类" | "Agent";
export type Priority = "低" | "普通" | "高" | "紧急";
export type SubmitVia = "表单" | "Agent直写" | "API";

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
