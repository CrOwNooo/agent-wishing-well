// 通知：向需求方飞书单聊投递 Markdown。必须用 --as user —— bot 身份投递会报 230013。
//
// 发出去了还要**记账**：--as user 发出去的消息，在飞书里与 owner 亲手打的字完全无法区分
// （没有字段标记「应用代发」），所以「这条是不是我们发的」只能靠发送时登记 message_id。
// 这就是 identity.ts / log.ts 里那本发件台账的写入点 —— 发送即登记，不依赖任何人记得。
// 不记账的后果是实测过的：我们自己发的验收通知被当成别人说的话，活被重做一遍。

import { runLark } from "./client.ts";
import type { LarkContext } from "./client.ts";
import { appendOutbound } from "../../log.ts";

export interface NotifyResult {
  ok: boolean;
  sent: number;
  messageId?: string; // 发出去了才有：台账的查表键
  error?: string;
}

export function argsMessagesSend(openId: string, markdown: string): string[] {
  return ["im", "+messages-send", "--as", "user", "--user-id", openId, "--markdown", markdown];
}

// 群内引用回复：lark-cli 的 +messages-send **没有** --reply-to 这个 flag（1.0.93 实测报
// unknown flag "--reply-to"），引用回复只能走 +messages-reply --message-id <om_…>。
// 2026-12-24 RSI t3（WW-E2983D3D）：把不存在的 flag 传给 lark-cli，群内回执必失败。
export function argsMessagesReply(messageId: string, markdown: string): string[] {
  return ["im", "+messages-reply", "--as", "user", "--message-id", messageId, "--markdown", markdown];
}

// 从发送结果里取 message_id。lark-cli 的返回形状会随版本漂移（顶层 / data 里都见过），
// 所以两种都认；取不到就返回空串 —— 台账记不上顶多退化成话术兜底，不能让发送本身失败。
export function parseSendResult(stdout: string): { messageId: string; chatId: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { messageId: "", chatId: "" };
  }
  const pick = (source: unknown): { messageId: string; chatId: string } => {
    if (typeof source !== "object" || source === null) return { messageId: "", chatId: "" };
    const fields = source as Record<string, unknown>;
    const messageId = fields["message_id"] ?? fields["messageId"];
    const chatId = fields["chat_id"] ?? fields["chatId"];
    return {
      messageId: typeof messageId === "string" ? messageId : "",
      chatId: typeof chatId === "string" ? chatId : "",
    };
  };
  const top = pick(parsed);
  if (top.messageId !== "") return top;
  if (typeof parsed === "object" && parsed !== null) {
    return pick((parsed as Record<string, unknown>)["data"]);
  }
  return { messageId: "", chatId: "" };
}

export interface NotifyOptions {
  dataDir?: string; // 给了才登记发件台账
  kind?: string; // "notify"（默认）| "delivery"
}

export function notifyRequester(ctx: LarkContext, openId: string, markdown: string, options: NotifyOptions = {}): NotifyResult {
  if (openId === "") return { ok: false, sent: 0, error: "需求方 open_id 为空，无法投递" };
  if (markdown === "") return { ok: false, sent: 0, error: "通知内容为空，拒绝发送" };
  const run = runLark(ctx, argsMessagesSend(openId, markdown));
  if (!run.ok) return { ok: false, sent: 0, error: run.error };
  const sent = parseSendResult(run.stdout);
  if (options.dataDir !== undefined && sent.messageId !== "") {
    appendOutbound(options.dataDir, {
      ts: new Date().toISOString(),
      messageId: sent.messageId,
      chatId: sent.chatId !== "" ? sent.chatId : openId,
      kind: options.kind ?? "notify",
    });
  }
  const result: NotifyResult = { ok: true, sent: 1 };
  if (sent.messageId !== "") result.messageId = sent.messageId;
  return result;
}
