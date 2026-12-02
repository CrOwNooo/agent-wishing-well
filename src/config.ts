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
  selfOpenId?: string; // 你自己的 open_id：捞消息时用它排除自己发的；留空则不过滤
  // 我们自己的应用 id（cli_…）。交付核对靠它把「我们发的」与「别的机器人发的」区分开：
  // 系统推送/别的 agent 的播报同样是 sender_type=app，只看类型会把它们当成我们的交付。
  // 留空时 delivered 会现场问一次 `lark-cli auth status`（进程内缓存）；连那个也拿不到才退化成
  // 「任意 app 都算」—— 那是旧行为，能跑但不准，所以新装环境建议显式填上。
  selfAppId?: string;
}

export interface ScheduleConfig {
  dayCron: string;
  nightCron: string;
  remindCron: string;
  // 聊天口巡检的节奏。它必须与 watch.ts 的 WATCH_DEFAULTS.sliceMinutes 相等：
  // 冷会话按分钟分片轮扫，一轮只扫一片，步长不等于间隔就会跳过整片会话（静默漏单）。
  intakeCron: string;
  // 干活载体的节奏。与 intakeCron 各跑各的：监控必须快（只收需求），干活可以跑很久
  // （做一条真实需求常常 20 分钟以上），拆开才不会让长活把监控堵死。
  workerCron: string;
}

export interface OpenClawHostConfig {
  agentId: string; // 被定时任务唤醒的 agent，线上实测是 "main"
  session: string; // 会话模式，线上实测是 "isolated"（每轮独立会话，不污染主会话上下文）
  channel: string; // 通知发到哪（message send 的目标）。默认空串，空串表示还没配
  skillsDir: string; // 技能安装根目录，线上实测是 ~/.openclaw/workspace/skills（扁平结构：一层目录一个 SKILL.md）
  bin: string; // openclaw 可执行文件路径；默认 "openclaw"（从 PATH 找）。指向绝对路径可避免改 PATH
  // 收口任务（每日中午那条）的最终一行摘要投到哪，形如 "chat:oc_…"。
  // 为什么单独一项：收口是唯一「自己发完通知、还值得再播一条摘要」的任务
  // （线上就是投「小王虾播报」群）。留空 = 不播（delivery none）。
  // 监控/干活两条永远 none —— 它们的通知由载体自己用 lark-cli 发给需求方本人。
  deliveryTarget?: string;
}

export interface HermesHostConfig {
  home: string; // HERMES_HOME，默认 "~/.hermes"
  bin: string; // hermes 可执行文件，默认 "hermes"
  board?: string; // 可选：看板名；没有就不传 --board
  skillsDir: string; // 技能安装根目录，线上实测是 ~/.hermes/skills（分类目录结构）
}

export interface WellConfig {
  version: string;
  dataDir: string;
  feishu?: FeishuConfig;
  hosts: string[];
  boardMode: "display" | "dispatch";
  schedule: ScheduleConfig;
  hostOptions: { openclaw: OpenClawHostConfig; hermes: HermesHostConfig };
}

// 默认值来自线上运行的 cron 实测：白天每 30 分巡检、夜间四个整点、中午 12 点验收提醒
// 空串 = 这条不装（见 install.ts scheduleSpecs）。默认装三条：
// 5 分钟聊天口监控（只收需求、只派发）+ 5 分钟干活（取池子里的活干）+ 每日验收提醒；
// 整表巡检（day/night）要自己填回 cron 表达式。
export const DEFAULT_SCHEDULE: ScheduleConfig = {
  dayCron: "",
  nightCron: "",
  remindCron: "0 12 * * *",
  intakeCron: "*/5 * * * *",
  workerCron: "*/5 * * * *",
};

export function defaultConfig(dataDir: string): WellConfig {
  return {
    version: "1.0.0",
    dataDir: dataDir,
    hosts: ["openclaw"],
    boardMode: "display",
    schedule: { ...DEFAULT_SCHEDULE },
    hostOptions: {
      openclaw: { agentId: "main", session: "isolated", channel: "", skillsDir: "~/.openclaw/workspace/skills", bin: "openclaw" },
      hermes: { home: "~/.hermes", bin: "hermes", skillsDir: "~/.hermes/skills" },
    },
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
      intakeCron: pickString(s, "intakeCron", def.schedule.intakeCron),
      workerCron: pickString(s, "workerCron", def.schedule.workerCron),
    };
  }

  let hostOptions: { openclaw: OpenClawHostConfig; hermes: HermesHostConfig } = def.hostOptions;
  const hoRaw = source["hostOptions"];
  if (isRecord(hoRaw)) {
    const ho = hoRaw;
    let openclaw: OpenClawHostConfig = def.hostOptions.openclaw;
    const ocRaw = ho["openclaw"];
    if (isRecord(ocRaw)) {
      openclaw = {
        agentId: pickString(ocRaw, "agentId", def.hostOptions.openclaw.agentId),
        session: pickString(ocRaw, "session", def.hostOptions.openclaw.session),
        channel: pickString(ocRaw, "channel", def.hostOptions.openclaw.channel),
        deliveryTarget: pickString(ocRaw, "deliveryTarget", def.hostOptions.openclaw.deliveryTarget ?? ""),
        skillsDir: pickString(ocRaw, "skillsDir", def.hostOptions.openclaw.skillsDir),
        bin: pickString(ocRaw, "bin", def.hostOptions.openclaw.bin),
      };
    }
    let hermes: HermesHostConfig = def.hostOptions.hermes;
    const hmRaw = ho["hermes"];
    if (isRecord(hmRaw)) {
      const built: HermesHostConfig = {
        home: pickString(hmRaw, "home", def.hostOptions.hermes.home),
        bin: pickString(hmRaw, "bin", def.hostOptions.hermes.bin),
        skillsDir: pickString(hmRaw, "skillsDir", def.hostOptions.hermes.skillsDir),
      };
      const board = pickOptionalString(hmRaw, "board");
      if (board !== undefined) built.board = board;
      hermes = built;
    }
    hostOptions = { openclaw: openclaw, hermes: hermes };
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
      const selfOpenId = pickOptionalString(f, "selfOpenId");
      if (selfOpenId !== undefined) built.selfOpenId = selfOpenId;
      // 不解析它 = 写进 config 也不生效，而且完全静默（delivered 会退化成「现场问一次」）。
      const selfAppId = pickOptionalString(f, "selfAppId");
      if (selfAppId !== undefined) built.selfAppId = selfAppId;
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
    hostOptions: hostOptions,
  };
}

export function saveConfig(dataDir: string, cfg: WellConfig): void {
  ensureDataDir(dataDir);
  writeFileSync(configPath(dataDir), JSON.stringify(cfg, null, 2) + "\n", "utf8");
}
