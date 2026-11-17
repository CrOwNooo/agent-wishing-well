#!/usr/bin/env node
// src/cli.ts —— 命令行入口（薄壳）：解析参数、拼装依赖、转调已有模块
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defaultConfig, loadConfig, saveConfig } from "./config.ts";
import { configPath, ensureDataDir, resolveDataDir } from "./store/paths.ts";
import { openStore } from "./store/store.ts";
import { migrate, targetVersion } from "./store/migrator.ts";
import { loadLocalWishes, runPipeline } from "./pipeline.ts";

export interface ParsedCommand {
  name: "help" | "init" | "status" | "tick" | "upgrade";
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
  if (first === "init" || first === "status" || first === "tick" || first === "upgrade") {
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
    deps.out("  status   查看本地需求状态统计与目标 schema 版本");
    deps.out("  tick     执行一次巡检");
    deps.out("  upgrade  升级本地数据库 schema 到目标版本");
    deps.out("");
    deps.out("选项：");
    deps.out("  --dry-run  仅巡检不写回（对 tick 生效）");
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
    return 0;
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
