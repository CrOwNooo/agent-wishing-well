// 通知：向需求方飞书单聊投递 Markdown。必须用 --as user —— bot 身份投递会报 230013。

import { runLark } from "./client.ts";
import type { LarkContext } from "./client.ts";

export interface NotifyResult {
  ok: boolean;
  sent: number;
  error?: string;
}

export function argsMessagesSend(openId: string, markdown: string): string[] {
  return ["im", "+messages-send", "--as", "user", "--user-id", openId, "--markdown", markdown];
}

export function notifyRequester(ctx: LarkContext, openId: string, markdown: string): NotifyResult {
  if (openId === "") return { ok: false, sent: 0, error: "需求方 open_id 为空，无法投递" };
  if (markdown === "") return { ok: false, sent: 0, error: "通知内容为空，拒绝发送" };
  const run = runLark(ctx, argsMessagesSend(openId, markdown));
  if (!run.ok) return { ok: false, sent: 0, error: run.error };
  return { ok: true, sent: 1 };
}
