#!/usr/bin/env node
// src/cli.ts —— 命令行入口（薄壳）：解析参数、拼装依赖、转调已有模块
import { copyFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfig, loadConfig, saveConfig } from "./config.ts";
import { configPath, ensureDataDir, resolveDataDir } from "./store/paths.ts";
import { openStore } from "./store/store.ts";
import { migrate, targetVersion } from "./store/migrator.ts";
import { loadLocalWishes, runPipeline } from "./pipeline.ts";
import { bindHosts } from "./hosts/registry.ts";
import { installSchedules, scheduleSpecs } from "./install.ts";

export interface ParsedCommand {
  name: "help" | "init" | "install" | "status" | "tick" | "upgrade";
  dryRun: boolean;
  // 首参是个不认识的裸词时记下它。
  // 为什么要单独记：cron 载荷里把 tick 写成 tik，若照样回落到 help 并返回 0，
  // 这条定时任务会永远静默成功、什么都不做，且没有任何迹象。
  unknown?: string;
}

// 解析 argv：首参恰为已知子命令才算命中。
// 「无参数」「- 开头的 flag」「help」都算明确要看帮助，正常退出；
// 只有不认识的裸词才记进 unknown，由 main 用非零码退出。
export function parseArgv(argv: string[]): ParsedCommand {
  const first = argv[0];
  const dryRun = argv.indexOf("--dry-run") >= 0;
  if (first === "init" || first === "install" || first === "status" || first === "tick" || first === "upgrade") {
    return { name: first, dryRun: dryRun };
  }
  if (first === undefined || first.startsWith("-") || first === "help") {
    return { name: "help", dryRun: dryRun };
  }
  return { name: "help", dryRun: dryRun, unknown: first };
}

export interface CliDeps {
  out(line: string): void;
  err(line: string): void;
  now(): string;
  dataDir: string;
}

export function main(argv: string[], deps: CliDeps): number {
  const parsed = parseArgv(argv);

  // help：打印用法。打错了的裸词要用非零码退出，别让拼错的 cron 载荷静默成功。
  if (parsed.name === "help") {
    if (parsed.unknown !== undefined) {
      deps.err("未知子命令：" + parsed.unknown);
    }
    deps.out("用法：wishing-well <子命令> [--dry-run]");
    deps.out("");
    deps.out("子命令：");
    deps.out("  init     初始化数据目录，并写入默认配置（已存在则保持不变）");
    deps.out("  install  安装技能文件与定时任务（装到各宿主的技能目录）");
    deps.out("  status   查看本地需求状态统计与目标 schema 版本");
    deps.out("  tick     执行一次巡检");
    deps.out("  upgrade  升级本地数据库 schema 到目标版本");
    deps.out("");
    deps.out("选项：");
    deps.out("  --dry-run  仅巡检不写回（对 tick 生效）；install 下只打印计划、不写任何东西");
    deps.out("  --help     显示本帮助");
    return parsed.unknown === undefined ? 0 : 2;
  }

  // init：已有配置文件则一个字节都不改
  if (parsed.name === "init") {
    ensureDataDir(deps.dataDir);
    const cfgPath = configPath(deps.dataDir);
    if (existsSync(cfgPath)) {
      deps.out("配置已存在，保持不变：" + cfgPath);
    } else {
      saveConfig(deps.dataDir, defaultConfig(deps.dataDir));
      deps.out("已写入默认配置：" + cfgPath);
    }
    deps.out("数据目录：" + deps.dataDir);
    deps.out("提示：还要跑 wishing-well install 才会真正装上定时任务");
    return 0;
  }

  // install：把技能文件拷到各宿主技能目录，并把三个定时任务真的装上。
  // 为什么是独立动词而不是塞进 init：init 只写配置、装零个任务，
  // 用户敲完 init 拿到的是一台永远不会被唤醒的 agent，这中间缺的就是本分支。
  if (parsed.name === "install") {
    const cfgPath = configPath(deps.dataDir);
    const cfgExists = existsSync(cfgPath);
    // 纯读：配置不存在时在内存里用默认配置，绝不写盘 ——
    // 校验与真装共用这一份 cfg：两条路径读到的必须是同一份配置，否则 dry-run 说的和真跑做的不是一回事。
    const cfg = cfgExists ? loadConfig(deps.dataDir) : defaultConfig(deps.dataDir);

    // 前置校验一律硬失败：装不上的东西宁可现在报错，也不要装完再静默地什么都不做。
    if (cfg.hosts.length === 0) {
      deps.err("安装失败：配置里 hosts 为空，没有可以安装定时任务的宿主");
      deps.err("请先在 config.json 里填入 hosts（可用值：openclaw / hermes / dsh）");
      return 1;
    }
    // 通知目标为空也是硬失败：一个通知不出去的许愿池等于没装 ——
    // 宁可现在报错，也不要装好三个任务然后每一轮都静默地回复给空气。
    if (cfg.hosts.includes("openclaw") && cfg.hostOptions.openclaw.channel === "") {
      deps.err("安装失败：openclaw 的 hostOptions.openclaw.channel 还是空的");
      deps.err("没有通知目标，装上的定时任务跑完也找不到人 —— 请先填上飞书会话目标");
      deps.err("配置文件：" + cfgPath);
      return 1;
    }

    const home = homedir();
    // 技能模板源路径用本文件的真实路径反推：开发态是 src/cli.ts、装机后是 dist/cli.js，
    // 往上找都落到 <包>/templates/；不能用 process.cwd()（取决于用户在哪敲命令）。
    const skillSrc = join(dirname(fileURLToPath(import.meta.url)), "..", "templates", "wishing-well", "SKILL.md");
    // 技能模板缺失同样是纯读：真跑会失败，所以 dry-run 也必须在这里失败。
    if (!existsSync(skillSrc)) {
      deps.err("安装失败：找不到技能模板 " + skillSrc);
      return 1;
    }

    const bindings = bindHosts(cfg, home);

    // dry-run：所有校验都过了才走到这里，只打印、零写操作。
    if (parsed.dryRun) {
      deps.out("[dry-run] 校验通过，真装会照下面进行（本次不写入任何文件、不安装任何定时任务）");
      if (!cfgExists) {
        deps.out("[dry-run] 配置还不存在，真装时会先写入默认配置：" + cfgPath);
      }
      deps.out("数据目录：" + deps.dataDir);
      for (const binding of bindings) {
        if (binding.unsupportedReason !== undefined) {
          deps.out("[dry-run] 跳过 " + binding.host + "：" + binding.unsupportedReason);
        }
        if (binding.skillFile === undefined) {
          deps.out("[dry-run] 宿主 " + binding.host + " 没有技能目录，技能文件不会安装");
        } else {
          deps.out("[dry-run] 宿主 " + binding.host + " 技能将安装到 " + binding.skillFile);
        }
        // 跳过的宿主不会装任何任务，就不再列任务 id —— 列了是假话。
        if (binding.unsupportedReason !== undefined) {
          continue;
        }
        const ids: string[] = [];
        for (const spec of scheduleSpecs(cfg.schedule, skillSrc)) {
          ids.push(spec.id);
        }
        deps.out("[dry-run] 宿主 " + binding.host + " 将安装的任务：" + ids.join(","));
      }
      return 0;
    }

    // 真装：dry-run 已经提前返回，走到这里就一定真的写盘。cfg 沿用前面校验过的那一份，不再重新读。
    ensureDataDir(deps.dataDir);
    if (!cfgExists) {
      saveConfig(deps.dataDir, cfg);
      deps.out("已写入默认配置：" + cfgPath);
    }

    // 真装：先让技能文件落地，再把它的绝对路径传给 scheduleSpecs ——
    // 绝对路径必须写死在定时任务的 message 原文里，只靠宿主配置不生效（线上实测）。
    let failedTotal = 0;
    for (const binding of bindings) {
      if (binding.unsupportedReason !== undefined) {
        deps.out("跳过 " + binding.host + "：" + binding.unsupportedReason);
        // 该宿主什么都没装，必须反映在退出码上。
        failedTotal = failedTotal + 1;
        continue;
      }
      if (binding.adapters === undefined || binding.skillFile === undefined) {
        deps.err("宿主 " + binding.host + " 缺少适配器或技能路径，跳过");
        failedTotal = failedTotal + 1;
        continue;
      }
      mkdirSync(dirname(binding.skillFile), { recursive: true });
      copyFileSync(skillSrc, binding.skillFile);
      deps.out("已安装技能：" + binding.skillFile);
      const report = installSchedules(binding.adapters, scheduleSpecs(cfg.schedule, binding.skillFile));
      deps.out("宿主 " + report.host + " 已装任务：" + (report.ensured.length === 0 ? "无" : report.ensured.join(",")));
      if (report.failed.length > 0) {
        deps.err("宿主 " + report.host + " 安装失败的任务：" + report.failed.join(","));
        deps.err("多半是宿主命令行不可用（没装、不在 PATH、或报错）—— 这些任务现在不会跑");
        failedTotal = failedTotal + report.failed.length;
      }
    }
    // 一条都不静默吞掉：装了 0 个任务也算失败。
    return failedTotal === 0 ? 0 : 1;
  }

  // status：按 state 计数，状态名排序后逐行输出
  if (parsed.name === "status") {
    const wishes = loadLocalWishes(deps.dataDir);
    const counter = new Map<string, number>();
    for (const wish of wishes) {
      const seen = counter.get(wish.state);
      counter.set(wish.state, seen === undefined ? 1 : seen + 1);
    }
    deps.out("数据目录：" + deps.dataDir);
    deps.out("本地需求总数：" + wishes.length);
    const states: string[] = [];
    counter.forEach((_count: number, state: string): void => {
      states.push(state);
    });
    states.sort();
    for (const state of states) {
      const count = counter.get(state);
      deps.out("  " + state + " " + (count === undefined ? 0 : count));
    }
    deps.out("目标 schema 版本：" + targetVersion());
    return 0;
  }

  // tick：跑一次巡检；报告缺失或失败都算失败
  if (parsed.name === "tick") {
    const cfg = loadConfig(deps.dataDir);
    const result = runPipeline(cfg, deps.now(), parsed.dryRun);
    if (!result.ok) {
      deps.err("巡检失败：" + (result.error ?? "未知错误"));
      return 1;
    }
    const report = result.report;
    if (report === undefined) {
      deps.err("巡检失败：没有拿到报告");
      return 1;
    }
    deps.out("拉取：" + report.pulled);
    deps.out("关闭：" + (report.closed.length === 0 ? "无" : report.closed.join(",")));
    deps.out("待判断：" + report.judgment.length);
    for (const note of report.notes) {
      deps.out("说明：" + note);
    }
    for (const message of report.errors) {
      deps.err("错误：" + message);
    }
    return report.ok ? 0 : 1;
  }

  // upgrade：迁移 schema，store 必须关闭
  ensureDataDir(deps.dataDir);
  const store = openStore(deps.dataDir);
  try {
    const migrated = migrate(store);
    deps.out("schema " + migrated.from + " -> " + migrated.to + "，应用了 " + migrated.applied.length + " 个迁移");
  } finally {
    store.close();
  }
  return 0;
}

// 直接执行守卫：仅在以本文件为入口时运行 main。
// npm 装出来的 .bin/wishing-well 是符号链接，argv[1] 拿到的是链接路径而 import.meta.url 是已解析的真实路径，
// 所以必须比 realpath——直接比字符串会让命令行静默地什么都不做（实测：装完敲 status 无输出且返回 0）。
const entry = process.argv[1];
if (entry !== undefined && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2), { out: (l: string): void => { console.log(l); }, err: (l: string): void => { console.error(l); }, now: (): string => new Date().toISOString(), dataDir: resolveDataDir() }));
}
