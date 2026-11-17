// 配置：一个 JSON 文件描述「数据放哪、接哪个飞书表、跑在哪些宿主、按什么节奏巡检」

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { configPath, ensureDataDir } from "./store/paths.ts";

export interface FeishuConfig {
  baseToken: string;
  tableId: string;
  formToken?: string;
  cliBin?: string;
  cliHome?: string;
  cliWorkdir?: string;
}

export interface ScheduleConfig {
  dayCron: string;
  nightCron: string;
  remindCron: string;
}

export interface WellConfig {
  version: string;
  dataDir: string;
  feishu?: FeishuConfig;
  hosts: string[];
  boardMode: "display" | "dispatch";
  schedule: ScheduleConfig;
}

// 默认值来自线上运行的 cron 实测：白天每 30 分巡检、夜间四个整点、中午 12 点验收提醒
export const DEFAULT_SCHEDULE: ScheduleConfig = {
  dayCron: "*/30 9-21 * * *",
  nightCron: "0 22,1,4,7 * * *",
  remindCron: "0 12 * * *",
};

export function defaultConfig(dataDir: string): WellConfig {
  return {
    version: "1.0.0",
    dataDir: dataDir,
    hosts: ["openclaw"],
    boardMode: "display",
    schedule: { ...DEFAULT_SCHEDULE },
  };
}

// 类型谓词：typeof 只能把值收窄到 object，这里进一步收窄到「非 null、非数组的普通对象」
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pickString(source: Record<string, unknown>, key: string, fallback: string): string {
  const v = source[key];
  return typeof v === "string" ? v : fallback;
}

function pickOptionalString(source: Record<string, unknown>, key: string): string | undefined {
  const v = source[key];
  return typeof v === "string" ? v : undefined;
}

export function loadConfig(dataDir: string): WellConfig {
  const def = defaultConfig(dataDir);
  const file = configPath(dataDir);
  if (!existsSync(file)) return def;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error("配置文件不是合法 JSON：" + file + " —— " + message);
  }
  if (!isRecord(parsed)) return def;
  const source = parsed;

  const hostsRaw = source["hosts"];
  const hosts = Array.isArray(hostsRaw)
    ? hostsRaw.filter((x): x is string => typeof x === "string")
    : def.hosts;

  let schedule: ScheduleConfig = def.schedule;
  const schedRaw = source["schedule"];
  if (isRecord(schedRaw)) {
    const s = schedRaw;
    schedule = {
      dayCron: pickString(s, "dayCron", def.schedule.dayCron),
      nightCron: pickString(s, "nightCron", def.schedule.nightCron),
      remindCron: pickString(s, "remindCron", def.schedule.remindCron),
    };
  }

  let feishu: FeishuConfig | undefined = undefined;
  const feishuRaw = source["feishu"];
  if (isRecord(feishuRaw)) {
    const f = feishuRaw;
    const baseToken = f["baseToken"];
    const tableId = f["tableId"];
    if (typeof baseToken === "string" && typeof tableId === "string") {
      const built: FeishuConfig = { baseToken: baseToken, tableId: tableId };
      const formToken = pickOptionalString(f, "formToken");
      if (formToken !== undefined) built.formToken = formToken;
      const cliBin = pickOptionalString(f, "cliBin");
      if (cliBin !== undefined) built.cliBin = cliBin;
      const cliHome = pickOptionalString(f, "cliHome");
      if (cliHome !== undefined) built.cliHome = cliHome;
      const cliWorkdir = pickOptionalString(f, "cliWorkdir");
      if (cliWorkdir !== undefined) built.cliWorkdir = cliWorkdir;
      feishu = built;
    }
  }

  const boardModeRaw = source["boardMode"];
  const boardMode = boardModeRaw === "dispatch" ? "dispatch" : "display";

  return {
    version: pickString(source, "version", def.version),
    dataDir: dataDir,
    feishu: feishu,
    hosts: hosts,
    boardMode: boardMode,
    schedule: schedule,
  };
}

export function saveConfig(dataDir: string, cfg: WellConfig): void {
  ensureDataDir(dataDir);
  writeFileSync(configPath(dataDir), JSON.stringify(cfg, null, 2) + "\n", "utf8");
}
