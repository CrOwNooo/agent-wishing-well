// 配置：一个 JSON 文件描述「数据放哪、接哪个飞书表、跑在哪些宿主、按什么节奏巡检」

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { configPath, ensureDataDir } from "./store/paths.ts";

// 身份与称呼：分享给别人时唯一需要改的一组值。
// 为什么单独成块：prompt 是装到宿主上的原文，里面必须写「你是谁、谁是你老板、你被怎么称呼」——
// 这些以前直接硬编码在代码里，别人装上去会把内部通知全发到原作者那里。
export interface PersonaConfig {
  name: string; // agent 的显示名，prompt 与召唤词都用它
  ownerName: string; // 老板/owner 的称呼
  // owner 的 open_id。4b 内部通知的收件人、以及「owner 本人提的需求不发自回执」都靠它。
  // 留空时 install 会拒绝安装（否则内部通知没有收件人）。
  ownerOpenId?: string;
  // owner 在别人单聊里点名召唤的词表。留空 = 自动从 name 派生 [name, "许愿池"]。
  summonKeywords?: string[];
  // lark-cli 的运行环境。cliHome 即 OPENCLAW_HOME（lark-cli 靠它定位自己的配置根），
  // cliWorkdir 是执行时的工作目录。两者都留空时用 PATH 上的 lark-cli 直接跑。
  larkCliHome?: string;
  larkCliWorkdir?: string;
}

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
  // RSI 夜间整合的节奏。必须与收口分开：收口会单聊需求方（深夜发即打扰），
  // RSI 只产出给 owner 看的提案。默认本地 00:00：日界天然对齐，且此时没有在飞任务，
  // 变异生效点不会落在一条被改了两次规则的需求上。
  rsiCron: string;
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
  // （比如投一个固定的播报群）。留空 = 不播（delivery none）。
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
  persona: PersonaConfig;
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
  rsiCron: "0 0 * * *",
  intakeCron: "*/5 * * * *",
  workerCron: "*/5 * * * *",
};

export function defaultConfig(dataDir: string): WellConfig {
  return {
    version: "1.0.0",
    dataDir: dataDir,
    // 默认值是中性的示例身份，不是任何真实的人。装到新机器后请改掉（见 README 的 persona 段）。
    // 老环境（如本机）在 config.json 里显式写了 persona，不受这里影响。
    persona: {
      name: "小助手",
      ownerName: "老板",
      summonKeywords: ["小助手", "许愿池"],
    },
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

  let persona: PersonaConfig = def.persona;
  const personaRaw = source["persona"];
  if (isRecord(personaRaw)) {
    const pr = personaRaw;
    const built: PersonaConfig = {
      name: pickString(pr, "name", def.persona.name),
      ownerName: pickString(pr, "ownerName", def.persona.ownerName),
    };
    const ownerOpenId = pickOptionalString(pr, "ownerOpenId");
    if (ownerOpenId !== undefined) built.ownerOpenId = ownerOpenId;
    const keywordsRaw = pr["summonKeywords"];
    if (Array.isArray(keywordsRaw)) {
      const keywords = keywordsRaw.filter((x): x is string => typeof x === "string" && x.trim() !== "");
      if (keywords.length > 0) built.summonKeywords = keywords;
    }
    // 没写 summonKeywords 时从 name 派生：改名的人不该还得记得同步改词表，
    // 忘了改就会「喊了名字但 agent 不认」—— 这种漏配是静默失效，最难发现。
    if (built.summonKeywords === undefined && built.name !== undefined && built.name.trim() !== "") {
      built.summonKeywords = [built.name.trim(), "许愿池"];
    }
    const larkCliHome = pickOptionalString(pr, "larkCliHome");
    if (larkCliHome !== undefined) built.larkCliHome = larkCliHome;
    const larkCliWorkdir = pickOptionalString(pr, "larkCliWorkdir");
    if (larkCliWorkdir !== undefined) built.larkCliWorkdir = larkCliWorkdir;
    persona = built;
  }

  let schedule: ScheduleConfig = def.schedule;
  const schedRaw = source["schedule"];
  if (isRecord(schedRaw)) {
    const s = schedRaw;
    schedule = {
      dayCron: pickString(s, "dayCron", def.schedule.dayCron),
      nightCron: pickString(s, "nightCron", def.schedule.nightCron),
      remindCron: pickString(s, "remindCron", def.schedule.remindCron),
      // 不解析它 = 写进 config.json 也完全不生效，而且没有任何报错（与 selfAppId 那次同型）。
      rsiCron: pickString(s, "rsiCron", def.schedule.rsiCron),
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

  // ownerOpenId 缺省取 feishu.selfOpenId：本机的 owner 就是「以自己身份登录的那个账号」，
  // 老配置只有 feishu.selfOpenId 时不该因为没写 persona 段就把 4b 收件人变成占位符。
  if (persona.ownerOpenId === undefined || persona.ownerOpenId === "") {
    const fallbackOpenId = feishu?.selfOpenId;
    if (fallbackOpenId !== undefined && fallbackOpenId !== "") {
      persona = { ...persona, ownerOpenId: fallbackOpenId };
    }
  }

  return {
    version: pickString(source, "version", def.version),
    dataDir: dataDir,
    persona: persona,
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
