// 交付核对：回答一个确定性的问题 ——「这条需求之后，我们是不是已经在某个会话里交付过了？」
//
// 为什么必须由代码回答，而不是写在 prompt 里让 LLM 每轮自己查：
// 2026-12-01 修过一次（commit 1d1fbc7，第 3.5 步），只让监控「入池后看一眼同一个会话最近 5 条」。
// 2026-12-02 同一个 bug 又出现，因为交付发生在**另一个会话**：
//   同事丁 11:45 在单聊问「N00188 梯度价 300.5711 vs 成本表 297.9931」，
//   11:50 / 11:54 我们已经在「财务导数专用」群里把 N00188 核查和 O 列归因都交付了，
//   11:52 监控还是给她私聊发了「已收到，已排期（WW-1BB4CBCE）」。
// 单聊里当然没有 app 交付 —— 只查「该会话」必然查不到。所以核对要跨会话：
// 按消息里的关键词（N00188 这类编码）搜我们自己在消息之后发的消息，并且要求命中的会话里有这位需求方。
//
// 判据全部是机械的：不发消息、不写表，只回一份证据。admit 拿它决定新行落「已排期」还是「待验收」。

import { runLark } from "./client.ts";
import type { LarkContext } from "./client.ts";
import { parseChatList, parseMessageOutput } from "./watch.ts";
import type { ChatMessage, ChatSummary } from "./watch.ts";

// 往前看多久：需求方上午提、我们十分钟后交付是常态；隔天再命中同一关键词就多半是另一件事了
export const DELIVERY_WINDOW_HOURS = 12;

// 关键词提取：先编码（N00188 / C03034），再长数字小数（300.5711），最后长英文词。
// 一条消息最多取 2 个词去搜 —— 搜太多轮会把一轮巡检拖慢，也更容易撞上无关的旧交付。
export const MAX_SEARCH_TOKENS = 2;

const TOKEN_PATTERNS: RegExp[] = [
  /\b[A-Z]{1,3}\d{3,8}\b/g,
  /\d{4,}\.\d{1,8}/g,
  /\b[A-Za-z][A-Za-z0-9_]{3,}\b/g,
];

// 这些是我们的「回执」，不是交付：命中它们说明只说了「收到」，活还没做
const RECEIPT_PATTERNS: RegExp[] = [
  /^已收到[，,]?\s*已排期/,
  /已入池排期/,
  /^已收到[。！!]?$/,
  /^收到[。！!]?$/,
  /New session started/i,
];

// 只有这几种消息类型可能是交付物；interactive 卡片（别的 agent 的播报）不算
const SUBSTANTIVE_TYPES: string[] = ["file", "image", "media", "audio", "video", "post", "text"];

export function extractTokens(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const pattern of TOKEN_PATTERNS) {
    const matches = text.match(pattern);
    if (matches === null) continue;
    for (const match of matches) {
      const token = match.trim();
      if (token === "" || seen.has(token)) continue;
      seen.add(token);
      out.push(token);
      if (out.length >= MAX_SEARCH_TOKENS) return out;
    }
  }
  return out;
}

export function isReceipt(text: string): boolean {
  const trimmed = text.trim();
  for (const pattern of RECEIPT_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }
  return false;
}

// 交付的机械判据：附件/图片直接算；文字要够长或带链接，且不能是回执
export function isSubstantive(msgType: string, text: string): boolean {
  if (SUBSTANTIVE_TYPES.indexOf(msgType) < 0) return false;
  if (msgType === "file" || msgType === "image" || msgType === "media" || msgType === "audio" || msgType === "video") {
    return true;
  }
  const body = text.trim();
  if (body === "") return false;
  if (isReceipt(body)) return false;
  if (/<file\s/.test(body)) return true;
  if (/https?:\/\//.test(body)) return true;
  return body.length >= 40;
}

export interface SourceMessage {
  messageId: string;
  chatId: string;
  chatName: string;
  senderId: string;
  senderName: string;
  senderType: string;
  msgType: string;
  text: string;
  createTime: string; // "YYYY-MM-DD HH:mm"（本机时区，分钟精度）
  position: number; // 会话内消息序号（同一分钟内的先后靠它，跨会话不可比）
}

export interface DeliveryHit {
  chatId: string;
  chatName: string;
  messageId: string;
  createTime: string;
  msgType: string;
  snippet: string;
  // same-chat = 就在提问的那个会话里交付的；cross-chat = 同一个人所在的其他会话里交付的
  via: "same-chat" | "cross-chat";
}

export interface DeliveryProbe {
  ok: boolean;
  hit?: DeliveryHit;
  tokens: string[];
  searchedChats: number;
  // 检索范围：给了需求方 open_id 才能跨会话找；没给就只看了提问那个会话。
  // 显式回报它，是因为「没命中」在两种范围下含义完全不同，不能让人误以为已经查全了。
  scope: "cross-chat" | "same-chat-only";
  // 部分检索失败：没命中不能当成「确实没交付」
  partial?: boolean;
  partialError?: string;
  error?: string;
}

export function argsMessageMget(messageIds: string[]): string[] {
  return ["im", "+messages-mget", "--as", "user", "--message-ids", messageIds.join(","), "--no-reactions", "--json"];
}

export function argsMessagesSearchBySender(token: string, startIso: string, endIso: string, pageSize: number): string[] {
  return [
    "im", "+messages-search",
    "--as", "user",
    "--query", token,
    "--sender-type", "bot",
    "--start", startIso,
    "--end", endIso,
    "--page-size", String(pageSize),
    "--no-reactions",
    "--json",
  ];
}

export function argsChatMessagesAfter(chatId: string, startIso: string, endIso: string, pageSize: number): string[] {
  return [
    "im", "+chat-messages-list",
    "--as", "user",
    "--chat-id", chatId,
    "--start", startIso,
    "--end", endIso,
    "--order", "asc",
    "--page-size", String(pageSize),
    "--no-reactions",
    "--json",
  ];
}

export function argsChatsOfMember(openId: string, pageSize: number): string[] {
  return [
    "im", "+chat-search",
    "--as", "user",
    "--member-ids", openId,
    "--page-size", String(pageSize),
    "--format", "json",
  ];
}

// 查我们自己的 app id（cli_…）。配置里没写时现场问 lark-cli，问到就缓存在进程内：
// 一轮巡检可能核对多条，没必要每条都打一次。查不到就返回空串，调用方退化成旧行为。
let cachedAppId = "";

export function discoverSelfAppId(ctx: LarkContext): string {
  if (cachedAppId !== "") return cachedAppId;
  const run = runLark(ctx, ["auth", "status", "--format", "json"]);
  if (!run.ok) return "";
  try {
    const parsed: unknown = JSON.parse(run.stdout);
    if (typeof parsed !== "object" || parsed === null) return "";
    const appId = (parsed as Record<string, unknown>)["appId"];
    if (typeof appId === "string" && appId !== "") {
      cachedAppId = appId;
      return appId;
    }
  } catch {
    return "";
  }
  return "";
}

// "2026-12-02 11:45" → "2026-12-02T11:45:00+08:00"。飞书给的是本机时区、不带偏移，
// 而 lark-cli 不带偏移时会按自己的规则猜，容易偏 8 小时 —— 必须显式补上。
export function toIsoWithOffset(local: string): string {
  const normalized = local.indexOf("T") >= 0 ? local : local.replace(" ", "T");
  const withSeconds = normalized.length === 16 ? normalized + ":00" : normalized;
  const date = new Date(withSeconds);
  if (!Number.isFinite(date.getTime())) return local;
  return isoOfMs(date.getTime());
}

// 毫秒 → 带本机偏移的 ISO。lark-cli 对 Z 结尾的时间处理不一致（实测会返回空结果），
// 所以时间窗两端一律用显式偏移，不用 toISOString()。
export function isoOfMs(ms: number): string {
  const date = new Date(ms);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const pad = (value: number): string => (value < 10 ? "0" + String(value) : String(value));
  return (
    String(date.getFullYear()) + "-" + pad(date.getMonth() + 1) + "-" + pad(date.getDate()) +
    "T" + pad(date.getHours()) + ":" + pad(date.getMinutes()) + ":" + pad(date.getSeconds()) +
    sign + pad(Math.floor(abs / 60)) + ":" + pad(abs % 60)
  );
}

export function parseSourceMessage(stdout: string): SourceMessage | undefined {
  const messages = parseMessageOutput(stdout);
  const first = messages[0];
  if (first === undefined) return undefined;
  return {
    messageId: first.messageId,
    chatId: first.chatId,
    chatName: first.chatName,
    senderId: first.senderId,
    senderName: first.senderName,
    senderType: first.senderType,
    msgType: first.msgType,
    text: first.text,
    createTime: first.createTime,
    position: first.position,
  };
}

function snippetOf(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max) + "…" : flat;
}

// 「之后」的判定：分钟精度不够用 —— 「问完 20 秒就交付」正是最常见的形态。
// 同一会话内优先比 message_position（单调递增）；跨会话没有可比的序号，只能比分钟，
// 并且同一分钟一律算「之后」（宁可疑命中，也不漏掉刚交付的活）。
export function isAfterSource(source: SourceMessage, candidate: ChatMessage): boolean {
  if (candidate.createTime !== source.createTime) return candidate.createTime > source.createTime;
  if (candidate.chatId === source.chatId && source.position > 0 && candidate.position > 0) {
    return candidate.position > source.position;
  }
  return true;
}

// 「是我们发的」：必须是 app 身份，且给了 selfAppId 时还要对得上那个 app。
// 只看 sender_type=app 是不够的 —— 系统推送、别的 agent 的播报都是 app，
// 把它们当成「我们的交付」会直接造出假命中（那比漏判更糟：活会没人干）。
export function isOurMessage(candidate: ChatMessage, selfAppId: string): boolean {
  if (candidate.senderType !== "app") return false;
  if (selfAppId === "") return true; // 旧配置没写 selfAppId 时保持旧行为，不静默变成「永不命中」
  return candidate.senderId === selfAppId;
}

// 从候选里挑一条交付证据：必须晚于提问、必须是 app 发的、必须有实质内容，
// 且会话要么就是提问那个，要么需求方本人也在里面（否则是别人的活）。
// 取最早的一条：同一件事第一次交付的时间点，才是「这件事已经做过了」的证据。
export function pickDelivery(
  source: SourceMessage,
  candidates: ChatMessage[],
  requesterChatIds: Set<string>,
  chatNames: Map<string, string>,
  selfAppId: string = "",
): DeliveryHit | undefined {
  let best: DeliveryHit | undefined;
  for (const candidate of candidates) {
    if (candidate.messageId === source.messageId) continue;
    if (!isOurMessage(candidate, selfAppId)) continue;
    if (!isAfterSource(source, candidate)) continue;
    if (!isSubstantive(candidate.msgType, candidate.text)) continue;
    const sameChat = candidate.chatId === source.chatId;
    if (!sameChat && !requesterChatIds.has(candidate.chatId)) continue;
    const name = candidate.chatName !== "" ? candidate.chatName : (chatNames.get(candidate.chatId) ?? "");
    const hit: DeliveryHit = {
      chatId: candidate.chatId,
      chatName: name,
      messageId: candidate.messageId,
      createTime: candidate.createTime,
      msgType: candidate.msgType,
      snippet: snippetOf(candidate.text, 120),
      via: sameChat ? "same-chat" : "cross-chat",
    };
    if (best === undefined || hit.createTime < best.createTime) best = hit;
  }
  return best;
}

// 主入口：给一条消息 id 和需求方 open_id，回答「之后有没有交付」。
// 任何一步读失败都不抛异常：admit 不该因为核对读不到就把需求挡在门外；
// 但失败要在返回值里说清楚（ok:false + error），由调用方留痕。
export function probeDelivery(
  ctx: LarkContext,
  messageId: string,
  requesterOpenId: string,
  nowIso: string,
  windowHours: number = DELIVERY_WINDOW_HOURS,
  selfAppId: string = "",
): DeliveryProbe {
  const empty: DeliveryProbe = { ok: false, tokens: [], searchedChats: 0, scope: "same-chat-only" };
  const sourceRun = runLark(ctx, argsMessageMget([messageId]));
  if (!sourceRun.ok) return { ...empty, error: sourceRun.error ?? "读取原消息失败" };
  const source = parseSourceMessage(sourceRun.stdout);
  if (source === undefined) return { ...empty, error: "原消息不存在或不可读：" + messageId };
  if (source.createTime === "") return { ...empty, error: "原消息没有时间，无法界定核对窗口" };

  const tokens = extractTokens(source.text);
  // app id：配置优先，没配就现场问一次（缓存在进程内）
  const appId = selfAppId !== "" ? selfAppId : discoverSelfAppId(ctx);
  const startIso = toIsoWithOffset(source.createTime);
  const windowEnd = Date.parse(startIso) + windowHours * 3600000;
  const nowMs = Date.parse(nowIso);
  const endMs = Number.isFinite(nowMs) && nowMs < windowEnd ? nowMs : windowEnd;
  const endIso = isoOfMs(endMs);

  const candidates: ChatMessage[] = [];
  const seen = new Set<string>();
  const chatNames = new Map<string, string>();
  const requesterChatIds = new Set<string>();
  let searchedChats = 0;
  let attempts = 0;
  let failures = 0;
  let lastError = "";

  // ① 需求方所在的会话（含提问那个）：跨会话交付只有落在他自己看得见的会话里才算数
  if (requesterOpenId !== "") {
    const memberRun = runLark(ctx, argsChatsOfMember(requesterOpenId, 100));
    if (memberRun.ok) {
      const chats: ChatSummary[] = parseChatList(memberRun.stdout);
      for (const chat of chats) {
        requesterChatIds.add(chat.chatId);
        if (chat.name !== "") chatNames.set(chat.chatId, chat.name);
      }
    } else {
      // 拿不到「需求方在哪些会话里」就只能退化成只看提问会话 —— 必须让调用方知道这次核对不完整，
      // 否则「未命中」会被当成「确实没交付」。
      failures += 1;
      lastError = memberRun.error ?? "读取需求方所在会话失败";
    }
  }
  requesterChatIds.add(source.chatId);

  // ② 关键词搜：这是我们自己发的消息，所以 --sender-type bot（agent 自己是 app 身份）
  for (const token of tokens) {
    attempts += 1;
    const run = runLark(ctx, argsMessagesSearchBySender(token, startIso, endIso, 20));
    if (!run.ok) {
      failures += 1;
      lastError = run.error ?? "按关键词搜消息失败";
      continue;
    }
    searchedChats += 1;
    for (const message of parseMessageOutput(run.stdout)) {
      if (seen.has(message.messageId)) continue;
      seen.add(message.messageId);
      if (message.chatName !== "") chatNames.set(message.chatId, message.chatName);
      candidates.push(message);
    }
  }

  // ③ 提问会话本身：关键词可能对不上（交付时没复述编码），会话内直接看更可靠
  attempts += 1;
  const chatRun = runLark(ctx, argsChatMessagesAfter(source.chatId, startIso, endIso, 50));
  if (chatRun.ok) {
    searchedChats += 1;
    for (const message of parseMessageOutput(chatRun.stdout)) {
      if (seen.has(message.messageId)) continue;
      seen.add(message.messageId);
      if (message.chatName !== "") chatNames.set(message.chatId, message.chatName);
      candidates.push(message);
    }
  } else {
    failures += 1;
    lastError = chatRun.error ?? "读取提问会话消息失败";
  }

  // 一次都没成功 = 没核对成。绝不能报 ok:true + 未命中 —— 那会让 admit 以为「确实没交付」。
  if (attempts > 0 && searchedChats === 0) {
    return { ...empty, tokens: tokens, error: lastError === "" ? "交付核对全部失败" : lastError };
  }

  const hit = pickDelivery(source, candidates, requesterChatIds, chatNames, appId);
  const probe: DeliveryProbe = {
    ok: true,
    tokens: tokens,
    searchedChats: searchedChats,
    scope: requesterOpenId === "" ? "same-chat-only" : "cross-chat",
  };
  // 部分失败也要说：这次核对是「不完整」的，不能当「查全了、确实没交付」
  if (failures > 0) {
    probe.partial = true;
    probe.partialError = lastError;
  }
  if (hit !== undefined) probe.hit = hit;
  return probe;
}

// 写进表里那一行的交付说明：让回看的人一眼看到「哪次、在哪个会话、交付了什么」
export function deliveryReply(hit: DeliveryHit): string {
  const where = hit.chatName === "" ? hit.chatId : hit.chatName;
  return "群内已交付：已在本需求提出后于「" + where + "」" + hit.createTime + " 交付（" + hit.msgType + "，message " + hit.messageId + "）：" + hit.snippet;
}
