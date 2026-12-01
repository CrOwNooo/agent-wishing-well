// 宿主能力契约：许愿池要跑起来，宿主只需提供这三件事。
// 三者都刻意做成同步——本项目底层一律是 execFileSync / DatabaseSync / readFileSync。
// 设计依据是三个宿主上实测到的子命令，不是推测：
//   OpenClaw: openclaw cron add|list|remove / openclaw workboard create|list|move
//   Hermes:   hermes cron ...          / hermes kanban ...        / hermes send
//   DSH:      没有全局 cron —— 它的排程挂在单张卡上（task_board_schedule 需要 taskId），
//            也没有命令行 board 子命令，任务板只在会话内以 task_board_* 工具暴露
import type { Wish } from "../types.ts";

export type HostId = "openclaw" | "dsh" | "hermes";

// ── 调度器：宿主如何按 cron 定期唤起 agent ──

// 定时任务跑完，结果要不要由宿主再转发一次。
// 为什么必须显式声明：许愿池的两条载体自己用 lark-cli 发通知（发给需求方本人），
// 宿主的「announce」转发是第二条链路 —— 它会因为找不到投递目标而每轮报 blocked，
// 更糟的是可能把内部 prompt 的收尾文本漏到别的会话里。默认必须是 none。
export type SchedulerDelivery =
  | { mode: "none" }
  | { mode: "announce"; channel: string; to?: string };

export interface SchedulerSpec {
  id: string;
  // 人类可读的任务名。缺席时用 id —— 但 id 是声明键（wishing-well:intake），
  // 直接当名字显示会让人以为任务是「坏掉的」，所以 install 侧都给一个中文名。
  name?: string;
  cron: string;
  message: string;
  timeZone: string;
  // 缺席等价于 { mode: "none" }：不声明就是不转发。
  delivery?: SchedulerDelivery;
}

export interface SchedulerAdapter {
  readonly host: HostId;
  // 装好定时任务。线上实测：装 skill 与接定时任务是两件事，
  // 定时任务的载荷里必须写死 skill 的绝对路径，否则不会生效。
  // 返回是否真的装上了。宿主 CLI 缺失或报错时会是 false —— 调用方必须检查，
  // 扔掉这个布尔值就会把「没装上」报成「装好了」。装上没装上属于用户的判断，不该被吞。
  ensure(spec: SchedulerSpec): boolean;
  // list() 的真实边界（三个宿主实测出来的，不是设计意图）：
  // 只有 id 是各宿主都保证可靠的非空值 —— OpenClaw 用 declarationKey，Hermes 用 --name。
  // cron / message / timeZone 都是尽力而为：Hermes 的 cron list 根本不打印消息内容，
  // 所以拿不到时必须是空串，调用方不许假设它们非空。
  list(): SchedulerSpec[];
  // 这里的 id 指的是上面那个稳定 id，**不是宿主的任务句柄**。
  // OpenClaw 的 cron remove 要的是 Job id（形如 UUID），Hermes 的 cron remove 要的是它自己的 job id，
  // 两者都和稳定 id 不是一回事；宿主句柄由各适配器自己在内部解析。
  // 返回是否真的删掉了。宿主 CLI 缺失或报错时会是 false —— 调用方必须检查，
  // 扔掉这个布尔值就会把「没删掉」报成「删好了」。
  remove(id: string): boolean;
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
  // 返回是否真的把卡片移到了目标状态。宿主 CLI 缺失或报错时会是 false —— 调用方必须检查，
  // 扔掉这个布尔值就会把「没移动」报成「移动好了」。
  move(cardId: string, status: string): boolean;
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
