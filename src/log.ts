// 运行台账：<dataDir>/runs.jsonl —— 本项目唯一的本地持久化。
// 形状是一行一条 JSON（JSONL）：只追加、从不整体重写、不做备份，也不存需求内容。
// 每行只记「什么时刻、对哪条需求、做了什么动作」；需求数据本身住在飞书表里，这里只有单向指针。
// 一致性策略是「让缺口可见」而不是「保证一致」：崩在半路留下的半行不回写、不修复，读侧一律跳过。
// 但半行只丢它自己：下一次追加前先补一个换行，把残行封在它自己那一行里，
// 于是后写的记录永远拿到干净的一行，不会与残行粘成同一条一起丢掉（见 appendRun / endsWithNewline）。
// 全同步：全程同步 API，记账不该把调用方的时序搅进去。
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

// 台账文件名固定，不由调用方指定：路径只有 <dataDir>/runs.jsonl 这一种。
const RUNS_FILE_NAME = "runs.jsonl";

// 换行字节：判断残行是不是收尾在换行上，比的就是它。
const NEWLINE_BYTE = 0x0a;

export interface RunLogEntry {
  ts: string;            // ISO 8601 时刻
  event: string;         // 事件名，如 "tick.start" / "decide" / "push.ok" / "push.fail"
  wishId: string | null; // 关联的需求 id；没有就 null
  detail?: string;       // 可选的人类可读补充
}

// 拼出台账文件路径。目录存不存在不在这里管，由 appendRun 现建。
function runsFilePath(dataDir: string): string {
  return join(dataDir, RUNS_FILE_NAME);
}

// 文件末尾是不是换行：只看最后 1 个字节，不读整个文件，开销与文件大小无关。
// 文件不存在或为空时返回 true——没有残行要封，第一条记录直接写在文件开头。
export function endsWithNewline(filePath: string): boolean {
  if (!existsSync(filePath)) {
    return true;
  }
  const size = statSync(filePath).size;
  if (size === 0) {
    return true;
  }
  const fd = openSync(filePath, "r");
  try {
    const lastByte = Buffer.alloc(1);
    const read = readSync(fd, lastByte, 0, 1, size - 1);
    return read === 1 && lastByte[0] === NEWLINE_BYTE;
  } finally {
    closeSync(fd);
  }
}

// 把 JSON.parse 出来的对象拆成「字段名 -> 值」的表。
// 刻意不做类型断言：unknown 只有过了 typeof 判定才允许当值用，所以先用 entries 收成表。
function fieldMap(source: object): Map<string, unknown> {
  const fields = new Map<string, unknown>();
  for (const [key, value] of Object.entries(source)) {
    fields.set(key, value);
  }
  return fields;
}

// 把一行里 JSON.parse 出来的值判成记录；判不成返回 null，由调用方跳过。
// 只做形状判定，不额外附加业务规则：ts / event 是字符串，wishId 是字符串或 null，detail 缺席或是字符串。
function toRunLogEntry(parsed: unknown): RunLogEntry | null {
  if (typeof parsed !== "object" || parsed === null) {
    return null;
  }
  const fields = fieldMap(parsed);
  const ts = fields.get("ts");
  const event = fields.get("event");
  const wishId = fields.get("wishId");
  const detail = fields.get("detail");
  if (typeof ts !== "string" || typeof event !== "string") {
    return null;
  }
  if (typeof wishId !== "string" && wishId !== null) {
    return null;
  }
  if (detail === undefined) {
    return { ts: ts, event: event, wishId: wishId };
  }
  if (typeof detail !== "string") {
    return null;
  }
  return { ts: ts, event: event, wishId: wishId, detail: detail };
}

// 追加一条记录：目录不在就现建，然后在文件末尾写「一行 JSON + 一个换行」。
// 只追加：不读旧内容、不整体重写、不动任何已有字节；代价与文件已有大小无关（最多多看最后 1 个字节）。
// 上一次追加要是被 kill 在半路（文件末尾不收在换行上），这里先补一个换行把残行封住，
// 新记录才不会与它粘成同一行——补的这一个字节也是追加，残行本身一个字节都不改。
export function appendRun(dataDir: string, entry: RunLogEntry): void {
  mkdirSync(dataDir, { recursive: true });
  const filePath = runsFilePath(dataDir);
  const line = JSON.stringify(entry) + "\n";
  appendFileSync(filePath, endsWithNewline(filePath) ? line : "\n" + line, "utf8");
}

// 逐行读回台账。坏行（半行、被截断的 JSON、JSON 但不是记录）一律跳过，绝不向上抛异常：
// 崩在半路留下半行是设计内的情况，读的一侧必须能照常读完剩下的行。
// limit 给定时只返回最后 limit 条，顺序不变（旧的在前）；limit 为 0 或负数返回空数组。
export function readRuns(dataDir: string, limit?: number): RunLogEntry[] {
  const filePath = runsFilePath(dataDir);
  // 一次 tick 都没跑过时读回空数组，而不是抛 ENOENT。
  if (!existsSync(filePath)) {
    return [];
  }
  const entries: RunLogEntry[] = [];
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    // 空行——包括文件末尾那个换行切出来的空串——按坏行一样跳过。
    if (line === "") {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // 半行 / 被截断的行：跳过，继续读下一行。
      continue;
    }
    const entry = toRunLogEntry(parsed);
    if (entry !== null) {
      entries.push(entry);
    }
  }
  if (limit === undefined) {
    return entries;
  }
  if (limit <= 0) {
    return [];
  }
  // 用 max 夹住起点：limit 比总数大时返回全部，不会退化成从尾部数。
  return entries.slice(Math.max(0, entries.length - limit));
}

// 同一批会话在冷却期内问过谁：读台账最后 200 行里的 ask.sent，返回 Map<chatId, 最近一次问的时刻>。
// 它是「同一个会话在冷却期内是否已经问过」的唯一依据 —— 判断只认这一份台账，不看任何别处。
// 判过「否」的消息 id：collect 靠它把已经判过的消息丢掉，同一批消息不再每 5 分钟端上来重判一遍。
// 台账只追加，所以只看最后 500 行；detail 固定写成 `messageId=<om_…>｜<理由>`，取 = 之后到 ｜ 或行尾。
export function rejectedMessageIds(dataDir: string): Set<string> {
  const found = new Set<string>();
  for (const entry of readRuns(dataDir, 500)) {
    if (entry.event !== "judge.no") continue;
    const detail = entry.detail ?? "";
    const marker = "messageId=";
    const at = detail.indexOf(marker);
    if (at < 0) continue;
    const rest = detail.slice(at + marker.length);
    const cut = rest.indexOf("｜");
    const messageId = cut >= 0 ? rest.slice(0, cut) : rest;
    if (messageId !== "") found.add(messageId);
  }
  return found;
}

export function recentAskChats(dataDir: string, nowIso: string, hours: number): Map<string, string> {
  const found = new Map<string, string>();
  const now = Date.parse(nowIso);
  const windowMs = hours * 3600 * 1000;
  for (const entry of readRuns(dataDir, 200)) {
    if (entry.event !== "ask.sent") continue;
    if (entry.detail === undefined) continue;
    // detail 的格式在本项目里是固定的 "chatId=<oc_…>"：取 chatId= 之后到行尾，别的一段一概不是会话 id。
    const marker = "chatId=";
    const at = entry.detail.indexOf(marker);
    if (at < 0) continue;
    const chatId = entry.detail.slice(at + marker.length);
    if (chatId === "") continue;
    const ts = Date.parse(entry.ts);
    // 算不出的时刻一律跳过；晚于 now 的也一样 —— 时钟回拨留下的未来记录不该压住整个冷却期。
    if (!Number.isFinite(ts) || ts > now) continue;
    // 只留还在冷却期内的，边界取闭区间：正好 hours 小时算「还在期内」。
    if (now - ts <= windowMs) {
      const previous = found.get(chatId);
      // 同一个 chatId 有多条时保留 ts 最大的那条：旧记录不许把新记录挤掉。
      if (previous === undefined || Date.parse(previous) < ts) {
        found.set(chatId, entry.ts);
      }
    }
  }
  return found;
}

// ── 发件台账：<dataDir>/outbound.jsonl ──
//
// 为什么要单独一本账：我们发消息有两种身份，--as bot 的 sender_type=app 能靠 app id 认出来，
// 而 --as user 发出去的消息在飞书里与 owner 亲手打的字**完全无法区分**（2026-12-08 实测：
// 消息字段里没有任何一项标记「这条是应用代发的」）。回执、验收通知、交付文件全走 --as user，
// 于是「这条是不是我们发的」只能靠**发送时登记**来回答。
//
// 与 runs.jsonl 同一套一致性策略：只追加、从不整体重写、坏行跳过、补换行封住残行。
// 唯一的区别是它记的是「我们往外发了什么」，所以不含任何需求内容，只有 id 与去处。
const OUTBOUND_FILE_NAME = "outbound.jsonl";

// 读台账时最多看最后这么多行：发件量一年几千条，5000 足够；
// 设上限是为了让单次判断的开销与文件长度无关（一轮巡检要判断几十上百条）。
const OUTBOUND_READ_LIMIT = 5000;

export interface OutboundEntry {
  ts: string; // ISO 8601 时刻
  messageId: string; // om_…：台账的查表键，缺了这条记录就没有意义
  chatId: string; // 发到哪个会话；单聊填对端 open_id 派生的会话 id 或留空
  kind: string; // "notify"（回执/验收通知）| "delivery"（交付物）| "other"
}

function outboundFilePath(dataDir: string): string {
  return join(dataDir, OUTBOUND_FILE_NAME);
}

// 把一行判成发件记录：只做形状判定（三个字段都必须是字符串且 messageId 非空），判不成返回 null。
function toOutboundEntry(parsed: unknown): OutboundEntry | null {
  if (typeof parsed !== "object" || parsed === null) return null;
  const fields = fieldMap(parsed);
  const ts = fields.get("ts");
  const messageId = fields.get("messageId");
  const chatId = fields.get("chatId");
  const kind = fields.get("kind");
  if (typeof ts !== "string" || typeof messageId !== "string" || messageId === "") return null;
  return {
    ts: ts,
    messageId: messageId,
    chatId: typeof chatId === "string" ? chatId : "",
    kind: typeof kind === "string" ? kind : "other",
  };
}

// 登记一条「我们发出去的消息」。发送成功后立刻调；失败只返回 false，绝不抛：
// 台账记不上顶多退化成话术兜底，不能因为记账失败把已经发出去的通知回滚、或让调用方崩掉。
export function appendOutbound(dataDir: string, entry: OutboundEntry): boolean {
  if (entry.messageId === "") return false;
  try {
    mkdirSync(dataDir, { recursive: true });
    const filePath = outboundFilePath(dataDir);
    const line = JSON.stringify(entry) + "\n";
    appendFileSync(filePath, endsWithNewline(filePath) ? line : "\n" + line, "utf8");
    return true;
  } catch {
    return false;
  }
}

// 读回发件台账里的 message_id 集合。文件不存在返回空集（一次都没发过）。
// 坏行（半行、截断、JSON 但不是记录）一律跳过，绝不抛异常 —— 与 readRuns 同一套理由。
export function readOutbound(dataDir: string): Set<string> {
  const found = new Set<string>();
  for (const entry of readOutboundEntries(dataDir)) found.add(entry.messageId);
  return found;
}

// 读回发件台账的完整记录（只保留最近 OUTBOUND_READ_LIMIT 行）。
// 为什么要完整记录而不只是 id：判断层需要回答「这个会话里我们上一条消息是几分钟前发的」——
// 2026-12-14 的漏判（WW-AA947FDE）就出在这里：同事紧接着我们的验收通知 4 分钟后又提了一条，
// 判断层只拿到单条正文，没有任何「刚跟他说过话」的机械证据，于是按「单聊无点名」判了否。
// 有了 ts + chatId，这条证据就不用 LLM 去猜。
export function readOutboundEntries(dataDir: string): OutboundEntry[] {
  const out: OutboundEntry[] = [];
  const filePath = outboundFilePath(dataDir);
  if (!existsSync(filePath)) return out;
  let lines: string[];
  try {
    lines = readFileSync(filePath, "utf8").split("\n");
  } catch {
    return out;
  }
  const start = Math.max(0, lines.length - OUTBOUND_READ_LIMIT);
  for (let index = start; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // 半行 / 截断行：跳过
    }
    const entry = toOutboundEntry(parsed);
    if (entry !== null) out.push(entry);
  }
  return out;
}
