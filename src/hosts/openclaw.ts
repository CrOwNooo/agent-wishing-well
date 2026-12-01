// OpenClaw 宿主适配器：许愿池只要求宿主提供三件事——定时唤起、看板镜像、通知投递。
// 本文件全部同步实现，进程出口只有 execFileSync；不出现任何 dispatch 子命令（看板禁止反向派发）。
import { execFileSync } from "node:child_process";
import type { BoardAdapter, BoardCard, HostAdapters, NotifyAdapter, SchedulerAdapter, SchedulerDelivery, SchedulerSpec } from "./types.ts";
import type { Wish } from "../types.ts";

// 一次 openclaw 调用的结果：失败时 stdout 为空串，error 带可读原因。
export interface OpenClawRun {
  ok: boolean;
  stdout: string;
  error?: string;
}

// 复制 process.env 并剔除 OPENCLAW_HOME：
// 线上硬约束——openclaw 必须在不带 OPENCLAW_HOME 的环境里运行，否则会沿用宿主自己的 home 而连错实例。
export function envWithoutOpenClawHome(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of Object.keys(process.env)) {
    if (key === "OPENCLAW_HOME") {
      continue;
    }
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

// 唯一进程出口：参数数组直传 execFileSync，不经过 shell；失败不抛错，交给调用方看 ok。
export function runOpenClaw(args: string[], bin: string): OpenClawRun {
  try {
    const stdout = execFileSync(bin, args, {
      encoding: "utf8",
      env: envWithoutOpenClawHome(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout: stdout };
  } catch (err) {
    return { ok: false, stdout: "", error: String(err) };
  }
}

// 只认我们自己的定时任务：declarationKey 带这个前缀的才属于许愿池。
export const DECLARATION_PREFIX = "wishing-well:";

// ── JSON 读取助手：一律 unknown + 类型守卫，不做任何断言 ──
interface JsonRecord {
  readonly [key: string]: unknown;
}

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(text: string): JsonRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isJsonRecord(parsed) ? parsed : undefined;
}

function readString(source: JsonRecord, key: string): string | undefined {
  const value = source[key];
  return typeof value === "string" ? value : undefined;
}

function readRecord(source: JsonRecord, key: string): JsonRecord | undefined {
  const value = source[key];
  return isJsonRecord(value) ? value : undefined;
}

function readRecords(source: JsonRecord, key: string): JsonRecord[] {
  const value = source[key];
  if (!Array.isArray(value)) {
    return [];
  }
  const out: JsonRecord[] = [];
  for (const item of value) {
    if (isJsonRecord(item)) {
      out.push(item);
    }
  }
  return out;
}

// ── 调度器：载荷里必须写死 skill 的绝对路径，定时任务才会生效 ──
//
// 幂等性（2026-12-01 实测）：`cron add --declaration-key <同一把钥匙>` 是**真 upsert** ——
// 同一个 key 第二次调用返回 created:false，并就地更新 schedule / payload.message / delivery，
// 不会建出第二条任务。这正是「install 是唯一真相」的地基：
// 升级只改代码、跑一次 install 就对齐，不需要手工 cron edit，也就不可能再出现
// 「线上 prompt 和源码不一致、跑一次 install 把手工改动全冲掉」的漂移。
//
// delivery 必须显式给：缺省时宿主按 announce 落地（实测 created 后 delivery.mode = "announce"），
// 而许愿池的通知全部由载体自己用 lark-cli 发给需求方本人 —— 宿主再转发一次只会报 blocked
// 或把内部收尾文本漏到别的会话。所以不声明 delivery 的 spec 一律补 --no-deliver。
export function cronAddArgs(spec: SchedulerSpec, agentId: string, session: string): string[] {
  const args = [
    "cron",
    "add",
    "--cron",
    spec.cron,
    "--message",
    spec.message,
    "--declaration-key",
    spec.id,
    "--name",
    spec.name === undefined || spec.name === "" ? spec.id : spec.name,
    "--agent",
    agentId,
    "--session",
    session,
    "--tz",
    spec.timeZone,
  ];
  const delivery = spec.delivery;
  if (delivery !== undefined && delivery.mode === "announce") {
    args.push("--announce", "--channel", delivery.channel);
    if (delivery.to !== undefined) {
      args.push("--to", delivery.to);
    }
  } else {
    // 显式关掉宿主转发：不写这一行，宿主会给一个 announce 的默认值。
    args.push("--no-deliver");
  }
  args.push("--json");
  return args;
}

// 解析 cron list --json：只留许愿池自己的任务；单条字段缺失/类型不对跳过该条，整体不是合法 JSON 则返回 []。
export function parseCronList(stdout: string): SchedulerSpec[] {
  const root = parseJsonRecord(stdout);
  if (root === undefined) {
    return [];
  }
  const specs: SchedulerSpec[] = [];
  for (const job of readRecords(root, "jobs")) {
    const declarationKey = readString(job, "declarationKey");
    if (declarationKey === undefined || !declarationKey.startsWith(DECLARATION_PREFIX)) {
      continue;
    }
    const schedule = readRecord(job, "schedule");
    const payload = readRecord(job, "payload");
    if (schedule === undefined || payload === undefined) {
      continue;
    }
    const expr = readString(schedule, "expr");
    const tz = readString(schedule, "tz");
    const message = readString(payload, "message");
    if (expr === undefined || tz === undefined || message === undefined) {
      continue;
    }
    // delivery 一并读回：install 的对账要靠它判断「线上这条任务的转发设置与声明是否一致」。
    // 读不到就留 undefined（= 不转发），由调用方按「不一致」处理 —— 宁可多对一次账，也不猜。
    const deliveryRaw = readRecord(job, "delivery");
    const spec: SchedulerSpec = { id: declarationKey, cron: expr, message: message, timeZone: tz };
    // 名字一并读回：对账时能看出「同一条声明在宿主上叫什么」，也方便人肉核对。
    const jobName = readString(job, "name");
    if (jobName !== undefined && jobName !== "") spec.name = jobName;
    if (deliveryRaw !== undefined) {
      const mode = readString(deliveryRaw, "mode");
      if (mode === "announce") {
        const channel = readString(deliveryRaw, "channel");
        const to = readString(deliveryRaw, "to");
        const announce: SchedulerDelivery = { mode: "announce", channel: channel === undefined ? "last" : channel };
        if (to !== undefined) {
          announce.to = to;
        }
        spec.delivery = announce;
      } else if (mode === "none") {
        spec.delivery = { mode: "none" };
      }
    }
    specs.push(spec);
  }
  return specs;
}

// 按 declarationKey 找出真正的 Job id。
// list 交出来的是声明键（declarationKey 字段），而 cron remove 要的是 Job id（形如 UUID）——
// 两者不是一回事：直接拿声明键去 remove 永远删不掉旧定时任务，升级时就换不掉旧任务。
// 坏输入（不是合法 JSON / 没有 jobs / 找不到 / id 不是字符串）一律返回 undefined。
export function jobIdOf(stdout: string, declarationKey: string): string | undefined {
  const root = parseJsonRecord(stdout);
  if (root === undefined) {
    return undefined;
  }
  for (const job of readRecords(root, "jobs")) {
    const key = readString(job, "declarationKey");
    if (key !== declarationKey) {
      continue;
    }
    // 声明键严格相等的那一条才是目标：取它的 id，不是字符串就当没找到。
    return readString(job, "id");
  }
  return undefined;
}

// ── 看板：纯镜像层 ──
export function workboardCreateArgs(title: string, status: string, labels: string[]): string[] {
  const args = ["workboard", "create", title, "--status", status];
  if (labels.length > 0) {
    args.push("--labels", labels.join(","));
  }
  args.push("--json");
  return args;
}

export function workboardMoveArgs(cardId: string, status: string): string[] {
  return ["workboard", "move", cardId, "--status", status, "--json"];
}

// 解析 workboard list --json 的 cards 成 { id, title, status }；坏输入返回 []。
export function parseBoardList(stdout: string): BoardCard[] {
  const root = parseJsonRecord(stdout);
  if (root === undefined) {
    return [];
  }
  const cards: BoardCard[] = [];
  for (const card of readRecords(root, "cards")) {
    const id = readString(card, "id");
    const title = readString(card, "title");
    const status = readString(card, "status");
    if (id === undefined || title === undefined || status === undefined) {
      continue;
    }
    cards.push({ id: id, title: title, status: status });
  }
  return cards;
}

// ── 通知：--dry-run 只打印载荷不投递，供联调使用 ──
export function messageSendArgs(channel: string, target: string, message: string, dryRun: boolean): string[] {
  const args = ["message", "send", "--channel", channel, "--target", target, "--message", message, "--json"];
  if (dryRun) {
    args.push("--dry-run");
  }
  return args;
}

// ── 看板状态映射：中文许愿池状态 → 那 9 个英文状态 ──
const BOARD_STATUS: Record<string, string> = {
  "待判断": "triage",
  "待评估": "backlog",
  "待排期": "backlog",
  "已排期": "scheduled",
  "就绪": "ready",
  "进行中": "running",
  "待验收": "review",
  "受阻": "blocked",
  "已完成": "done",
  "已关闭": "done",
};

// 映射不到的（含将来新增的状态）一律回落 todo。
function boardStatusOf(state: string): string {
  const mapped = BOARD_STATUS[state];
  if (typeof mapped === "string") {
    return mapped;
  }
  return "todo";
}

// list 失败返回 undefined（与"没找到同名卡"的空结果区分开），upsert 据此直接返回空串。
function listCardsOrUndefined(bin: string): BoardCard[] | undefined {
  const listed = runOpenClaw(["workboard", "list", "--json"], bin);
  if (!listed.ok) {
    return undefined;
  }
  return parseBoardList(listed.stdout);
}

// create 的 JSON 输出在不同 openclaw 版本上可能是 {id} / {card:{id}} / {cards:[{id}]}，
// 依次尝试这几个形状，都取不到就返回空串。
function parseCreatedCardId(stdout: string): string {
  const root = parseJsonRecord(stdout);
  if (root === undefined) {
    return "";
  }
  const direct = readString(root, "id");
  if (direct !== undefined) {
    return direct;
  }
  const card = readRecord(root, "card");
  if (card !== undefined) {
    const nested = readString(card, "id");
    if (nested !== undefined) {
      return nested;
    }
  }
  for (const item of readRecords(root, "cards")) {
    const listed = readString(item, "id");
    if (listed !== undefined) {
      return listed;
    }
  }
  return "";
}

// 组装三件套：定时唤起 / 看板镜像 / 通知投递。
export function makeOpenClawAdapters(agentId: string, session: string, channel: string, boardMode: "display" | "dispatch", bin: string): HostAdapters {
  const scheduler: SchedulerAdapter = {
    host: "openclaw",
    ensure: (spec: SchedulerSpec): boolean => runOpenClaw(cronAddArgs(spec, agentId, session), bin).ok,
    list: (): SchedulerSpec[] => parseCronList(runOpenClaw(["cron", "list", "--json"], bin).stdout),
    // 为什么不能直接删：list 给回来的是声明键（parseCronList 的 spec.id = declarationKey），
    // 而 cron remove 要的是 Job id（形如 UUID），两者不是一回事；先按声明键查出真 Job id 再删。
    remove: (id: string): boolean => {
      const listed = runOpenClaw(["cron", "list", "--json"], bin);
      if (!listed.ok) {
        return false;
      }
      const jobId = jobIdOf(listed.stdout, id);
      if (jobId === undefined) {
        return false;
      }
      return runOpenClaw(["cron", "remove", jobId, "--json"], bin).ok;
    },
  };

  const board: BoardAdapter = {
    host: "openclaw",
    mode: boardMode,
    // upsert：先 list 找 title 与 wish.title 完全相同的卡，命中就复用它的 id；
    // 没找到就按状态映射 create 新卡，并从 create 的 JSON 输出里取 id；任一步失败或取不到 id 返回空串。
    upsert: (wish: Wish): string => {
      const cards = listCardsOrUndefined(bin);
      if (cards === undefined) {
        return "";
      }
      for (const card of cards) {
        if (card.title === wish.title) {
          return card.id;
        }
      }
      const created = runOpenClaw(workboardCreateArgs(wish.title, boardStatusOf(wish.state), wish.tags), bin);
      if (!created.ok) {
        return "";
      }
      return parseCreatedCardId(created.stdout);
    },
    move: (cardId: string, status: string): boolean => runOpenClaw(workboardMoveArgs(cardId, status), bin).ok,
    list: (): BoardCard[] => parseBoardList(runOpenClaw(["workboard", "list", "--json"], bin).stdout),
  };

  const notify: NotifyAdapter = {
    host: "openclaw",
    // 空目标或空内容没有投递意义：直接 false，也不去起进程。
    notify: (target: string, markdown: string): boolean => {
      if (target === "" || markdown === "") {
        return false;
      }
      return runOpenClaw(messageSendArgs(channel, target, markdown, false), bin).ok;
    },
  };

  return { id: "openclaw", scheduler: scheduler, board: board, notify: notify };
}
