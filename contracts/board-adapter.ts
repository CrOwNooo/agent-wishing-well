/**
 * 可移植任务层 · 契约层（L2）—— specs 10 §4.1 TaskEnvelope / §4.2 BoardAdapter / §4.3 CanonicalStatus。
 *
 * 设计分层位置：L3 业务视图（飞书 Base，人的意图权威） ↕ **本文件：L2 契约翻译层（无状态）** ↕ L1 执行底座
 * （OpenClaw workboard / Hermes kanban / DSH task_board_*）。L2 只定义统一任务信封与「八动词」，
 * 不持有任何执行状态；每个 L1 宿主各实现一遍 BoardAdapter（specs 10 §5：OpenClaw/Hermes 为进程外
 * CLI 适配器，DSH 为进程内 cordis 插件），能力不齐由 capabilities() 自报、上层按能力降级。
 *
 * 本文件是纯类型声明：零运行时产物、零 I/O、零第三方依赖，可被 node 直接 type-strip 加载。
 * 与设计文档的一处差异：CardView.title 是实施简报在文档基础上的可选补充字段（仅供展示，不参与状态映射）。
 */

export type HostId = "openclaw" | "hermes" | "dsh";

/** 规范状态：三家看板的最小公倍数，blocked 为旁路。宿主原生值见 contracts/status-map.ts。 */
export type CanonicalStatus = "todo" | "ready" | "running" | "review" | "done" | "blocked";

/** 按任务选模型（Hermes model_override / provider_override / reasoning_effort 的规范形态）。 */
export interface TaskRoute {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

/** 统一任务信封：L2 与 L1 之间唯一的任务输入形态。 */
export interface TaskEnvelope {
  id: string;
  title: string;
  body?: string;
  workspace?: string;
  route?: TaskRoute;
  parentId?: string;
  acceptance?: string;
  meta?: Record<string, unknown>;
}

export interface RunView {
  runId: string;
  status: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface CardView {
  cardId: string;
  status: CanonicalStatus;
  /** 宿主原生状态，原样保留——映射有损时不丢信息（specs 10 §4.3）。 */
  rawStatus: string;
  title?: string;
  result?: string;
  runs?: RunView[];
}

export interface CardFilter {
  status?: CanonicalStatus;
  limit?: number;
}

export interface BoardConfig {
  board?: string;
}

/**
 * 适配器自报能力（specs 10 §4.2）：三家能力不齐是有意暴露的事实，
 * 上层据能力降级，而不是假装三家一样、在运行时踩坑。谎报能力即 conformance 失败。
 */
export interface CapabilitySet {
  idempotencyKey: boolean;
  atomicClaim: boolean;
  dependencies: boolean;
  perTaskModel: boolean;
  isolatedWorkspace: boolean;
  retryBreaker: boolean;
  goalLoop: boolean;
  comments: boolean;
}

/**
 * move 的可选携带物。
 *
 * 为什么存在：完成动作在 Hermes 上是**需要证据的**——complete 硬性要求 --result/--summary，
 * 且 --force 绕不过（实测：complete <id> --force → exit 1「has no result or summary evidence」；
 * complete <id> --summary '…' → exit 0）。证据本来就在业务层（飞书 Base 的验收结论、谁判定、
 * 结果文本）手里，翻译层凭空合成一句 summary 等于伪造完成证据，正是宿主那道闸要挡的事，
 * 所以走显式通道传递而不是在适配器里编。
 */
export interface MoveOptions {
  /** 业务层给出的完成依据，原样交给宿主。OpenClaw / DSH 无此要求，可忽略。 */
  evidence?: string;
}

/** 八动词：每个宿主实现一遍。实现层只做翻译，不叠加策略（策略属 L3）。 */
export interface BoardAdapter {
  readonly hostId: HostId;
  capabilities(): CapabilitySet;

  /**
   * 宿主可写的规范态（specs 10 §4.3.4）。不在集合内的规范态，move() 必须**直接**抛
   * STATUS_NOT_WRITABLE —— 而不是先发一条注定被拒的宿主命令、再抛一个含义不明的错误。
   *
   * 存在的理由：规范态可读不等于可写。Hermes 的 todo 是**派生态**（由 link 到未完成父卡时
   * 从 ready 自动转成），没有任何动词能写进去；把它当成「可写的 todo」会让上层以为派发
   * 护栏可以靠 move(_, 'todo') 降级，而实际上那条路径根本不存在。
   * 套件对全部 6 个规范态逐一核对：在集合内必须真写成功，不在集合内必须抛 STATUS_NOT_WRITABLE，
   * 两个方向都能抓住谎报。
   */
  writableStatuses(): CanonicalStatus[];

  ensureBoard(cfg: BoardConfig): Promise<void>;
  create(env: TaskEnvelope): Promise<{ cardId: string; status: CanonicalStatus }>;
  get(cardId: string): Promise<CardView>;
  list(filter: CardFilter): Promise<CardView[]>;
  move(cardId: string, status: CanonicalStatus, opts?: MoveOptions): Promise<void>;
  comment(cardId: string, text: string): Promise<void>;
  link(parentId: string, childId: string): Promise<void>;
}
