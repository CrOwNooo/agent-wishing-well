// 聊天入口：以用户身份跨会话捞新消息。只做机械层，不判断「这条是不是需求」。
// 为什么不能只靠 +messages-search：实测它是抽样索引而非全量 —— 同一个 30 分钟窗口，
// 某群 +chat-messages-list 有 49 条，search 只覆盖 16 条。只靠 search 会静默漏掉三分之二的消息。
// 所以采集分两拨：热会话（search 命中的）每轮全量重扫，保证 1 分钟级延迟；
// 冷会话按「时钟分片」轮转全量扫，约 29 分钟转完 578 个会话一遍，靠加长窗口兜住这一遍的间隔。
// 为什么没有本地游标或数据库：消息时间只到分钟，做不了精确游标；分片序号由时钟推导，天然无状态；
// 幂等靠需求 id 由 message_id 派生 —— 同一条消息永远算出同一个 id，重复扫到就是同一条需求。

import { createHash } from "node:crypto";
import { runLark, runLarkWithRetry } from "./client.ts";
import type { LarkContext } from "./client.ts";
import { isOurSender, NO_IDENTITY } from "./identity.ts";
import type { OurIdentity, SenderFacts } from "./identity.ts";

// 一条候选消息：只留判断层要用的字段，原始 payload 不往下传。
export interface ChatMessage {
  messageId: string;
  chatId: string;
  chatName: string;
  senderId: string;
  senderName: string;
  senderType: string;
  msgType: string;
  text: string;
  createTime: string; // 本地时区 "YYYY-MM-DD HH:mm"，分钟精度，只用于排序与展示
  position: number; // 会话内消息序号（message_position）：同分钟内的先后靠它，跨会话不可比
  replyTo: string; // 这条消息是「回复某条消息」时，被回复消息的 id；否则空串
  quote: string; // 被回复消息的「说话人：正文」，由 resolveQuotes 回填；没回复的身份就是空串
  // ── 被引用那条到底是谁发的（2026-12-08 WW-C9DCFC5D 之后加的硬证据） ──
  // 那次误判的根因：判断层只能看到 quote 的正文，看不到「这条引用是谁发的」，
  // 于是同事甲回复**另一个应用**（对账字段巡检 cli_otherapp…）发的巡检卡片，
  // 被当成了「回复小王虾发出的卡片」—— 第 ⑤ 条 (b) 凭空成立。
  // 光有正文（连名字都不一定有）不足以核对，必须是发送者身份 + 机械判据。
  replyToSenderId: string; // 被回复消息的 sender.id；没回复或取不到就是空串
  replyToSenderType: string; // 被回复消息的 sender_type："user" / "app" / "bot"
  quoteIsSelf: boolean; // 被回复那条是不是「我们发的」：见 isOurQuote，false 时引用一律不算证据
  // ── 以下三项是「谁在说话」的硬证据，判断层必须先看它们再判是不是需求 ──
  // 两次真实误判（WW-6ADE72BC、WW-E38141FE）都源于把 owner 的话当成了新需求都源于
  // 判断层只能看到「说了什么」，看不到「谁在哪个会话里说的」—— 于是把同事之间的话当成了需求。
  chatMode: string; // "p2p" / "group"：单聊还是群聊。单聊里出现第三方名字，本身就说明这活儿不是给我们的
  chatPeerOpenId: string; // p2p 时对端的 open_id（群聊为空）：这是「这个会话里到底是谁在跟我说话」的唯一权威答案
  senderIsOwner: boolean; // 说话人是不是配置里的 selfOpenId（owner 本人）
  // owner 在**别人的单聊**里点名 agent（「某某大人，救救她」）时，
  // 机器人本身不在那个会话里（飞书 bot 不能进两人单聊，实测 230002），
  // 所以只能靠 collect 以 owner 身份扫到这条，再由干活载体以 owner 身份在那个会话里回。
  // 这两个字段就是「这条是不是 owner 点名召唤」的唯一判据。
  ownerSummon: boolean; // owner 说了话、且正文点名了 agent
  ownerSummonTarget: string; // ownerSummon 时该会话的对端 open_id（要回复/交付给谁）
  // ── 「我们上一次在这个会话里说话是几分钟前」（2026-12-14 WW-AA947FDE 漏判之后加的硬证据） ──
  // 那次漏判：一位同事在我们 16:18 发出「已经做完，请验收」之后 4 分钟又提了一条新需求，
  // 判断层只拿到这条消息本身（单聊、没点名、没引用），第 ⑤ 条 (b)「接着我们的上一条回答继续说」
  // 本该成立，但没有任何机械字段能证明「刚跟他说过话」，于是被按字面判成了否 —— 需求在池外躺了 2 小时。
  // 这两个字段由发件台账（outbound.jsonl）算出来：只统计**本条消息之前**、同一会话里我们发的消息，
  // 所以它天然不会把「之后才发的回执」当成证据。
  lastOurMessageAt: string; // 同会话里、本条之前最近一条我方消息的时间；没有就是空串
  lastOurMessageMinutesAgo: number | null; // 与上一条的分钟差（四舍五入）；没有就是 null
}

// 会话目录里的一行：只要够定位和展示，不要 avatar 之类的大字段。
export interface ChatSummary {
  chatId: string;
  chatMode: string; // "p2p" / "group"：chat-list 用 chat_mode 区分类型，没有 chat_type 字段
  name: string;
  p2pTargetId: string; // p2p 时对端 open_id
}

export interface WatchWindow {
  startIso: string;
  endIso: string;
}

export interface WatchOptions {
  windowMinutes: number; // 每轮往回扫多少分钟；必须 ≥ 一轮分片转完全部会话的时间，否则冷会话会漏
  settleMinutes: number; // 右端留多少分钟：--end 按整秒卡边界，贴着当前时间的消息会被切掉
  pageSize: number; // search / 会话消息单页上限 50
  pageLimit: number; // search 自动翻页上限，实测最大 40
  maxMessages: number; // 单轮最多交给判断层多少条，防一次刷屏把上下文打爆
  chatsPerSlice: number; // 每轮定点全量扫多少个冷会话
  sliceMinutes: number; // 分片步长（分钟）：分片序号 = 时钟 / 步长，不存游标
  chatListPageSize: number;
  chatListPageLimit: number;
}

// 与 /loop 的节奏强耦合，改这里必须同步改 loop 间隔：
// sliceMinutes 必须等于 loop 间隔（5 分钟）。否则一轮跳过若干片、被跳过的会话在两次访问之间漏消息——
// 因为窗口只有 windowMinutes 分钟，而漏掉的那一片要等一整轮（sweep）才会再被访问。
// chatsPerSlice × sliceMinutes = 一轮转完 578 个会话的时间：60 × 5 = 50 分钟 < windowMinutes 90。
// 留这么大余量是因为定时器不等于真实节奏：5 分钟一跳，但一跳的 agent turn 实测要 4~8 分钟，
// 忙时后面几跳会被跳过。只要 windowMinutes > 分片数 × 一轮真实耗时，被跳过的分片就只是延迟、
// 不会丢消息（窗口之间仍然重叠）；实测最坏 10 片 × 8 分钟 = 80 分钟 < 90。
export const WATCH_DEFAULTS: WatchOptions = {
  windowMinutes: 90,
  settleMinutes: 1,
  pageSize: 50,
  pageLimit: 10,
  maxMessages: 300,
  chatsPerSlice: 60,
  sliceMinutes: 5,
  chatListPageSize: 100,
  chatListPageLimit: 100,
};

function pad2(value: number): string {
  return value < 10 ? "0" + String(value) : String(value);
}

// 拼带显式本地偏移的 ISO 8601：实测 lark-cli 遵守偏移，不带偏移时按本机时区猜，容易偏 8 小时。
export function toLocalIso(ms: number): string {
  const date = new Date(ms);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  return (
    String(date.getFullYear()) + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate()) +
    "T" + pad2(date.getHours()) + ":" + pad2(date.getMinutes()) + ":" + pad2(date.getSeconds()) +
    sign + pad2(Math.floor(abs / 60)) + ":" + pad2(abs % 60)
  );
}

// 只做减法，不读系统时钟（可测）：调用方给时间点。
export function windowOf(nowIso: string, options: WatchOptions): WatchWindow {
  const now = Date.parse(nowIso);
  if (!Number.isFinite(now)) {
    throw new Error("nowIso 无法解析：" + nowIso);
  }
  const end = now - options.settleMinutes * 60000;
  const start = end - options.windowMinutes * 60000;
  return { startIso: toLocalIso(start), endIso: toLocalIso(end) };
}

// 搜索本轮活跃会话。命中结果只当「哪些会话热」的信号，绝不当全量来用（实测会漏三分之二）。
export function argsMessagesSearch(window: WatchWindow, options: WatchOptions): string[] {
  return [
    "im", "+messages-search",
    "--as", "user",
    "--start", window.startIso,
    "--end", window.endIso,
    "--exclude-sender-type", "bot",
    "--page-size", String(options.pageSize),
    "--page-all",
    "--page-limit", String(options.pageLimit),
    "--no-reactions",
    "--json",
  ];
}

// 会话目录：必须显式要 types 与翻页，缺省只回 20 个会话（实测签名下的 578 个）。
export function argsChatList(options: WatchOptions): string[] {
  return [
    "im", "+chat-list",
    "--as", "user",
    "--types", "p2p,group",
    "--page-size", String(options.chatListPageSize),
    "--page-all",
    "--page-limit", String(options.chatListPageLimit),
    "--json",
  ];
}

// 单个会话的全量消息：这是唯一可信的数据源，冷热两拨都走它。
export function argsChatMessages(chatId: string, window: WatchWindow, options: WatchOptions): string[] {
  return [
    "im", "+chat-messages-list",
    "--as", "user",
    "--chat-id", chatId,
    "--start", window.startIso,
    "--end", window.endIso,
    "--order", "asc",
    "--page-all",
    "--page-size", String(options.pageSize),
    "--no-reactions",
    "--json",
  ];
}

// 刻意不做类型断言：unknown 只有过了 typeof 判定才允许当值用，所以先收成表。
function fieldMap(source: object): Map<string, unknown> {
  const fields = new Map<string, unknown>();
  for (const [key, value] of Object.entries(source)) {
    fields.set(key, value);
  }
  return fields;
}

function readString(fields: Map<string, unknown>, key: string): string {
  const value = fields.get(key);
  return typeof value === "string" ? value : "";
}

// 序号字段实测是字符串（"789"），也见过数字；两种都收，其余一律 0（= 不知道先后）。
function readNumber(fields: Map<string, unknown>, key: string): number {
  const value = fields.get(key);
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function toChatMessage(raw: unknown): ChatMessage | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const fields = fieldMap(raw);
  const messageId = readString(fields, "message_id");
  if (messageId === "") {
    return null;
  }
  let senderId = "";
  let senderName = "";
  let senderType = "";
  const senderRaw = fields.get("sender");
  if (typeof senderRaw === "object" && senderRaw !== null) {
    const sender = fieldMap(senderRaw);
    senderId = readString(sender, "id");
    senderName = readString(sender, "name");
    senderType = readString(sender, "sender_type");
  }
  return {
    messageId: messageId,
    chatId: readString(fields, "chat_id"),
    chatName: readString(fields, "chat_name"),
    senderId: senderId,
    senderName: senderName,
    senderType: senderType,
    msgType: readString(fields, "msg_type"),
    text: readString(fields, "content"),
    createTime: readString(fields, "create_time"),
    // 同一分钟内的先后只能靠会话内的消息序号比：create_time 只到分钟，
    // 而「问完 20 秒就交付」恰恰是最常见的情形，光比分钟会把这种交付漏掉。
    // message_position 是会话内单调递增的序号，跨会话不可比（不同会话各自编号）。
    position: readNumber(fields, "message_position"),
    // 飞书只在消息上给被回复消息的 id（reply_to），不给正文，正文要另外批量取
    replyTo: readString(fields, "reply_to"),
    quote: "",
    // 被引用那条的身份由 resolveQuotes 回填：这三项决定第 ⑤ 条 (b) 能不能成立
    replyToSenderId: "",
    replyToSenderType: "",
    quoteIsSelf: false,
    // 会话类型与对端由 collectCandidates 用会话目录回填（消息本身不带这两个字段）
    chatMode: "",
    chatPeerOpenId: "",
    senderIsOwner: false,
    ownerSummon: false,
    ownerSummonTarget: "",
    lastOurMessageAt: "",
    lastOurMessageMinutesAgo: null,
  };
}

// 批量取消息：reply_to 只是个 id，正文得靠 +messages-mget 换回来（一次最多 50 个）。
export function argsMessagesMget(messageIds: string[]): string[] {
  return [
    "im", "+messages-mget",
    "--as", "user",
    "--message-ids", messageIds.join(","),
    "--json",
  ];
}

// mget 返回 data.messages[]；索引成 id → 「说话人：正文」。截断到 200 字：
// 引用是给判断层看语境的，不是把整篇文档搬进 prompt。
export const QUOTE_MAX_CHARS = 200;

// 被引用消息的三件套：正文给判断层看，身份给机械判据用（谁发的决定了它算不算「对我们说的」）。
export interface QuoteInfo {
  messageId: string; // om_…：发件台账的查表键
  text: string; // 「说话人：正文」，截断到 QUOTE_MAX_CHARS
  senderId: string;
  senderType: string;
}

export function parseMessagesMget(stdout: string): Map<string, QuoteInfo> {
  const out = new Map<string, QuoteInfo>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return out;
  }
  if (typeof parsed !== "object" || parsed === null) return out;
  const data = fieldMap(parsed).get("data");
  if (typeof data !== "object" || data === null) return out;
  const raw = fieldMap(data).get("messages");
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    const message = toChatMessage(item);
    if (message === null || out.has(message.messageId)) continue;
    const who = message.senderName === "" ? "对方" : message.senderName;
    const body = message.text.length > QUOTE_MAX_CHARS ? message.text.slice(0, QUOTE_MAX_CHARS) + "…" : message.text;
    out.set(message.messageId, {
      messageId: message.messageId,
      text: who + "：" + body,
      senderId: message.senderId,
      senderType: message.senderType,
    });
  }
  return out;
}

// 「被引用那条是我们发的吗」—— 这是第 ⑤ 条 (b) 唯一的机械判据，绝不许留给 LLM 猜。
// 规则本身只有一套，在 identity.ts 的 isOurSender 里；这里只是把 QuoteInfo 翻译成它要的事实。
// 之所以曾经各写一份：12-02 的修复只改了交付核对，这里的引用核对继续用旧规则，
// 于是「我们自己 --as user 发的验收通知」被当成别人说的话 —— 同一个判断漂移成两个答案。
export function isOurQuote(info: QuoteInfo | undefined, ident: OurIdentity, outbound: Set<string>): boolean {
  if (info === undefined) return false;
  return isOurSender(quoteFacts(info), ident, outbound);
}

function quoteFacts(info: QuoteInfo): SenderFacts {
  return { messageId: info.messageId, senderId: info.senderId, senderType: info.senderType, text: info.text };
}

// 回填引用正文。策略：先看本地这一批里有没有被回复的那条（同一窗口内常常就有，零成本）；
// 剩下的 id 批量 mget。取不到就留空 —— 引用是锦上添花，绝不允许它拖垮一轮巡检。
export function resolveQuotes(
  ctx: LarkContext,
  messages: ChatMessage[],
  ident: OurIdentity = NO_IDENTITY,
  outbound: Set<string> = new Set(),
): number {
  const local = new Map<string, QuoteInfo>();
  for (const message of messages) {
    const who = message.senderName === "" ? "对方" : message.senderName;
    const body = message.text.length > QUOTE_MAX_CHARS ? message.text.slice(0, QUOTE_MAX_CHARS) + "…" : message.text;
    local.set(message.messageId, {
      messageId: message.messageId,
      text: who + "：" + body,
      senderId: message.senderId,
      senderType: message.senderType,
    });
  }
  const missing: string[] = [];
  for (const message of messages) {
    if (message.replyTo === "") continue;
    const hit = local.get(message.replyTo);
    if (hit !== undefined) {
      message.quote = hit.text;
      message.replyToSenderId = hit.senderId;
      message.replyToSenderType = hit.senderType;
      message.quoteIsSelf = isOurQuote(hit, ident, outbound);
      continue;
    }
    if (missing.indexOf(message.replyTo) < 0) missing.push(message.replyTo);
  }
  let filled = 0;
  for (let index = 0; index < missing.length; index += 50) {
    const chunk = missing.slice(index, index + 50);
    const run = runLark(ctx, argsMessagesMget(chunk));
    if (!run.ok) continue;
    const resolved = parseMessagesMget(run.stdout);
    for (const message of messages) {
      if (message.quote !== "" || message.replyTo === "") continue;
      const hit = resolved.get(message.replyTo);
      if (hit === undefined) continue;
      message.quote = hit.text;
      message.replyToSenderId = hit.senderId;
      message.replyToSenderType = hit.senderType;
      message.quoteIsSelf = isOurQuote(hit, ident, outbound);
      filled += 1;
    }
  }
  return filled;
}

// search 与 chat-messages-list 都返回 data.messages，形状一致，共用一个解析器。
// 形状不对就当「本轮没有新消息」，绝不抛异常打断整轮巡检。
export function parseMessageOutput(stdout: string): ChatMessage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) {
    return [];
  }
  const data = fieldMap(parsed).get("data");
  if (typeof data !== "object" || data === null) {
    return [];
  }
  const raw = fieldMap(data).get("messages");
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: ChatMessage[] = [];
  for (const item of raw) {
    const message = toChatMessage(item);
    if (message !== null) {
      out.push(message);
    }
  }
  return out;
}

export function parseChatList(stdout: string): ChatSummary[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) {
    return [];
  }
  const data = fieldMap(parsed).get("data");
  if (typeof data !== "object" || data === null) {
    return [];
  }
  const raw = fieldMap(data).get("chats");
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: ChatSummary[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const fields = fieldMap(item);
    const chatId = readString(fields, "chat_id");
    if (chatId === "") continue;
    out.push({
      chatId: chatId,
      chatMode: readString(fields, "chat_mode"),
      name: readString(fields, "name"),
      p2pTargetId: readString(fields, "p2p_target_id"),
    });
  }
  return out;
}

// 需求 id 由 message_id 派生：同一条消息永远算出同一个 id。
// 这是「不加本地库也不重复建单」的全部机制：落表前按 id 查重，重复扫到就是同一条需求。
export function wishIdOfMessage(messageId: string): string {
  const digest = createHash("sha256").update(messageId).digest("hex");
  return "WW-" + digest.slice(0, 8).toUpperCase();
}

// owner 点名召唤的词表。命中任一即算「在叫 agent」。
// 为什么需要它：飞书 bot 不能进两个真人之间的单聊（实测 code 230002 Bot can NOT be out of the chat），
// owner 在别人单聊里 @ 或喊 agent 名字时，事件永远不会推给 bot —— 只能靠 collect 以 owner
// 身份扫到这条消息，再由干活载体以 owner 身份在那个会话里回复。
// 这份是最后兜底（配置里没给 summonKeywords、也没给 name 时用）。
export const SUMMON_KEYWORDS = ["小助手", "许愿池"];

// 召唤词按部署覆盖：config.persona.summonKeywords 给了就以给的为准（缺省由 name 派生）。
export function summonKeywordsOf(configured?: string[]): string[] {
  if (configured !== undefined && configured.length > 0) return configured;
  return SUMMON_KEYWORDS;
}

// 我们自己发出的系统通知前缀。这些消息是以 owner 身份发的（tick 的收口/催办都用 user 身份），
// 正文里必然带「许愿池」，如果不排除，每一轮都会被当成「owner 点名召唤」重新建单。
export const SELF_NOTICE_PREFIX = "【许愿池】";

export function isOwnerSummon(text: string, keywords?: string[]): boolean {
  const body = text.trim();
  if (body === "") return false;
  if (body.startsWith(SELF_NOTICE_PREFIX)) return false;
  for (const keyword of summonKeywordsOf(keywords)) {
    if (body.indexOf(keyword) >= 0) return true;
  }
  return false;
}

// 候选过滤：只留「别人说的、有内容的文本」。自己发的、空文本、图片文件类都不进判断层。
// 唯一的例外是 owner 自己的**点名召唤**：它必须进候选，否则「在别人单聊里喊一声」永远没人接。
// 这条例外只放行消息本身，是否真的建单仍由判断层决定（要求 ownerSummon=true 且对端不是 owner）。
//
// 「我们自己发的」这一条走 isOurSender（identity.ts），不再各写一份判断：
//   1) sender_type=bot  → 一律不是人提的需求；
//   2) sender_type=app  → 应用发的（别的 agent 的播报、系统推送、别人家的巡检卡片）永远不是人提的需求，
//      **不管是不是我们自己的 app** —— 「是不是人提的」与「是不是我们发的」是两个问题，
//      前者只要 sender_type=app 就否；所以这条不交给 isOurSender（它只回答后者）。
//      2026-12-08 WW-C9DCFC5D：同事甲回复的是另一个应用 cli_otherapp… 发的巡检卡片，
//      那条卡片本身不该进判断层，判断层也就不会顺着「引用的卡片」把同事的回话误判成对我们的派活；
//   3) 我们自己 --as user 发的回执/通知 → 也是「我们发的」，靠台账与固定话术认出来，同样不进判断层。
//      少了这一条，每轮巡检都会把我们自己发的「已收到，已排期（WW-…）」当成新需求重新建单。
export function isCandidate(
  message: ChatMessage,
  ident: OurIdentity,
  outbound: Set<string>,
  summonKeywords?: string[],
): boolean {
  if (message.messageId === "") return false;
  if (message.senderId === "") return false;
  if (message.senderType === "bot") return false;
  if (message.senderType === "app") return false;
  if (message.msgType !== "text" && message.msgType !== "post") return false;
  if (message.text.trim() === "") return false;
  // 我们自己 --as user 发出的回执/通知一律不是「人提的需求」。
  if (isOurSender(candidateFacts(message), ident, outbound)) return false;
  if (ident.selfOpenId !== "" && message.senderId === ident.selfOpenId) {
    // owner 自己的话只在「点名召唤」时放行；其余一律不进判断层（历史上把老板的点评当需求的误判都出在这里）。
    return isOwnerSummon(message.text, summonKeywords);
  }
  return true;
}

function candidateFacts(message: ChatMessage): SenderFacts {
  return { messageId: message.messageId, senderId: message.senderId, senderType: message.senderType, text: message.text };
}

// 返回不严格按时间（实测 search 首条比末条更晚），判断层要按发生顺序看，所以本地自己排；
// create_time 只到分钟，同分钟用 message_id 兜底，保证顺序稳定可复现。
export function sortByCreateTime(messages: ChatMessage[]): ChatMessage[] {
  return messages.slice().sort((a, b) => {
    if (a.createTime !== b.createTime) return a.createTime < b.createTime ? -1 : 1;
    return a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0;
  });
}

// 去掉已经入池的候选：本地不存任何状态，去重靠「Base 里已经有的需求 id」。
// 为什么要它：/loop 每分钟扫一次而窗口是 45 分钟，同一条消息会被反复扫到，
// 没有这一步，agent 就会一遍遍重复判断同一条需求、重复建单。
export function dropKnown(candidates: ChatMessage[], knownWishIds: string[]): ChatMessage[] {
  const known = new Set<string>();
  for (const id of knownWishIds) {
    known.add(id);
  }
  const out: ChatMessage[] = [];
  for (const message of candidates) {
    if (known.has(wishIdOfMessage(message.messageId))) continue;
    out.push(message);
  }
  return out;
}

// 时钟分片：序号完全由 nowMs 推导，所以不存游标也能轮转，重启也不会重复扫同一片。
export function sliceOf(chats: ChatSummary[], nowMs: number, options: WatchOptions): ChatSummary[] {
  if (chats.length === 0) return [];
  const perSlice = Math.max(1, options.chatsPerSlice);
  const slices = Math.max(1, Math.ceil(chats.length / perSlice));
  const step = Math.max(1, options.sliceMinutes) * 60000;
  const index = Math.floor(nowMs / step) % slices;
  const start = index * perSlice;
  return chats.slice(start, start + perSlice);
}

// 一轮最多扫多少个会话：窗口必须罩得住一整轮分片，否则冷会话在两次访问之间漏消息。
export function sweepMinutes(chatCount: number, options: WatchOptions): number {
  const perSlice = Math.max(1, options.chatsPerSlice);
  const slices = Math.max(1, Math.ceil(chatCount / perSlice));
  return slices * Math.max(1, options.sliceMinutes);
}

export interface CollectReport {
  ok: boolean;
  window: WatchWindow;
  messages: ChatMessage[];
  scannedChats: number;
  hotChats: number;
  coldChats: number;
  failedChats: number;
  totalChats: number;
  chatListAttempts: number; // 会话目录拉取实际用了几次（>1 说明重试救回来了）
  error?: string;
}

// 「我们发过的一条消息」——发件台账里能定位会话与时刻的最小投影。
// 单独定义而不是直接收 OutboundEntry：watch 这一层不该依赖 log.ts 的落盘细节。
export interface OurMessageMark {
  chatId: string;
  ts: string; // ISO 8601（台账原样）
  messageId: string;
}

// 会话内「本条之前我们最近说过话」的时刻。
// 判据是「严格早于本条消息」，所以同一分钟内的先后只能靠 message_position：
// 但台账没有 position，所以同分钟按「不算」处理 —— 宁可漏一条证据，也不要把后发的回执当成前一条的证据。
export function lastOurMessageBefore(
  message: ChatMessage,
  marks: OurMessageMark[],
): { at: string; minutesAgo: number } | null {
  const chatId = message.chatId;
  if (chatId === "") return null;
  // create_time 是**本机时区**的「YYYY-MM-DD HH:mm」（飞书按会话所在时区给），不带偏移；
  // 台账 ts 是带偏移的 ISO。两边都交给 Date.parse 按各自语义解释即可 ——
  // 硬编码 +08:00 会让测试与部署时区绑死，反而更容易算错。
  const at = Date.parse(message.createTime.replace(" ", "T"));
  if (!Number.isFinite(at)) return null;
  let best = -Infinity;
  let bestTs = "";
  for (const mark of marks) {
    if (mark.chatId !== chatId) continue;
    const ts = Date.parse(mark.ts);
    if (!Number.isFinite(ts)) continue;
    if (ts >= at) continue; // 后发的、或同一时刻的，都不算「之前说过话」
    if (ts > best) {
      best = ts;
      bestTs = mark.ts;
    }
  }
  if (best === -Infinity) return null;
  return { at: bestTs, minutesAgo: Math.round((at - best) / 60000) };
}

// 机械层入口：定位热会话 + 时钟分片冷会话 → 逐个全量扫 → 过滤排序。
// 单个会话失败不打断整轮（限流是常态），但会话目录拉不到就整轮失败 —— 否则会悄悄漏掉一整批会话。
export function collectCandidates(
  ctx: LarkContext,
  window: WatchWindow,
  ident: OurIdentity,
  outbound: Set<string>,
  options: WatchOptions,
  nowMs: number,
  summonKeywords?: string[],
  outboundHistory: OurMessageMark[] = [],
): CollectReport {
  const empty: CollectReport = {
    ok: false,
    window: window,
    messages: [],
    scannedChats: 0,
    hotChats: 0,
    coldChats: 0,
    failedChats: 0,
    totalChats: 0,
    chatListAttempts: 0,
  };

  // 会话目录是整轮的唯一入口：它失败 = 这一轮一个会话都扫不到（WW-E53CAAED 连续 6 次 2200）。
  // 所以这里走带退避的重试，而不是和普通命令一样失败即放弃。
  const listRun = runLarkWithRetry(ctx, argsChatList(options));
  if (!listRun.ok) {
    return { ...empty, chatListAttempts: listRun.attempts, error: listRun.error ?? "拉取会话目录失败" };
  }
  const chats = parseChatList(listRun.stdout);
  if (chats.length === 0) {
    return { ...empty, error: "会话目录为空：可能是身份或分页参数不对，不敢当成「没有消息」" };
  }

  const hotIds: string[] = [];
  const hotRun = runLark(ctx, argsMessagesSearch(window, options));
  if (hotRun.ok) {
    const seen = new Set<string>();
    for (const message of parseMessageOutput(hotRun.stdout)) {
      if (message.chatId === "" || seen.has(message.chatId)) continue;
      seen.add(message.chatId);
      hotIds.push(message.chatId);
    }
  }

  const cold = sliceOf(chats, nowMs, options);
  const chatIds: string[] = [];
  const queued = new Set<string>();
  for (const chatId of hotIds.concat(cold.map((chat) => chat.chatId))) {
    if (queued.has(chatId)) continue;
    queued.add(chatId);
    chatIds.push(chatId);
  }

  // 会话目录索引：chatId → 会话类型与对端。消息本身不带这两个字段，
  // 而「这条是单聊还是群聊、单聊对面是谁」是判断层分辨「谁在跟我说话」的唯一硬证据，
  // 所以必须在过滤前回填。缺了它，判断层只能靠正文猜 —— 那正是两次误判的成因。
  const chatIndex = new Map<string, ChatSummary>();
  for (const chat of chats) chatIndex.set(chat.chatId, chat);

  const messages: ChatMessage[] = [];
  let failedChats = 0;
  for (const chatId of chatIds) {
    const run = runLark(ctx, argsChatMessages(chatId, window, options));
    if (!run.ok) {
      failedChats += 1;
      continue;
    }
    const summary = chatIndex.get(chatId);
    for (const message of parseMessageOutput(run.stdout)) {
      if (!isCandidate(message, ident, outbound, summonKeywords)) continue;
      // 回填身份三件套：会话类型 / 单聊对端 / 说话人是否 owner。
      // 这三项直接决定判断层的结论，缺一项就等于让 LLM 去猜。
      if (summary !== undefined) {
        message.chatMode = summary.chatMode;
        message.chatPeerOpenId = summary.chatMode === "p2p" ? summary.p2pTargetId : "";
        if (message.chatName === "") message.chatName = summary.name;
      }
      message.senderIsOwner = ident.selfOpenId !== "" && message.senderId === ident.selfOpenId;
      // 召唤标记必须在身份回填之后算：p2p 且对端不是 owner 才有「替谁回复」的落点。
      if (message.senderIsOwner && isOwnerSummon(message.text, summonKeywords)) {
        const peer = message.chatPeerOpenId;
        if (message.chatMode === "p2p" && peer !== "" && peer !== ident.selfOpenId) {
          message.ownerSummon = true;
          message.ownerSummonTarget = peer;
        }
      }
      // 「刚跟他说过话」的机械证据：同会话里本条之前最近一条我方消息（台账）。
      // 它让第 ⑤ 条 (b) 不再依赖 LLM 从单条正文里猜语境 —— 2026-12-14 WW-AA947FDE 就是这么漏的。
      const lastOurs = lastOurMessageBefore(message, outboundHistory);
      if (lastOurs !== null) {
        message.lastOurMessageAt = lastOurs.at;
        message.lastOurMessageMinutesAgo = lastOurs.minutesAgo;
      }
      messages.push(message);
      if (messages.length >= options.maxMessages) break;
    }
    if (messages.length >= options.maxMessages) break;
  }

  // 引用正文在最后统一回填：一次 mget 能覆盖本轮所有回复消息，不必每条消息打一次接口
  // 同时回填「被引用那条是谁发的」+ quoteIsSelf：判断层第 ⑤ 条 (b) 只认这个机械判据。
  resolveQuotes(ctx, messages, ident, outbound);

  return {
    ok: true,
    window: window,
    messages: sortByCreateTime(messages),
    scannedChats: chatIds.length - failedChats,
    hotChats: hotIds.length,
    coldChats: cold.length,
    failedChats: failedChats,
    totalChats: chats.length,
    chatListAttempts: listRun.attempts,
  };
}
