/**
 * OpenClaw 宿主看板适配器 —— specs 10 §4.2 八动词的 openclaw 实现（L1 执行底座，进程外 CLI）。
 *
 * 实测事实底座（2026-11-11，openclaw 2026.10.10 7dc3350）——全部来自 `openclaw workboard <cmd> --help`：
 *   openclaw workboard --help 的子命令恰好只有：create / dispatch / help / list / move / show。
 *   → 没有 link、没有 comment、没有 board 管理、也没有 delete。因此 capabilities() 的
 *     dependencies / comments 为 false，link() / comment() 一律抛「能力不支持」，绝不静默返回；
 *     workboard 无 delete ⇒ 误建一张卡不可回收，写路径必须由上层显式授权后才存在。
 *   list --help 的 --status 词表有 9 个原生值：triage / backlog / todo / scheduled / ready /
 *     running / review / blocked / done —— 原生就有 blocked（直通，无需降级）与 scheduled；
 *     旧稿「openclaw 无 blocked，降级 ready」是错的事实，2026-11-11 修正。
 *
 * 参数形态（逐条来自子命令 --help，不是猜的）：
 *   create <title...> [--agent <id>] [--board <id>] [--labels <items>] [--notes <text>]
 *                     [--priority <priority>] [--status <status>] [--json]
 *   list   [--board <id>] [--status <status>] [--include-archived] [--json]   → {"cards":[…]}
 *   show   <id> [--json]                                                     → {"card":{…}}
 *   move   <id> --status <status> [--json]
 *   dispatch [--board <id>] [--max-starts <count>] …  ← 认领由宿主 Gateway 完成，八动词里无对应口，本适配器不调用它
 *
 * ⚠️ 生产看板只读纪律：本文件的写路径（create / move）只存在于 argv 构造层
 * （buildCreateArgv / buildMoveArgv —— 纯函数、可离线断言），开发期间从未对生产看板执行过一次创建或移动；
 * 现存 10 张真实业务卡（review 4 / done 6）零改动。实测过的调用面只有只读的 list / show / --help。
 *
 * 状态翻译统一走 contracts/status-map.ts（§4.3 逐格照抄），本文件只调用 toCanonical /
 * fromCanonical，并把宿主原生值原样留在 CardView.rawStatus 里。修正后仅剩 2 个有损格、且都在 DSH
 * （dsh.ready→todo、dsh.review→running）；openclaw 6 格全直通，blocked 不再降级 ready。
 *
 * ⚠️ §4.3.2 回写护栏：raw "scheduled" --toCanonical--> ready --fromCanonical--> "ready"，
 * 两步单独看都无害，但「读全量 → 归一化 → 写回」的同步循环会把 scheduled 卡推进自动派发态
 * （dispatch --help："Promote ready cards and start worker runs through the Gateway"）。
 * 故 move() 先 get() 一次，当前规范态已等于目标态时直接返回、不下发任何 CLI 写命令（见 isMoveNoop）。
 *
 * 子进程调用遵循 adapters/openclaw/executor.ts 的既有形态：node:child_process + 超时杀进程 + JSON 宽松解析。
 */
import { spawn } from "node:child_process";
import type {
  BoardAdapter,
  BoardConfig,
  CanonicalStatus,
  CapabilitySet,
  CardFilter,
  CardView,
  HostId,
  MoveOptions,
  RunView,
  TaskEnvelope,
} from "../../contracts/board-adapter.ts";
import { fromCanonical, toCanonical } from "../../contracts/status-map.ts";

export type BoardAdapterErrorCode =
  | "CAPABILITY_UNSUPPORTED"
  | "INVALID_INPUT"
  | "CARD_NOT_FOUND"
  | "OUTPUT_UNPARSEABLE"
  | "CLI_UNAVAILABLE"
  | "CLI_FAILED"
  | "STATUS_NOT_WRITABLE";

/** 适配器统一错误：code 让上层按类别降级，而不是去匹配人类可读文案。 */
export class BoardAdapterError extends Error {
  readonly code: BoardAdapterErrorCode;

  constructor(code: BoardAdapterErrorCode, message: string) {
    super(message);
    this.name = "BoardAdapterError";
    this.code = code;
  }
}

/**
 * 能力自报（每个布尔值绑定一条实测依据；谎报即 conformance 失败 —— specs 10 §7.1）：
 *   idempotencyKey    false — create --help 无 --idempotency-key/--key，参数只有 title/--agent/--board/
 *                             --labels/--notes/--priority/--status/--json ⇒ 重复 create 会建出第二张卡
 *                             （specs 10 R1：幂等只能由 L2 用飞书 Base 字段兜底）。
 *   atomicClaim       true  — dispatch --help："Promote ready cards and start worker runs through the Gateway"
 *                             + --max-starts；真实 list 里卡 89245f98 的事件序列是 dispatch(at 1793608369778)
 *                             → moved ready→running(at 1793608369782)，认领由宿主 Gateway 单点推进，AIM 侧不加锁。
 *   dependencies      false — 子命令集合无 link 动词；create --help 也没有 --parent/--depends-on。
 *   perTaskModel      false — create --help 只有 --agent <id>（路由到 agent，不是 provider/model/reasoningEffort）。
 *   isolatedWorkspace false — create --help 无 --workspace/--cwd；实测 metadata.automation.workspaceAccess
 *                             是看板级自动化配置（{"unrestricted":true}），不是按卡隔离。
 *   retryBreaker      false — 全部子命令 --help 无重试/熔断参数；dispatch 的 --max-starts 限的是单趟启动数，
 *                             不是单卡重试上限。
 *   goalLoop          false — create/list/move/show/dispatch 的 --help 里均无 goal/max-turns 类参数。
 *   comments          false — 无 comment 子命令；create 只有一次性 --notes <text>，没有追加评论通道。
 */
const OPENCLAW_CAPABILITIES: CapabilitySet = {
  idempotencyKey: false,
  atomicClaim: true,
  dependencies: false,
  perTaskModel: false,
  isolatedWorkspace: false,
  retryBreaker: false,
  goalLoop: false,
  comments: false,
};

/** workboard 子命令全集（来自 `openclaw workboard --help` 的 Commands 段，用于能力错误的文案）。 */
const WORKBOARD_SUBCOMMANDS = ["create", "dispatch", "help", "list", "move", "show"] as const;

// ── argv 构造层：纯函数、无 I/O。写路径的正确性只在这一层被断言（生产看板零写入）。 ──

/** list --help 的 --status 取值；用于错误提示，不参与映射（映射属 status-map）。 */
export function buildListArgv(opts: { board?: string | undefined; canonicalStatus?: CanonicalStatus | undefined }): string[] {
  const argv = ["workboard", "list", "--json"];
  if (opts.board) argv.push("--board", opts.board);
  if (opts.canonicalStatus) argv.push("--status", fromCanonical("openclaw", opts.canonicalStatus));
  return argv;
}

export function buildShowArgv(cardId: string): string[] {
  return ["workboard", "show", cardId, "--json"];
}

export function buildMoveArgv(cardId: string, status: CanonicalStatus): string[] {
  // openclaw 6 格全直通：blocked → "blocked"（原生就有 blocked，旧稿降级 ready 是错的事实）；
  // ready → "ready"（自动派发态，只有规范态 ready 允许落在这里）。
  return ["workboard", "move", cardId, "--status", fromCanonical("openclaw", status), "--json"];
}

/**
 * create 的宿主私有字段全部从 TaskEnvelope.meta 读取（§4.1：meta 供宿主私有，不透传语义）：
 *   meta.agent  → --agent <id>        meta.labels → --labels a,b（--help 明说 Comma-separated）
 *   meta.priority → --priority <p>    meta.initialStatus → --status <s>（默认 todo，与规范 todo 同格）
 */
export function buildCreateArgv(env: TaskEnvelope, board?: string): string[] {
  const argv = ["workboard", "create", env.title];
  if (board) argv.push("--board", board);
  const notes = buildNotes(env);
  if (notes) argv.push("--notes", notes);
  const meta = readMeta(env);
  if (meta.agent) argv.push("--agent", meta.agent);
  if (meta.labels.length > 0) argv.push("--labels", meta.labels.join(","));
  if (meta.priority) argv.push("--priority", meta.priority);
  if (meta.initialStatus) argv.push("--status", meta.initialStatus);
  argv.push("--json");
  return argv;
}

/** body 落到 --notes；acceptance 由 L3 兜底（§4.1「验收口径，宿主不支持时由 L3 兜底」），带标签保留不丢失。 */
function buildNotes(env: TaskEnvelope): string | undefined {
  const parts: string[] = [];
  if (env.body) parts.push(env.body);
  if (env.acceptance) parts.push(`验收口径：${env.acceptance}`);
  if (env.id) parts.push(`任务唯一键：${env.id}`);
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

interface OpenClawCreateMeta {
  agent?: string;
  labels: string[];
  priority?: string;
  initialStatus?: string;
}

function readMeta(env: TaskEnvelope): OpenClawCreateMeta {
  const meta = env.meta ?? {};
  const labels = Array.isArray(meta["labels"]) ? meta["labels"].filter((v): v is string => typeof v === "string") : [];
  return {
    agent: asString(meta["agent"]),
    labels,
    priority: asString(meta["priority"]),
    initialStatus: asString(meta["initialStatus"]),
  };
}

// ── CLI 传输层 ──

interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
  spawnFailed: boolean;
  timedOut: boolean;
}

/** workboard 的 list/show 没有自带 --timeout，超时只能靠杀进程；用 SIGKILL 保证不悬挂。 */
interface RawCard {
  id?: unknown;
  title?: unknown;
  status?: unknown;
  runId?: unknown;
  agentId?: unknown;
  sessionKey?: unknown;
  startedAt?: unknown;
  completedAt?: unknown;
  proof?: unknown;
  result?: unknown;
}

export interface OpenClawBoardAdapterOptions {
  command?: string;
  board?: string;
  timeoutMs?: number;
}

export class OpenClawBoardAdapter implements BoardAdapter {
  readonly hostId: HostId = "openclaw";

  private readonly command: string;
  private readonly defaultBoard: string | undefined;
  private readonly timeoutMs: number;

  constructor(opts: OpenClawBoardAdapterOptions = {}) {
    this.command = opts.command ?? "openclaw";
    this.defaultBoard = opts.board;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  capabilities(): CapabilitySet {
    return { ...OPENCLAW_CAPABILITIES };
  }

  /**
   * 6 态全可写：move 只有 --status 一个选项，而 list --status 的 9 个原生值覆盖全部 6 个规范态
   * （blocked 原生直通）。每次返回新数组——调用方可能就地排序/截断，共享常量会被改脏。
   */
  writableStatuses(): CanonicalStatus[] {
    return ["todo", "ready", "running", "review", "done", "blocked"];
  }

  /**
   * openclaw 没有 board 子命令（子命令全集见 WORKBOARD_SUBCOMMANDS）：board 由卡上的 --board 隐式存在，
   * 没有可「创建」的对象。因此本动词不创建任何东西，只做一次**只读**可达性探针
   * （list --board <id> --json）：CLI 不可达/鉴权失败会在这里真实抛出，不会假装 ensure 成功。
   */
  async ensureBoard(cfg: BoardConfig): Promise<void> {
    const board = cfg.board ?? this.defaultBoard;
    if (!board) {
      throw new BoardAdapterError(
        "INVALID_INPUT",
        "openclaw 无默认 board：BoardConfig.board 必须显式给出（create --help 证明 --board 是逐次调用的参数，不是会话级默认值）",
      );
    }
    const run = await this.exec(buildListArgv({ board }));
    this.assertOk(run, `workboard list --board ${board}`);
  }

  async create(env: TaskEnvelope): Promise<{ cardId: string; status: CanonicalStatus }> {
    if (!env.id) throw new BoardAdapterError("INVALID_INPUT", "TaskEnvelope.id 必填：它是 L2 的幂等锚点（宿主侧无幂等键）");
    if (!env.title) throw new BoardAdapterError("INVALID_INPUT", "TaskEnvelope.title 必填：workboard create 的第一个位置参数就是标题");
    assertEnvelopeSupported(env);

    const board = this.defaultBoard;
    const run = await this.exec(buildCreateArgv(env, board));
    this.assertOk(run, "workboard create");
    const card = extractCard(parseJsonLoose(run.stdout, "workboard create"));
    const cardId = asString(card.id);
    if (!cardId) throw new BoardAdapterError("OUTPUT_UNPARSEABLE", "workboard create 的 JSON 里没有 card.id");
    const rawStatus = asString(card.status) ?? fromCanonical("openclaw", "todo");
    return { cardId, status: toCanonical("openclaw", rawStatus) };
  }

  async get(cardId: string): Promise<CardView> {
    if (!cardId) throw new BoardAdapterError("INVALID_INPUT", "cardId 必填（workboard show <id> 支持 id 前缀）");
    const run = await this.exec(buildShowArgv(cardId));
    if (run.code !== 0) {
      if (/not found|no such|unknown card/i.test(run.stderr)) {
        throw new BoardAdapterError("CARD_NOT_FOUND", `workboard show ${cardId} 未找到该卡：${preview(run.stderr)}`);
      }
      this.assertOk(run, `workboard show ${cardId}`);
    }
    return toCardView(extractCard(parseJsonLoose(run.stdout, "workboard show")), cardId);
  }

  /**
   * --status 由 fromCanonical 翻译：blocked 直接下发 "blocked"（openclaw 原生支持，不再降级 ready）。
   * 原生 "scheduled" 亦归 ready 格（RAW_ALIASES），故 status=ready 的结果里含 scheduled 卡，
   * 上层需读 rawStatus 区分；CLI 无 --limit，limit 在本地截断。
   */
  async list(filter: CardFilter): Promise<CardView[]> {
    const run = await this.exec(buildListArgv({ board: this.defaultBoard, canonicalStatus: filter.status }));
    this.assertOk(run, "workboard list");
    const cards = extractCards(parseJsonLoose(run.stdout, "workboard list"));
    const views = cards.map((card) => toCardView(card, asString(card.id) ?? ""));
    const limit = filter.limit;
    return typeof limit === "number" && limit >= 0 ? views.slice(0, limit) : views;
  }

  /**
   * §4.3.2 回写护栏：先 get() 读一次当前原生状态，若它归一化后已等于目标规范态，则**直接返回、不下发写命令**。
   * 为什么肯多付这一次只读 show：读全量 → 归一化 → 写回的同步循环里，有损映射会被写命令放大 ——
   * raw "scheduled" --toCanonical--> ready --fromCanonical--> "ready"，一个来回就把在等外部输入的
   * scheduled 卡改写成 ready，进而被 Gateway 的 dispatch 捡去执行。判据用「规范态相等」而非「原生串相等」，
   * 正是为了拦住这类放大；代价是每次 move 多一次 show，安全性优先。
   */
  async move(cardId: string, status: CanonicalStatus, opts?: MoveOptions): Promise<void> {
    if (!cardId) throw new BoardAdapterError("INVALID_INPUT", "cardId 必填");
    if (!isCanonicalStatus(status)) throw new BoardAdapterError("INVALID_INPUT", `未知的规范状态：${String(status)}`);
    // 拦截必须早于 get()：一次 show 也是一条宿主命令，先读后拒等于已经碰了宿主。
    if (!this.writableStatuses().includes(status)) {
      throw new BoardAdapterError("STATUS_NOT_WRITABLE", `openclaw 无法写入规范态 ${status}`);
    }
    // OpenClaw 的 move 无证据通道、也无证据要求，evidence 在此忽略（不伪造 --notes 之类旗标）。
    void opts?.evidence;

    const current = await this.get(cardId);
    if (isMoveNoop(current.rawStatus, status)) return;

    const run = await this.exec(buildMoveArgv(cardId, status));
    this.assertOk(run, `workboard move ${cardId} --status ${fromCanonical("openclaw", status)}`);
  }

  /** workboard 无 comment 子命令（只有 create 时一次性 --notes）：能力不支持，明确抛出，不静默返回。 */
  async comment(cardId: string, _text: string): Promise<void> {
    throw capabilityUnsupported("comment", cardId, "无 comment 子命令；create 只支持一次性 --notes <text>，无追加评论通道");
  }

  /** workboard 无 link 子命令、create 亦无 --parent：依赖关系不支持，明确抛出。 */
  async link(parentId: string, childId: string): Promise<void> {
    throw capabilityUnsupported("link", `${parentId} -> ${childId}`, "无 link 子命令；create --help 也没有 --parent/--depends-on");
  }

  private assertOk(run: CliRun, what: string): void {
    if (run.spawnFailed) {
      throw new BoardAdapterError("CLI_UNAVAILABLE", `无法启动 ${this.command}（${what}）：${preview(run.stderr)}`);
    }
    if (run.timedOut) {
      throw new BoardAdapterError("CLI_FAILED", `${what} 超时（${this.timeoutMs}ms）已被 SIGKILL`);
    }
    if (run.code !== 0) {
      throw new BoardAdapterError("CLI_FAILED", `${what} 退出码 ${run.code}：${preview(run.stderr || run.stdout)}`);
    }
  }

  private exec(argv: string[]): Promise<CliRun> {
    return new Promise<CliRun>((resolve) => {
      let out = "";
      let err = "";
      let settled = false;
      let timedOut = false;
      const finish = (run: CliRun): void => {
        if (settled) return;
        settled = true;
        resolve(run);
      };

      const child = spawn(this.command, argv, { stdio: ["ignore", "pipe", "pipe"] });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, this.timeoutMs);

      child.stdout?.on("data", (chunk: Buffer) => { out += chunk.toString(); });
      child.stderr?.on("data", (chunk: Buffer) => { err += chunk.toString(); });
      child.on("error", (e: Error) => {
        clearTimeout(timer);
        finish({ code: null, stdout: out, stderr: `${err}${e.message}`, spawnFailed: true, timedOut });
      });
      child.on("close", (code: number | null) => {
        clearTimeout(timer);
        finish({ code, stdout: out, stderr: err, spawnFailed: false, timedOut });
      });
    });
  }
}

// ── 解析与视图映射 ──

/**
 * CLI 输出可能带非 JSON 的尾行（banner/进度/空行），故取第一个 { 到最后一个 } 再解析；
 * --json 已实测输出干净 JSON，这里只是兜底，不作主路径。
 */
function parseJsonLoose(raw: string, what: string): unknown {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new BoardAdapterError("OUTPUT_UNPARSEABLE", `${what} 输出不含 JSON 对象：${preview(raw)}`);
  }
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch (e) {
    throw new BoardAdapterError("OUTPUT_UNPARSEABLE", `${what} 输出 JSON 解析失败（${(e as Error).message}）：${preview(raw)}`);
  }
}

/** show → {"card":{…}}；create 的形状未实测（写路径禁止实跑），故同时容忍 {"card":…} 与裸卡。 */
function extractCard(json: unknown): RawCard {
  const record = asRecord(json);
  const card = asRecord(record["card"]);
  return (Object.keys(card).length > 0 ? card : record) as RawCard;
}

/** list → {"cards":[…]}；容忍顶层直接是数组的形态。 */
function extractCards(json: unknown): RawCard[] {
  if (Array.isArray(json)) return json as RawCard[];
  const cards = asRecord(json)["cards"];
  return Array.isArray(cards) ? (cards as RawCard[]) : [];
}

/**
 * workboard 卡上不暴露 runs 列表（实测 10 张卡 key 并集：
 * id,title,status,priority,labels,position,createdAt,updatedAt,notes,agentId,sessionKey,runId,startedAt,events,metadata,completedAt），
 * 只有指向当前运行的单一指针 ⇒ 如实投影一条 RunView，不伪造多次运行历史。
 */
function toCardView(card: RawCard, fallbackCardId: string): CardView {
  const rawStatus = asString(card.status) ?? "";
  const view: CardView = {
    cardId: asString(card.id) ?? fallbackCardId,
    status: toCanonical("openclaw", rawStatus),
    rawStatus,
  };
  const title = asString(card.title);
  if (title) view.title = title;
  // 实测 10 张卡均无 proof/result 字段；仅在宿主将来带上时原样透传（间接线索：诊断项 missing_proof）。
  const result = asString(card.proof) ?? asString(card.result);
  if (result) view.result = result;
  const runs = toRuns(card);
  if (runs) view.runs = runs;
  return view;
}

function toRuns(card: RawCard): RunView[] | undefined {
  const runId = asString(card.runId);
  if (!runId) return undefined;
  const run: RunView = { runId, status: asString(card.status) ?? "" };
  const startedAt = toIso(card.startedAt);
  if (startedAt) run.startedAt = startedAt;
  const finishedAt = toIso(card.completedAt);
  if (finishedAt) run.finishedAt = finishedAt;
  return [run];
}

function toIso(value: unknown): string | undefined {
  return typeof value === "number" && Number.isFinite(value) ? new Date(value).toISOString() : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function preview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 300 ? `${flat.slice(0, 300)}…` : flat;
}

/**
 * §4.3.2 回写护栏的纯函数形式（可离线断言，无需真跑 CLI）：
 * 当前卡的原生状态归一化后已等于目标规范态 ⇒ 这次 move 是 no-op，不应下发写命令。
 * 用「规范态相等」而不是「原生串相等」，正是为了拦住 scheduled→ready→ready 这类放大。
 */
export function isMoveNoop(currentRawStatus: string, target: CanonicalStatus): boolean {
  return toCanonical("openclaw", currentRawStatus) === target;
}

function isCanonicalStatus(value: unknown): value is CanonicalStatus {
  return typeof value === "string" && ["todo", "ready", "running", "review", "done", "blocked"].includes(value);
}

/**
 * 信封里宿主无法落地的字段一律显式抛出，而不是丢掉（丢掉 = 静默假装成功）。
 * 对应能力位：isolatedWorkspace / perTaskModel / dependencies 均为 false。
 */
function assertEnvelopeSupported(env: TaskEnvelope): void {
  if (env.workspace) {
    throw capabilityUnsupported(
      "create(workspace)",
      env.workspace,
      "create --help 无 --workspace/--cwd；工作区是看板级 automation 配置，不能按卡隔离（capabilities().isolatedWorkspace=false）",
    );
  }
  if (env.route) {
    throw capabilityUnsupported(
      "create(route)",
      `${env.route.provider}/${env.route.model}`,
      "create --help 只有 --agent <id>（路由到 agent），没有 provider/model/reasoningEffort（capabilities().perTaskModel=false）",
    );
  }
  if (env.parentId) {
    throw capabilityUnsupported(
      "create(parentId)",
      env.parentId,
      "create --help 无 --parent/--depends-on，且无 link 子命令（capabilities().dependencies=false）",
    );
  }
}

function capabilityUnsupported(verb: string, subject: string, evidence: string): BoardAdapterError {
  return new BoardAdapterError(
    "CAPABILITY_UNSUPPORTED",
    `openclaw workboard 不支持 ${verb}（${subject}）：${evidence}。子命令全集仅 ${WORKBOARD_SUBCOMMANDS.join(" / ")}（openclaw workboard --help 实测）`,
  );
}
