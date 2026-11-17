import type { HostAdapters, HostId, SchedulerSpec } from "./hosts/types.ts";
import type { ScheduleConfig } from "./config.ts";

// 线上实测：三个定时任务跑在 Asia/Shanghai
export const DEFAULT_TIME_ZONE = "Asia/Shanghai";

// 声明键前缀。定时任务的 id 就是幂等键：装了两次也只应该存在一条。
export const INSTALL_DECLARATION_PREFIX = "wishing-well:";

// failed = ensure 返回 false 的那些 spec.id，按传入顺序排列。
export interface InstallReport { host: HostId; ensured: string[]; failed: string[]; }

// 技能文件绝对路径必须写进 message 原文，只靠宿主配置不会生效（线上实测）。
export function scheduleSpecs(schedule: ScheduleConfig, skillPath: string): SchedulerSpec[] {
  return [
    {
      id: INSTALL_DECLARATION_PREFIX + "day",
      cron: schedule.dayCron,
      message: "运行许愿池白天巡检：先读技能文件 " + skillPath + "，按其中「一轮巡检」的步骤执行一轮，然后把结果回复给需求方。",
      timeZone: DEFAULT_TIME_ZONE,
    },
    {
      id: INSTALL_DECLARATION_PREFIX + "night",
      cron: schedule.nightCron,
      message: "运行许愿池夜间巡检：先读技能文件 " + skillPath + "，按其中「一轮巡检」的步骤执行一轮，然后把结果回复给需求方。",
      timeZone: DEFAULT_TIME_ZONE,
    },
    {
      id: INSTALL_DECLARATION_PREFIX + "remind",
      cron: schedule.remindCron,
      message: "运行许愿池验收提醒：先读技能文件 " + skillPath + "，检查处于待验收状态的需求，对超过约定时间的需求方发出验收提醒。",
      timeZone: DEFAULT_TIME_ZONE,
    },
  ];
}

// 只经 scheduler 落地：board 与 notify 一律不碰，幂等由 spec.id 保证。
export function installSchedules(adapters: HostAdapters, specs: SchedulerSpec[]): InstallReport {
  const ensured: string[] = [];
  const failed: string[] = [];
  for (const spec of specs) {
    // ensure 返回 false 就是「没装上」（宿主 CLI 缺失或报错），必须记账，不许当成装好了。
    if (adapters.scheduler.ensure(spec)) {
      ensured.push(spec.id);
    } else {
      failed.push(spec.id);
    }
  }
  return { host: adapters.id, ensured: ensured, failed: failed };
}
