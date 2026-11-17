/**
 * 可移植任务层 · L1 适配器（DSH）—— specs 10 §4.2「八动词」在 DSH 看板上的实现。
 *
 * 设计分层位置：L3 业务视图（飞书 Base，人的意图权威）↕ L2 契约翻译层（contracts/board-adapter.ts、
 * contracts/status-map.ts）↕ **本文件：L1 DSH 适配器** ↕ DSH 看板插件
 * （@linxin666/dsh-client-ui-task-board 经 ctx.provide('taskBoard') 暴露的进程内服务面）。
 *
 * 本文件不 import cordis，也不 import 看板插件包：只声明用到的两个方法（snapshot / apply），由宿主外壳把
 * 真服务塞进来 —— 与 hermes 适配器注入 exec 是同一手法。宿主耦合因此收敛成一个可替换对象，本文件保持
 * 「单个纯 TS 文件、零第三方依赖、可被 node 直接 type-strip 加载」，conformance 用 mock 面即可全绿跑完。
 *
 * ── 两条硬规矩（改本文件前先读）────────────────────────────────────────────────────────
 * 1) §4.3.2 回写放大护栏：move 必须先 snapshot() 读现状，规范态已相同则直接 return、**不下发 apply**。
 *    DSH 的放大器是 raw "backlog"（→ todo）与 raw "failed"（→ blocked）：没有这道护栏，
 *    一次「移到我以为它不在的位置」会把整列卡片逐个重写一遍。
 * 2) 有损格不得静默：写回后读回校验「落库 raw === fromCanonical('dsh', 目标) 承诺的 raw」，不符才抛
 *    STATUS_NOT_WRITABLE。已宣告的有损（映射表里写明的降级）不是失败；未宣告的写缺口（要写 raw X 却落了
 *    raw Y）才是 —— 拿规范态去比较，会把映射表本来就声明的降级误判成写失败。
 */

import type {
  BoardAdapter,
  BoardConfig,
  CapabilitySet,
  CardFilter,
  CardView,
  CanonicalStatus,
  HostId,
  MoveOptions,
  TaskEnvelope,
} from "../../contracts/board-adapter.ts";
import { fromCanonical, toCanonical } from "../../contracts/status-map.ts";

/* ── 注入面：DSH 看板服务（实测签名，见 @linxin666/dsh-client-ui-task-board 的 host-service / protocol）──
 * 只声明本适配器用到的形状。status 类字段一律按「外部边界」对待：类型给出原生词表，运行时任何字符串都能
 * 通过（宿主新增列不该在这里崩），翻译交给 toCanonical 的未知值回退。 */

/** DSH 原生状态（protocol.d.ts: TaskStatus）。规范态 6 格塞进这 5 格，必有有损格，见 status-map.ts。 */
export type TaskStatus = "backlog" | "todo" | "running" | "done" | "failed";

export type TaskPermission = "read-only" | "workspace-write" | "danger-full-access";

/** 新建卡片的输入（NewTaskInput 中本适配器用到的子集）。 */
export interface NewTaskInput {
  title: string;
  description?: string;
  prompt?: string;
  parentId?: string;
  workspaceId?: string;
  mode?: string;
  permission?: TaskPermission;
  model?: string;
  reasoningEffort?: string;
  goalRun?: boolean;
  reuseSession?: boolean;
  applyCardDefaults?: boolean;
  schedule?: Record<string, unknown>;
}

/** 改卡片（TaskUpdatePatch 中本适配器用到的子集）；八动词里只有 Future 需求用它，故全部可选。 */
export type TaskUpdatePatch = Partial<Omit<NewTaskInput, "title">> & { title?: string };

/** 看板动作（TaskBoardAction 的判别联合，本适配器用到的 kind 全列在这里）。 */
export type TaskBoardAction =
  | { kind: "create"; id: string; input: NewTaskInput }
  | { kind: "move"; taskId: string; status: TaskStatus }
  | { kind: "set-parent"; taskId: string; parentId: string | null }
  | { kind: "update"; taskId: string; patch: TaskUpdatePatch }
  | { kind: "delete"; taskId: string }
  | {
      kind: "archive" | "restore" | "settle" | "reset-verification" | "run" | "rerun";
      taskId: string;
    };

/** 一张卡片的读视图（TaskRecord 中本适配器用到的子集）。 */
export interface TaskRecord {
  id: string;
  title: string;
  status: TaskStatus;
  description?: string;
  prompt?: string;
  parentId?: string;
  createdAt?: string | number;
  updatedAt?: string | number;
  executions?: readonly unknown[];
  workspaceId?: string;
  mode?: string;
  permission?: TaskPermission;
  model?: string;
  reasoningEffort?: string;
}

export interface TaskBoardSnapshot {
  tasks: TaskRecord[];
  revision: number;
}

/** 进程内服务面：DSH 看板插件的全部对外能力。适配器只依赖这两个方法。 */
export interface TaskBoardFace {
  snapshot(): TaskBoardSnapshot;
  apply(requestId: string, action: TaskBoardAction, initiator?: string): unknown;
}

export interface DshBoardAdapterOptions {
  face: TaskBoardFace;
  /** 写操作发起者（apply 第三参），缺省不传 —— 让宿主按自己的默认值归属。 */
  initiator?: string;
  /** requestId 前缀：每次调用拼自增计数，保证同一个适配器实例内单调唯一。 */
  requestIdPrefix?: string;
}

export type BoardAdapterErrorCode =
  | "CAPABILITY_UNSUPPORTED"
  | "STATUS_NOT_WRITABLE"
  | "INVALID_INPUT"
  | "COMMAND_FAILED";

/** 适配器错误：带 code，供上层按能力/写不进去/输入错/调用失败四类分流，而不是抓 message。 */
export class BoardAdapterError extends Error {
  readonly code: BoardAdapterErrorCode;

  constructor(code: BoardAdapterErrorCode, message: string) {
    super(message);
    this.name = "BoardAdapterError";
    this.code = code;
  }
}

/** 六个规范态的固定次序（buildAction 的合法输入域；顺序与 status-map.ts 的 CANONICAL_ORDER 一致）。 */
const CANONICAL_STATUSES: CanonicalStatus[] = ["todo", "ready", "running", "review", "done", "blocked"];

/**
 * 纯函数：规范态 → 下发给看板的动作。返回 undefined 表示「无需下发」。
 *
 * 翻译只走 fromCanonical("dsh", …)，不在本文件里另立一张表：有损格（ready → todo、review → running）
 * 在此如实降级，能否真正写进去由 move 的读回校验裁决 —— 翻译层不假装成功。
 */
export function buildAction(cardId: string, status: CanonicalStatus): TaskBoardAction | undefined {
  if (!CANONICAL_STATUSES.includes(status)) return undefined;
  return { kind: "move", taskId: cardId, status: fromCanonical("dsh", status) as TaskStatus };
}

export class DshBoardAdapter implements BoardAdapter {
  readonly hostId: HostId = "dsh";

  private readonly face: TaskBoardFace;

  private readonly initiator: string | undefined;

  private readonly requestIdPrefix: string;

  private sequence = 0;

  constructor(options: DshBoardAdapterOptions) {
    this.face = options.face;
    this.initiator = options.initiator;
    this.requestIdPrefix = options.requestIdPrefix ?? "aim-dsh";
  }

  /**
   * 能力自报。前五项有实测依据（见各行注释），后三项同样是判定而非猜测，依据逐行写明。
   * 谎报能力即 conformance 失败，故宁缺勿滥。
   */
  capabilities(): CapabilitySet {
    return {
      // 依据：core/extension.d.ts:342「The `requestId` is the ledger's own idempotency key」—— apply 的
      // requestId 就是账本的去重键；create 另由调用方提供卡片 id（protocol.d.ts:157），重放撞的是同一张卡。
      idempotencyKey: true,
      // 依据：账本是 Host 单进程持有的唯一权威（core/controller.d.ts:361「the Host ledger owns the running…」、
      // core/subtask.d.ts:8「the Host ledger is the only authority」），apply 是进程内调用（host-ledger.d.ts:182
      // applyRequest）：没有两个写者抢同一张卡的窗口 —— 认领原子性来自宿主形态，不是适配器加的锁。
      atomicClaim: true,
      // 依据：action 'set-parent' + NewTaskInput.parentId 支持父子依赖。
      dependencies: true,
      // 依据：NewTaskInput.model / .reasoningEffort 逐卡指定模型与推理档位。
      perTaskModel: true,
      // 依据：NewTaskInput.workspaceId 与 TaskRecord.workspaceId 逐卡绑定工作区。
      isolatedWorkspace: true,
      // 依据：整个 .d.ts 面 grep maxRetries|consecutiveFailures|breaker 命中 0 条；core/tasks.d.ts 里的
      // attempt 是执行历史记录（tasks.d.ts:14/51），不是重试策略 —— 无等价于 max_retries 的熔断物，故不谎报。
      retryBreaker: false,
      // 依据：NewTaskInput.goalRun 逐卡开启 /goal 续跑。
      goalLoop: true,
      // 依据：action 联合里没有任何 comment kind。
      comments: false,
    };
  }

  /**
   * 进程内服务面在构造时已注入：DSH 没有需要探测的外部可执行文件（那是 openclaw / hermes 的问题），
   * 故这里恒成功、不抛错，只为满足八动词的形状。
   */
  async ensureBoard(_cfg: BoardConfig): Promise<void> {
    void _cfg;
  }

  async create(env: TaskEnvelope): Promise<{ cardId: string; status: CanonicalStatus }> {
    if (env.id === "" || env.title === "") {
      throw new BoardAdapterError("INVALID_INPUT", "create 需要非空的 env.id 与 env.title（DSH 的 create 动作由调用方提供卡片 id）");
    }
    this.apply({ kind: "create", id: env.id, input: buildNewTaskInput(env) });
    const created = this.findTask(env.id);
    if (created === undefined) {
      throw new BoardAdapterError("COMMAND_FAILED", "taskBoard.apply(create) 已下发，但 snapshot() 里读不到卡片 " + env.id);
    }
    return { cardId: created.id, status: toCanonical("dsh", created.status) };
  }

  async get(cardId: string): Promise<CardView> {
    const task = this.findTask(cardId);
    if (task === undefined) {
      throw new BoardAdapterError("INVALID_INPUT", "DSH 看板上找不到卡片 " + cardId);
    }
    return toCardView(task);
  }

  /** 全量 snapshot 后本地过滤：DSH 的读侧没有服务端筛选参数，limit 也只能在本地截断。 */
  async list(filter: CardFilter): Promise<CardView[]> {
    const tasks = this.snapshot().tasks;
    const matched = tasks.filter(
      (task) => filter.status === undefined || toCanonical("dsh", task.status) === filter.status,
    );
    const limit = filter.limit;
    const window = limit === undefined ? matched : matched.slice(0, Math.max(0, limit));
    return window.map(toCardView);
  }

  /**
   * 本宿主真能写进去的规范态：六个全在。判据是「落库 raw === fromCanonical('dsh', status)」，而 ready→todo、
   * review→running 两格是 status-map.ts 已宣告的有损降级 —— 写进去落在当初承诺的 raw 上即算成功，
   * 有损 ≠ 不可写，把这两格剔出去只会让已宣告的降级变成不可达。
   */
  writableStatuses(): CanonicalStatus[] {
    // 返回副本：调用方拿到的是只读快照，不该能顺手改掉模块级次序表（那会污染 buildAction 的合法输入域）。
    return [...CANONICAL_STATUSES];
  }

  /**
   * 硬规矩 1 与 2 的实施点：先读现状（护栏），再下发，再读回校验（有损格不静默）。
   */
  async move(cardId: string, status: CanonicalStatus, opts?: MoveOptions): Promise<void> {
    // opts.evidence 在此忽略：DSH 的 move 动作 {kind:"move", taskId, status} 没有证据通道、也不要求证据，
    // 硬塞一个宿主不认识的字段进 action 等于伪造通道，完成依据该走宿主自己的执行记录。
    void opts;
    const current = this.findTask(cardId);
    if (current === undefined) {
      throw new BoardAdapterError("INVALID_INPUT", "DSH 看板上找不到卡片 " + cardId);
    }
    // §4.3.2 护栏：规范态已相同即返回，不下发 apply。raw "backlog" → todo、raw "failed" → blocked
    // 都在这里被拦住，放大器无从触发。
    if (toCanonical("dsh", current.status) === status) return;

    const action = buildAction(cardId, status);
    if (action === undefined) {
      throw new BoardAdapterError("INVALID_INPUT", "未知规范状态，无可下发动作：" + String(status));
    }
    this.apply(action);

    // 校验的是「落库 raw 是否等于 fromCanonical 承诺的 raw」，不是规范态相等：映射表里已宣告的降级
    // （ready→todo、review→running）本来就不该被判成失败，未宣告的写缺口（要写 raw X 落了 raw Y）才是。
    const written = this.findTask(cardId);
    const want = fromCanonical("dsh", status);
    if (written === undefined || written.status !== want) {
      throw new BoardAdapterError(
        "STATUS_NOT_WRITABLE",
        "DSH 写不进 raw " + want + "：实际落库 " +
          String(written === undefined ? "<卡片消失>" : written.status) +
          "（目标规范态 " + status + "）",
      );
    }
  }

  /** DSH 卡片层没有评论动作（action 联合里没有任何 comment kind）→ 明确不支持，而不是假装成功。 */
  async comment(cardId: string, _text: string): Promise<void> {
    void cardId;
    void _text;
    throw new BoardAdapterError(
      "CAPABILITY_UNSUPPORTED",
      "DSH 看板卡片层不带评论能力（TaskBoardAction 无 comment kind）；评论请走 issue 层",
    );
  }

  /** 只翻译，不校验：父子合法性由 Host 账本裁决（它才是权威），适配器自加的限制只会挡住合法调用。 */
  async link(parentId: string, childId: string): Promise<void> {
    this.apply({ kind: "set-parent", taskId: childId, parentId });
  }

  /* ── 面封装：一切宿主异常都转成 COMMAND_FAILED，上层只按 code 分流 ───────────────────── */

  private snapshot(): TaskBoardSnapshot {
    try {
      return this.face.snapshot();
    } catch (error) {
      throw new BoardAdapterError("COMMAND_FAILED", "taskBoard.snapshot() 失败：" + describeError(error));
    }
  }

  private apply(action: TaskBoardAction): unknown {
    const requestId = this.nextRequestId();
    try {
      return this.initiator === undefined
        ? this.face.apply(requestId, action)
        : this.face.apply(requestId, action, this.initiator);
    } catch (error) {
      throw new BoardAdapterError(
        "COMMAND_FAILED",
        "taskBoard.apply(" + action.kind + ", " + requestId + ") 失败：" + describeError(error),
      );
    }
  }

  private nextRequestId(): string {
    this.sequence += 1;
    return this.requestIdPrefix + "-" + String(this.sequence);
  }

  private findTask(cardId: string): TaskRecord | undefined {
    return this.snapshot().tasks.find((task) => task.id === cardId);
  }
}

/* ── 纯函数：信封 → 创建输入 / 记录 → 读视图 ─────────────────────────────────────────── */

/** TaskEnvelope → NewTaskInput：路由来自 env.route，其余宿主专属参数取自 env.meta（不认识的键一律不猜）。 */
function buildNewTaskInput(env: TaskEnvelope): NewTaskInput {
  const meta = env.meta ?? {};
  const input: NewTaskInput = { title: env.title };

  if (env.body !== undefined && env.body !== "") {
    // DSH 用 prompt 作为执行指令、description 供详情页展示：同一段正文两处可达，避免任一侧读不到要求。
    input.description = env.body;
    input.prompt = env.body;
  }
  if (env.parentId !== undefined) input.parentId = env.parentId;

  const workspaceId = env.workspace ?? pickString(meta, "workspaceId");
  if (workspaceId !== undefined) input.workspaceId = workspaceId;

  const mode = pickString(meta, "mode");
  if (mode !== undefined) input.mode = mode;

  const permission = pickPermission(meta, "permission");
  if (permission !== undefined) input.permission = permission;

  // 逐卡路由优先于 meta 里的兜底：路由是 L2 契约里的一等字段，meta 只是宿主专属参数的通道。
  const route = env.route;
  const model = route === undefined ? pickString(meta, "model") : route.provider + "/" + route.model;
  if (model !== undefined) input.model = model;

  const reasoningEffort = route?.reasoningEffort ?? pickString(meta, "reasoningEffort");
  if (reasoningEffort !== undefined) input.reasoningEffort = reasoningEffort;

  const goalRun = pickBoolean(meta, "goalRun");
  if (goalRun !== undefined) input.goalRun = goalRun;

  const reuseSession = pickBoolean(meta, "reuseSession");
  if (reuseSession !== undefined) input.reuseSession = reuseSession;

  const applyCardDefaults = pickBoolean(meta, "applyCardDefaults");
  if (applyCardDefaults !== undefined) input.applyCardDefaults = applyCardDefaults;

  const schedule = meta.schedule;
  if (typeof schedule === "object" && schedule !== null && !Array.isArray(schedule)) {
    input.schedule = schedule as Record<string, unknown>;
  }
  return input;
}

/** TaskRecord → CardView：status 走规范翻译，rawStatus 原样保留（映射有损时不丢信息）。 */
function toCardView(task: TaskRecord): CardView {
  const view: CardView = {
    cardId: task.id,
    status: toCanonical("dsh", task.status),
    rawStatus: task.status,
  };
  if (typeof task.title === "string" && task.title !== "") view.title = task.title;
  // result / runs 不由本文件拼装：TaskRecord.executions 的结构属宿主内部，硬翻成 RunView 就是编造，
  // 需要执行历史的调用方读原始记录，而不是让 L2 猜字段。
  return view;
}

function pickString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function pickBoolean(source: Record<string, unknown>, key: string): boolean | undefined {
  const value = source[key];
  return typeof value === "boolean" ? value : undefined;
}

function pickPermission(source: Record<string, unknown>, key: string): TaskPermission | undefined {
  const value = source[key];
  return value === "read-only" || value === "workspace-write" || value === "danger-full-access" ? value : undefined;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
