// 宿主能力契约：许愿池要跑起来，宿主只需提供这三件事。
// 三者都刻意做成同步——本项目底层一律是 execFileSync / DatabaseSync / readFileSync。
// 设计依据是三个宿主上实测到的子命令，不是推测：
//   OpenClaw: openclaw cron add|list|remove / openclaw workboard create|list|move
//   Hermes:   hermes cron ...          / hermes kanban ...        / hermes send
//   DSH:      宿主自带 taskBoard 能力（列 backlog|todo|running|done|failed）
import type { Wish } from "../types.ts";

export type HostId = "openclaw" | "dsh" | "hermes";

// ── 调度器：宿主如何按 cron 定期唤起 agent ──
export interface SchedulerSpec {
  id: string;
  cron: string;
  message: string;
  timeZone: string;
}

export interface SchedulerAdapter {
  readonly host: HostId;
  // 装好定时任务。线上实测：装 skill 与接定时任务是两件事，
  // 定时任务的载荷里必须写死 skill 的绝对路径，否则不会生效。
  ensure(spec: SchedulerSpec): void;
  list(): SchedulerSpec[];
  remove(id: string): void;
}

// ── 看板：纯展示层 ──
// 线上流程第 3.5 步明令禁止用看板派发任务（看板卡只作为状态展示），
// 所以这里没有 dispatch，只有一个默认关闭的开关。
export interface BoardCard {
  id: string;
  title: string;
  status: string;
}

export interface BoardAdapter {
  readonly host: HostId;
  // display = 只镜像状态（线上行为，默认）；dispatch = 允许看板卡反过来驱动执行（线上禁止）。
  readonly mode: "display" | "dispatch";
  upsert(wish: Wish): string;
  move(cardId: string, status: string): void;
  list(): BoardCard[];
}

// ── 通知：投递与回执 ──
export interface NotifyAdapter {
  readonly host: HostId;
  notify(target: string, markdown: string): boolean;
}

export interface HostAdapters {
  id: HostId;
  scheduler: SchedulerAdapter;
  board: BoardAdapter;
  notify: NotifyAdapter;
}
