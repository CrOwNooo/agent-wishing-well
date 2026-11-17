// Hermes 宿主适配器：把许愿池需要的三件宿主能力接到 hermes CLI 上。
// 本模块按 Hermes 源码静读实现，未在真机执行验证；argv 构造与 stdout 解析
// 全部下沉到 hermes-cron.ts / hermes-kanban.ts 两个纯函数模块，这里只做编排。
import type { Wish } from "../types.ts";
import { cronCreateArgs, jobIdOf, parseCronList, runHermes } from "./hermes-cron.ts";
import { kanbanCreateArgs, kanbanMoveArgs, parseKanbanList, parseCardId, sendArgs } from "./hermes-kanban.ts";
import type { BoardAdapter, BoardCard, HostAdapters, NotifyAdapter, SchedulerAdapter, SchedulerSpec } from "./types.ts";

export interface HermesOptions {
  home: string;         // HERMES_HOME
  bin: string;          // hermes 可执行文件路径
  board?: string;       // 可选：看板名
}

// --board 是 kanban 的父级 flag，必须排在动词前面（kanban_parser.py:470-474）：
// "kanban create --board x" 不认，"kanban --board x create" 才认；
// cron 的动词不吃这个 flag，所以只给看板相关 argv 加。
export function withBoard(opts: HermesOptions, args: string[]): string[] {
  const board = opts.board ?? "";
  if (board === "") {
    return args;
  }
  return ["--board", board, ...args];
}

export function makeHermesAdapters(opts: HermesOptions): HostAdapters {
  const home = opts.home;
  const bin = opts.bin;

  // 必须带 --all：Hermes 默认把 disabled 的任务过滤掉（cron.py:181-186），
  // 不带就会漏掉许愿池自己装过的任务。
  const listJobs = (): SchedulerSpec[] => {
    const r = runHermes(["cron", "list", "--all"], home, bin);
    if (!r.ok) {
      return [];
    }
    return parseCronList(r.stdout);
  };

  // Hermes 的 cron 没有任何幂等键：ensure 只能先查再建，自己保证幂等。
  const scheduler: SchedulerAdapter = {
    host: "hermes",
    list: listJobs,
    ensure(spec: SchedulerSpec): boolean {
      if (listJobs().some((s) => s.id === spec.id)) {
        // 任务已经在里面了：ensure 的语义是「保证它在」，它就在，算装上。
        return true;
      }
      // 返回值就是这个任务这一轮有没有真装上；失败不吞，交给调用方决定。
      return runHermes(cronCreateArgs(spec), home, bin).ok;
    },
    remove(id: string): boolean {
      const r = runHermes(["cron", "list", "--all"], home, bin);
      if (!r.ok) {
        // 连列表都没拿到，无从判断删没删掉，只能报「没删掉」。
        return false;
      }
      // 我们的稳定标识落在 --name 上，而 cron remove 要的是 job id，
      // 所以不能把 id 直接传进去，得先换出真 job id。
      const jid = jobIdOf(r.stdout, id);
      if (jid === undefined) {
        // 列表里找不到这个 id：这一轮什么也没删掉，返回 false。
        return false;
      }
      // 返回值就是这个 job 这一轮有没有真删掉；失败不吞。
      return runHermes(["cron", "remove", jid], home, bin).ok;
    },
  };

  // 看板只做状态展示，从不借它派发任务（见 types.ts 的 mode 注释）。
  const board: BoardAdapter = {
    host: "hermes",
    mode: "display",
    upsert(wish: Wish): string {
      const args = kanbanCreateArgs(wish.title, "wishing-well:" + wish.id);
      const r = runHermes(withBoard(opts, args), home, bin);
      return parseCardId(r.stdout);
    },
    move(cardId: string, status: string): boolean {
      const args = kanbanMoveArgs(cardId, status);
      if (args === undefined) {
        // undefined = 这个目标列 Hermes 走不通，牌一动没动；false 的含义就是
        //「没移动」，不能因为走不通就把它报成移动成功。
        return false;
      }
      // 返回值就是这张牌这一轮有没有真移动；失败不吞。
      return runHermes(withBoard(opts, args), home, bin).ok;
    },
    list(): BoardCard[] {
      const r = runHermes(withBoard(opts, ["kanban", "list", "--json"]), home, bin);
      if (!r.ok) {
        return [];
      }
      return parseKanbanList(r.stdout);
    },
  };

  const notify: NotifyAdapter = {
    host: "hermes",
    notify(target: string, markdown: string): boolean {
      // 已知损耗：Hermes 的 send 没有 markdown 开关，传出去的 markdown 会以
      // 纯文本落地。这是宿主能力所限，不是 bug，别自行加转换。
      return runHermes(sendArgs(target, markdown), home, bin).ok;
    },
  };

  // opts.board 只在看板相关 argv 上生效。投递目标不在构造参数里配：
  // NotifyAdapter 的契约是 notify(target, markdown)，target 永远由调用方给
  //（线上就是需求方的 open_id）；适配器不该再存一个没人读的默认值。
  return { id: "hermes", scheduler, board, notify };
}
