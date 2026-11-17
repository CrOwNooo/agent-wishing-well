// adapters/hermes/board.ts
// Hermes 看板适配器：把 AIM 契约层八动词映射到 hermes kanban CLI 子命令。
// 设计分层位置：adapters/ 层，向下只依赖 contracts/ 的 BoardAdapter 与状态映射，
// 不感知调度与存储；所有 CLI 交互经注入的 exec 依赖，便于离线断言与打桩。
//
// 实测事实（勿重新验证）：
//   export HERMES_HOME=$HOME/.hermes
//   H=$HOME/.hermes/hermes-agent/.hermes/bin/hermes
//   子命令均可追加全局 --board <slug>，当前 slug = "default"
// 警告：gateway 在跑，任何写子命令都会真实派发并计费；本文件的写命令只在显式调用时下发。

import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  BoardAdapter,
  BoardConfig,
  CanonicalStatus,
  CapabilitySet,
  CardFilter,
  CardView,
  MoveOptions,
  TaskEnvelope,
} from "../../contracts/board-adapter.ts";
import { fromCanonical, toCanonical } from "../../contracts/status-map.ts";

/** 适配器错误码；STATUS_NOT_WRITABLE 表示语义上不可写，禁止静默成功。 */
export type BoardAdapterErrorCode =
  | "CAPABILITY_UNSUPPORTED"
  | "STATUS_NOT_WRITABLE"
  | "INVALID_INPUT"
  | "COMMAND_FAILED";

/** 统一错误：携带稳定 code，供上层按码分派而不解析文案。 */
export class BoardAdapterError extends Error {
  readonly code: BoardAdapterErrorCode;

  constructor(code: BoardAdapterErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BoardAdapterError";
    this.code = code;
  }
}

/** 一次 CLI 调用的结果形状，与注入的 exec 依赖一致。 */
export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ExecFn = (argv: string[]) => Promise<ExecResult>;

const DEFAULT_BOARD = "default";
// 宿主路径不写死：环境变量优先，缺省回退到当前用户家目录下的标准安装位置。
const HERMES_BIN =
  process.env["HERMES_BIN"] ?? join(homedir(), ".hermes/hermes-agent/.hermes/bin/hermes");
const HERMES_HOME = process.env["HERMES_HOME"] ?? join(homedir(), ".hermes");

/** 默认 exec：spawnSync 调真实 CLI（唯一生产路径；测试注入桩替代）。 */
function spawnExec(argv: string[], board: string): ExecResult {
  // --board 是 `hermes kanban` 的**子命令级**选项，必须紧跟 kanban：
  //   usage: hermes kanban [-h] [--board <slug>] {init,boards,create,list,…} ...
  // 拼到 argv 末尾会落到具体子命令（list/show/move…）的参数位上，被 argparse 拒绝：
  //   hermes: error: unrecognized arguments: --board default
  // 实测：末尾 → 失败；紧跟 kanban → 成功返回 []。
  const withBoard = argv[0] === "kanban" ? [argv[0], "--board", board, ...argv.slice(1)] : argv;
  const out = spawnSync(HERMES_BIN, withBoard, {
    env: Object.assign({}, process.env, { HERMES_HOME: HERMES_HOME }),
    encoding: "utf8",
  });
  if (out.error) {
    throw new BoardAdapterError("COMMAND_FAILED", "hermes exec failed: " + argv.join(" "), {
      cause: out.error,
    });
  }
  return {
    code: out.status === null ? -1 : out.status,
    stdout: out.stdout || "",
    stderr: out.stderr || "",
  };
}

/**
 * 本宿主**真能写进去**的规范态，对外是 move 的准入名单。
 * todo 不在其中：Hermes 的 todo 是派生态——把卡 link 到未完成父卡时由 ready 自动转成 todo，
 * 没有任何动词能写进 todo（promote 明确拒绝："promote only applies to 'todo' or 'blocked'"）。
 * 用只读共享数组存，writableStatuses() 每次发副本，调用方改不坏这份策略。
 */
const WRITABLE_STATUSES: readonly CanonicalStatus[] = [
  "ready",
  "running",
  "review",
  "done",
  "blocked",
];

/**
 * 纯函数：把 (cardId, 规范状态, reason) 翻译成 kanban 写命令 argv。
 * 离线可断言——不触碰进程、不触碰网络。
 * 完成证据刻意不在这里拼：evidence 是完成通道的业务载荷，由 move 追加；
 * 本函数只做「状态 -> 动词」，保持可离线穷举断言。
 */
export function buildMoveArgv(
  cardId: string,
  status: CanonicalStatus,
  reason?: string,
): string[] {
  switch (status) {
    case "ready":
      return ["kanban", "promote", cardId, reason || "", "--json"];
    case "running":
      return ["kanban", "claim", cardId];
    case "review":
      return ["kanban", "request-review", cardId];
    case "done":
      return ["kanban", "complete", cardId];
    case "blocked":
      return ["kanban", "block", cardId, reason || ""];
    case "todo":
      // 防御性分支：move 的入口守卫已按 WRITABLE_STATUSES 拒掉 todo，这个返回值到不了宿主。
      // 保留它只为让 switch 对 CanonicalStatus 保持穷尽。
      return ["kanban", "unblock", cardId];
    default: {
      const exhaustive: never = status;
      throw new BoardAdapterError(
        "STATUS_NOT_WRITABLE",
        "no kanban verb for canonical status " + String(exhaustive),
      );
    }
  }
}

/** kanban --json 的原始卡形状（只取用到的字段）。 */
interface RawCard {
  id?: string;
  cardId?: string;
  title?: string;
  body?: string;
  description?: string;
  status?: string;
  rawStatus?: string;
  result?: string;
  parent?: string | null;
  parentId?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function pickCard(payload: unknown): RawCard {
  const obj = asRecord(payload);
  const nested = obj["card"] || obj["task"] || obj["data"];
  if (nested && typeof nested === "object") return nested as RawCard;
  return obj as RawCard;
}

function pickList(payload: unknown): RawCard[] {
  if (Array.isArray(payload)) return payload as RawCard[];
  const obj = asRecord(payload);
  const keys = ["cards", "items", "tasks", "data", "results"];
  for (const key of keys) {
    const value = obj[key];
    if (Array.isArray(value)) return value as RawCard[];
  }
  return [];
}

function parseJson(stdout: string, argv: string[]): unknown {
  const text = stdout.trim();
  if (text.length === 0) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new BoardAdapterError(
      "COMMAND_FAILED",
      "hermes returned non-JSON output for " + argv.join(" "),
      { cause: error },
    );
  }
}

function rawStatusOf(card: RawCard): string {
  const raw = card.rawStatus || card.status;
  return raw === undefined ? "" : raw;
}

/** 原始卡 -> CardView。状态一律经 status-map 翻译，不在适配器里猜测。 */
function toCardView(card: RawCard): CardView {
  const raw = rawStatusOf(card);
  const view: CardView = {
    cardId: card.cardId || card.id || "",
    status: toCanonical("hermes", raw),
    rawStatus: raw,
  };
  if (card.title !== undefined) view.title = card.title;
  if (card.result !== undefined) view.result = card.result;
  return view;
}

function metaString(meta: Record<string, unknown>, key: string): string | undefined {
  const value = meta[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function metaNumber(meta: Record<string, unknown>, key: string): number | undefined {
  const value = meta[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export interface HermesBoardAdapterOptions {
  /** 注入 CLI 执行器；默认 spawnSync 调真实 hermes。 */
  exec?: ExecFn;
  /** 看板 slug，默认 "default"。 */
  board?: string;
}

/** Hermes 看板适配器：八动词全部走 kanban CLI。 */
export class HermesBoardAdapter implements BoardAdapter {
  readonly hostId = "hermes" as const;

  private readonly exec: ExecFn;
  private readonly board: string;

  constructor(options: HermesBoardAdapterOptions = {}) {
    const board = options.board || DEFAULT_BOARD;
    this.board = board;
    this.exec =
      options.exec ||
      ((argv: string[]): Promise<ExecResult> => Promise.resolve(spawnExec(argv, board)));
  }

  /**
   * 八项能力全开，逐项标注依据（实测 CLI flag / 子命令）：
   *   idempotencyKey    -> create --idempotency-key
   *   atomicClaim       -> kanban claim
   *   dependencies      -> create --parent / kanban link
   *   perTaskModel      -> create --model / --provider
   *   isolatedWorkspace -> create --workspace
   *   retryBreaker      -> create --max-retries
   *   goalLoop          -> create --goal / --goal-max-turns
   *   comments          -> kanban comment
   */
  capabilities(): CapabilitySet {
    return {
      idempotencyKey: true,
      atomicClaim: true,
      dependencies: true,
      perTaskModel: true,
      isolatedWorkspace: true,
      retryBreaker: true,
      goalLoop: true,
      comments: true,
    };
  }

  /** 统一执行：非零退出即抛 COMMAND_FAILED，避免调用点各自判空。 */
  private async run(argv: string[]): Promise<string> {
    const result = await this.exec(argv);
    if (result.code !== 0) {
      throw new BoardAdapterError(
        "COMMAND_FAILED",
        "hermes " + argv.join(" ") + " exited " + String(result.code) + ": " + result.stderr.trim(),
      );
    }
    return result.stdout;
  }

  async ensureBoard(cfg: BoardConfig): Promise<void> {
    // kanban init 幂等：板已存在时只打印既有 DB 路径，无副作用。
    await this.run(["kanban", "init"]);
    // boards show 没有 --json（--help 只有 -h），输出是纯文本：
    //   Current board: default
    //     Display name: Default
    //     DB path:      $HOME/.hermes/kanban.db
    // 所以这里**不能**走 parseJson —— 那会让 ensureBoard 在任何真实宿主上必然失败（实测已复现）。
    const argv = ["kanban", "boards", "show"];
    const out = await this.run(argv);
    const found = /Current board:\s*(\S+)/.exec(out);
    if (!found) {
      throw new BoardAdapterError(
        "COMMAND_FAILED",
        "hermes " + argv.join(" ") + " 输出里没有 'Current board: <slug>'：" + out.trim().slice(0, 120),
      );
    }
    const actual = found[1];
    if (actual !== this.board) {
      throw new BoardAdapterError(
        "COMMAND_FAILED",
        "hermes 实际生效的板是 " + String(actual) + "，不是配置的 " + this.board,
      );
    }
    void cfg;
  }

  async create(env: TaskEnvelope): Promise<{ cardId: string; status: CanonicalStatus }> {
    const title = (env.title || "").trim();
    if (title.length === 0) {
      throw new BoardAdapterError("INVALID_INPUT", "create requires a non-empty title");
    }
    const meta = env.meta || {};
    const argv = ["kanban", "create", title];
    // ⚠️ 派发安全性（全部实测自 `kanban dispatch --dry-run` 的决策词表）：
    //   · 不传 --assignee   → 卡落 ready，派发器归入 skipped_unassigned，不 spawn  ✅ 默认即安全
    //   · --assignee 幽灵名 → 归入 skipped_nonspawnable，不 spawn                       ✅ 硬保险
    //   · --assignee 真 profile → 会被 spawn，**真的拉起 agent 跑、真的花钱**           ❌ 只在确要执行时传
    // 注意 create 的默认落库状态是 ready 而非 todo，这不是缺陷：ready 可被 promote 幂等接受，
    // 而 triage 虽然同样不可派发却是**死胡同**（promote 明确拒绝：
    //   "promote only applies to 'todo' or 'blocked'"），所以此处刻意不用 --triage。
    // todo 在 Hermes 是**派生态**而非创建态：link 到未完成父卡时由 ready 自动转成 todo。
    const assignee = metaString(meta, "assignee");
    if (assignee) argv.push("--assignee", assignee);
    if (env.body) argv.push("--body", env.body);
    if (env.parentId) argv.push("--parent", env.parentId);
    if (env.workspace) argv.push("--workspace", env.workspace);
    if (env.route) argv.push("--model", env.route.model, "--provider", env.route.provider);
    const idempotencyKey = metaString(meta, "idempotencyKey");
    if (idempotencyKey) argv.push("--idempotency-key", idempotencyKey);
    const maxRetries = metaNumber(meta, "maxRetries");
    if (maxRetries !== undefined) argv.push("--max-retries", String(maxRetries));
    const goal = metaString(meta, "goal");
    if (goal) argv.push("--goal", goal);
    const goalMaxTurns = metaNumber(meta, "goalMaxTurns");
    if (goalMaxTurns !== undefined) argv.push("--goal-max-turns", String(goalMaxTurns));
    const contract = metaString(meta, "completionContract");
    if (contract) argv.push("--completion-contract", contract);
    const priority = metaString(meta, "priority");
    if (priority) argv.push("--priority", priority);
    argv.push("--json");

    const card = toCardView(pickCard(parseJson(await this.run(argv), argv)));
    return { cardId: card.cardId, status: card.status };
  }

  async get(cardId: string): Promise<CardView> {
    const argv = ["kanban", "show", cardId, "--json"];
    return toCardView(pickCard(parseJson(await this.run(argv), argv)));
  }

  async list(filter: CardFilter): Promise<CardView[]> {
    const argv = ["kanban", "list", "--json"];
    if (filter.status) argv.push("--status", fromCanonical("hermes", filter.status));
    return pickList(parseJson(await this.run(argv), argv)).map(toCardView);
  }

  async comment(cardId: string, text: string): Promise<void> {
    await this.run(["kanban", "comment", cardId, text]);
  }

  async link(parentId: string, childId: string): Promise<void> {
    await this.run(["kanban", "link", parentId, childId]);
  }

  /** 本宿主能写进去的规范态；返回副本，调用方改不动内部策略。 */
  writableStatuses(): CanonicalStatus[] {
    return [...WRITABLE_STATUSES];
  }

  /**
   * move：入口先判可写性，再 get 一次；当前态已等于目标态则直接返回，不下发任何写命令
   * （§4.3.2 回写放大护栏）。准入判定刻意排在 get 之前：不可写态必须在**任何**宿主命令
   * （包括只读 show）下发前失败，否则调用方会先看到一次真实 CLI 往返再拿到错误。
   */
  async move(cardId: string, status: CanonicalStatus, opts?: MoveOptions): Promise<void> {
    if (!WRITABLE_STATUSES.includes(status)) {
      // todo 是派生态（link 到未完成父卡时由 ready 自动转换），没有任何 kanban 动词能写进 todo，
      // 所以这里直接拒绝，而不是发一条注定不生效的写命令再靠读回校验兜底。
      throw new BoardAdapterError(
        "STATUS_NOT_WRITABLE",
        "hermes cannot write canonical status " +
          status +
          ": todo 是派生态（把卡 link 到未完成父卡时由 ready 自动转成 todo），没有动词能写进 todo",
      );
    }

    // complete 硬性要求完成证据，缺失时报的是
    //   "completion blocked: <id> has no result or summary evidence"，
    // 且 --force 绕不过、也没有 --json（传了会 exit 2 并打外层 usage）。
    // 那份报错对调用方含义不明，故由适配器在本地先抛 INVALID_INPUT。
    const evidence = opts?.evidence ?? "";
    if (status === "done" && evidence.trim().length === 0) {
      throw new BoardAdapterError(
        "INVALID_INPUT",
        "INVALID_INPUT: hermes complete 硬性要求完成证据，请传 opts.evidence（作为 --summary）说明做了什么",
      );
    }

    const current = await this.get(cardId);
    if (toCanonical("hermes", current.rawStatus) === status) return;

    const argv = buildMoveArgv(cardId, status);
    // 证据只在这一处拼进 argv：buildMoveArgv 保持纯「状态 -> 动词」翻译，不掺完成通道的载荷。
    if (status === "done" && evidence.length > 0) argv.push("--summary", evidence);
    await this.run(argv);

    const after = await this.get(cardId);
    // 判据是「写进去的 raw 是否等于 fromCanonical 承诺的 raw」，不是「规范态是否等于目标」。
    // 后者会把已宣告的有损降级误判成失败（见 docs §4.3.3）；hermes 六格无损，两种写法今天等价，
    // 但映射一旦变成有损，旧写法就会开始误抛。
    const want = fromCanonical("hermes", status);
    if (after.rawStatus !== want) {
      throw new BoardAdapterError(
        "STATUS_NOT_WRITABLE",
        "hermes cannot write raw " +
          want +
          " (canonical " +
          status +
          "): card " +
          cardId +
          " landed raw " +
          after.rawStatus +
          "; hermes has no status-write verb producing that raw state",
      );
    }
  }
}

export default HermesBoardAdapter;
