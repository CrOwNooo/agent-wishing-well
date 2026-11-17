/**
 * 可移植任务层 · 状态映射契约（L2）—— specs 10 §4.3 CanonicalStatus。
 *
 * 设计分层位置：本文件属于 **L2 契约翻译层（无状态）**，夹在 L3 业务视图（飞书 Base）与 L1 执行底座
 * （OpenClaw workboard / Hermes kanban / DSH task_board_*）之间；它只做「宿主原生状态 ↔ 规范状态」的
 * 纯函数翻译，不持有执行状态、不读环境、不写存储，故可整体迁移到任一宿主。
 *
 * 规范状态：todo | ready | running | review | done（+ blocked 旁路）。
 * 纯类型 + 纯函数：零 I/O、零第三方依赖，可被 node 直接 type-strip 加载。
 *
 * ── 硬规矩（首次事故护栏，改表前先读）────────────────────────────────────────────────
 * 任何规范态都不得映射到宿主的**自动派发态**（openclaw / hermes 的 ready），除非它本身就是 ready。
 * openclaw workboard dispatch --help 原文："Promote ready cards and start worker runs through the Gateway"
 * —— 规范态 blocked（卡在等外部输入）一旦被翻译成 ready，接上 dispatch 后会被自动派去执行。
 * 上层执行前请调 isDispatchable() 显式查询，别靠注释约定；改表后须重跑 18 格往返 + 本文件 guard 自测。
 *
 * ── 词表事实底座（每条标出处，勿凭记忆改）──────────────────────────────────────────────
 * openclaw 9 个原生状态（本文作者复跑 openclaw workboard list --help 确认）：
 *   triage / backlog / todo / scheduled / ready / running / review / blocked / done
 *   → 原生就有 blocked 与 scheduled，故 blocked 不需任何降级（旧稿「无 blocked，降级 ready」是错的事实）。
 * hermes 9 个原生状态（dispatcher 复跑 hermes kanban list --help 给出；本机 PATH 无 hermes，未能独立复跑）：
 *   archived / blocked / done / ready / review / running / scheduled / todo / triage
 * DSH 5 个原生状态（已复跑源码确认：@linxin666/dsh-client-ui-task-board/src/core/tasks.ts:14）：
 *   export type TaskStatus = "backlog" | "todo" | "running" | "done" | "failed"
 *   → DSH 无 ready / review，规范态 6 格塞进 5 个原生值，必有 2 格有损（见下）。
 *
 * ── 有损格（共 2 格，均因 DSH 缺状态，且都不落在任何派发态）─────────────────────────────
 *   dsh.ready  → "todo"    （降级到更保守的一侧：todo = 尚未开始，不会被提前执行）
 *   dsh.review → "running" （降级到「仍在执行」一侧：不会被当作完成、也不会被派发；DSH 本身无派发态）
 * 语义损失由 CardView.rawStatus 原样保留承担——原始字符串不丢，上层可据此判别。
 */
import type { CanonicalStatus, HostId } from "./board-adapter.ts";

/** 规范状态的固定次序，同时用作反向表的「先到先得」优先级。 */
const CANONICAL_ORDER: CanonicalStatus[] = ["todo", "ready", "running", "review", "done", "blocked"];

const HOST_IDS: HostId[] = ["openclaw", "hermes", "dsh"];

/**
 * 正向表：规范状态 → 宿主原生状态。18 格来自 specs 10 §4.3，并按上面的词表事实底座修正
 * （openclaw / hermes 的 blocked 直通原生 blocked，不再降级 ready）。
 *
 * 有损格仅 2 格，都在 DSH（原生只有 5 个状态）：
 *   dsh.ready  → "todo"    —— 保守降级，不是派发态
 *   dsh.review → "running" —— 保守降级，不是派发态
 * 其余 16 格往返一致（见 18 格自测）。
 */
export const STATUS_TABLE: Record<HostId, Record<CanonicalStatus, string>> = {
  openclaw: {
    todo: "todo",
    ready: "ready", // 自动派发态：dispatch 会捡走，只有规范态 ready 允许落在这里
    running: "running",
    review: "review",
    done: "done",
    blocked: "blocked", // 原生就有 blocked，直通（旧稿降级 ready 会把卡住的任务派去执行）
  },
  hermes: {
    todo: "todo",
    ready: "ready", // 自动派发态：同上，只有规范态 ready 允许落在这里
    running: "running",
    review: "review",
    done: "done",
    blocked: "blocked", // 原生就有 blocked，直通
  },
  dsh: {
    todo: "todo", // DSH 的 backlog 亦归此格，见 RAW_ALIASES
    ready: "todo", // 有损：DSH 无 ready，保守降级到 todo（非派发态）
    running: "running",
    review: "running", // 有损：DSH 无 review，保守降级到 running（非派发态）
    done: "done",
    blocked: "failed",
  },
};

/**
 * 宿主原生但非规范态的其余词表值（出处见文件头部事实底座）。
 * 只做同义归并，不新增语义；别名**不得覆盖**正向表的反演结果（见 buildReverseTable 的填空顺序）。
 */
const RAW_ALIASES: Partial<Record<HostId, Record<string, CanonicalStatus>>> = {
  openclaw: { triage: "todo", backlog: "todo", scheduled: "ready" },
  hermes: { triage: "todo", scheduled: "ready", archived: "done" },
  // dsh 的 failed → blocked 与正向表 dsh.blocked → "failed" 是同一反演结果，此处并列只为词表完备；
  // 两者一旦分歧，正向表优先（别名只填空、不覆盖）。
  dsh: { backlog: "todo", failed: "blocked" },
};

/**
 * 宿主的**自动派发态**：这些原生值会被宿主自己捡去执行（openclaw / hermes 的 ready）。
 * DSH 的 5 个原生状态里没有自动派发态，故为空。
 */
const DISPATCH_STATES: Record<HostId, string[]> = {
  openclaw: ["ready"],
  hermes: ["ready"],
  dsh: [],
};

/**
 * 反向表：宿主原生状态 → 规范状态。由 STATUS_TABLE 反演（同一原生值被多个规范态占用时按
 * CANONICAL_ORDER 先到先得），再用 RAW_ALIASES 填空——正向表是唯一真源，别名不得覆盖反演结果。
 */
function buildReverseTable(): Record<HostId, Record<string, CanonicalStatus>> {
  const table: Record<HostId, Record<string, CanonicalStatus>> = { openclaw: {}, hermes: {}, dsh: {} };
  for (const hostId of HOST_IDS) {
    const forward = STATUS_TABLE[hostId];
    const reverse = table[hostId];
    for (const status of CANONICAL_ORDER) {
      const raw = forward[status];
      if (reverse[raw] === undefined) reverse[raw] = status;
    }
    for (const [raw, status] of Object.entries(RAW_ALIASES[hostId] ?? {})) {
      if (reverse[raw] === undefined) reverse[raw] = status;
    }
  }
  return table;
}

const REVERSE_TABLE = buildReverseTable();

/**
 * 宿主原生状态 → 规范状态。
 * 未知原生状态（宿主新增列、拼写变动、空串）**不抛异常**，一律回退到 "todo" 并保持可预测；
 * 回退只发生在返回值上，原始值不会被改写——CardView.rawStatus 始终原样保留。
 */
export function toCanonical(hostId: HostId, rawStatus: string): CanonicalStatus {
  return REVERSE_TABLE[hostId]?.[rawStatus] ?? "todo";
}

/**
 * 规范状态 → 宿主原生状态。
 * 未知规范状态同样回退到 "todo"（与 toCanonical 同一默认方向），不抛异常。
 */
export function fromCanonical(hostId: HostId, status: CanonicalStatus): string {
  return STATUS_TABLE[hostId]?.[status] ?? "todo";
}

/**
 * 该规范态在该宿主上翻译后是否落进**自动派发态**——文件头部硬规矩的可执行形式。
 * 由 fromCanonical 推导，故与正向表永不漂移：只有 openclaw / hermes 的 ready 为 true，
 * DSH 无派发态恒为 false。上层执行 / 派发前必须显式查询本函数，而不是读注释约定。
 */
export function isDispatchable(hostId: HostId, status: CanonicalStatus): boolean {
  return (DISPATCH_STATES[hostId] ?? []).includes(fromCanonical(hostId, status));
}
