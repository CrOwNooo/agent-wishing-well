/**
 * 宿主注册表：把配置里的 hosts / hostOptions 接上真正的适配器。
 *
 * 为什么存在：config.ts 声明了 hosts 与 hostOptions，但 makeOpenClawAdapters 与
 * makeHermesAdapters 全仓库零调用点——配置写了等于没接上。本模块就是那根缺失的线：
 * WellConfig -> HostBinding（适配器 + 展开 ~ 后的技能目录 + SKILL.md 绝对路径）。技能
 * 目录只用于展开成绝对路径（定时任务 message 里必须写绝对路径）；拷 SKILL.md 是安装器的活。
 * dsh 为什么没有适配器：DSH 只有会话内的 task_board_* 工具，没有 CLI 看板面，也没有全局
 * cron（按卡调度）。dsh.ts 因此只有 schedulerUnsupportedReason()，没有 makeDshAdapters。
 * 这不是缺陷、不是待办，是事实：如实回传原因，不伪造适配器。
 * 纯函数：零 I/O、零进程、零 fs；home 由参数传入，连 homedir() 都不需要调。
 */

import { makeOpenClawAdapters } from "./openclaw.ts";
import { makeHermesAdapters } from "./hermes.ts";
import { schedulerUnsupportedReason } from "./dsh.ts";
import type { HermesOptions } from "./hermes.ts";
import type { HostAdapters, HostId } from "./types.ts";
import type { WellConfig } from "../config.ts";

/** 一个宿主在本次装机里的绑定。 */
export interface HostBinding {
  host: HostId;
  /** 已展开 ~ 的技能目录与 SKILL.md 绝对路径；dsh 不设这两个键。 */
  skillsDir?: string;
  skillFile?: string;
  /** dsh 不设这个键。 */
  adapters?: HostAdapters;
  /** 只有 dsh 会设。 */
  unsupportedReason?: string;
}

/** 展开 ~ 前缀：只有 "~" 与 "~/" 会被展开，~foo 这类保持原样。 */
export function expandHome(p: string, home: string): string {
  if (p === "~") {
    return home;
  }
  if (p.startsWith("~/")) {
    return home + p.slice(1);
  }
  return p;
}

/** 单个宿主名映射成绑定；不认识的宿主名（含拼错的）返回 undefined，由调用方报错。 */
export function bindHost(cfg: WellConfig, host: string, home: string): HostBinding | undefined {
  if (host === "openclaw") {
    const ho = cfg.hostOptions.openclaw;
    const skillsDir = expandHome(ho.skillsDir, home);
    return {
      host: "openclaw",
      skillsDir,
      skillFile: skillsDir + "/wishing-well/SKILL.md",
      adapters: makeOpenClawAdapters(ho.agentId, ho.session, ho.channel, cfg.boardMode, ho.bin),
    };
  }
  if (host === "hermes") {
    const ho = cfg.hostOptions.hermes;
    const skillsDir = expandHome(ho.skillsDir, home);
    // 两层 home：参数 home 是宿主 HOME，ho.home 是 HERMES_HOME（默认 "~/.hermes"），都要展开。
    const opts: HermesOptions = { home: expandHome(ho.home, home), bin: ho.bin };
    if (ho.board !== undefined) {
      // 有条件才赋值：不把 board: undefined 放进对象，与 config.ts 里 feishu 那段一致。
      opts.board = ho.board;
    }
    return {
      host: "hermes",
      skillsDir,
      skillFile: skillsDir + "/wishing-well/SKILL.md",
      adapters: makeHermesAdapters(opts),
    };
  }
  if (host === "dsh") {
    // dsh 无 HostAdapters：只有会话内 task_board_*，无 CLI 看板面、无全局 cron。
    return { host: "dsh", unsupportedReason: schedulerUnsupportedReason() };
  }
  return undefined;
}

/** 按 cfg.hosts 的顺序逐个绑定，丢掉不认识的宿主名；同名出现两次就返回两个（不去重）。 */
export function bindHosts(cfg: WellConfig, home: string): HostBinding[] {
  const out: HostBinding[] = [];
  for (const host of cfg.hosts) {
    const binding = bindHost(cfg, host, home);
    if (binding !== undefined) {
      out.push(binding);
    }
  }
  return out;
}

/** cfg.hosts 里绑定不了的宿主名，按原顺序返回；调用方据此报错而不是静默跳过。 */
export function unknownHosts(cfg: WellConfig): string[] {
  // 这里只判定能不能绑定，返回值被丢弃，home 传空串不影响判定。
  return cfg.hosts.filter((host) => bindHost(cfg, host, "") === undefined);
}
