// 发送失败分类与降级（WW-14D21888，2026-12-25 RSI t3）。
//
// 线上实况：外部群（external=true，成员跨租户）里，以 user 身份发群消息必被拒 ——
// lark-cli 回 code 230027 authorization/user_unauthorized「access denied for this operation」。
// 12-25 04:06 的回执因此连发两次（31s / 37s），两次都是同一个 230027；第三次才改发 owner 私聊告警。
// 重试永远无效（这是授权/租户策略，不是抖动），而且需求方一条都收不到。
//
// 所以：识别出 230027（以及明确标注不可重试的 authorization 类失败）后，
// 不再原样重试，改走一次 owner 私聊告警（带 wishId + 需求方 + 原消息 id），并记账 send.blocked。
//
// 为什么不做「先查群是否 external」的预检：群内引用回复（--reply-to）拿不到 chatId，
// 只有 messageId；且预检会让每次群发多打一次接口。失败后分类一次就够，两条路径都覆盖。

export interface SendFailureClass {
  code?: number; // lark-cli 返回的 error.code（取不到就不填）
  subtype?: string;
  // 是否「换条路走」的授权类失败：230027 或 error.type=authorization
  authorization: boolean;
  // 是否值得原样重试：只有 lark-cli 自己标了 retryable:true 才算
  retryable: boolean;
}

// 从 runLark 收进 error 的那段文本里抠出 lark-cli 的 JSON（"Command failed: ...\n{...}"）。
// 抠不出来就返回 undefined —— 分类失败时按「普通失败」处理，绝不猜。
export function parseLarkError(errorText: string): Record<string, unknown> | undefined {
  const start = errorText.indexOf("{");
  if (start < 0) return undefined;
  const body = errorText.slice(start);
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function readErrorField(payload: Record<string, unknown>): Record<string, unknown> | undefined {
  const err = payload["error"];
  if (typeof err !== "object" || err === null || Array.isArray(err)) return undefined;
  return err as Record<string, unknown>;
}

export function classifySendFailure(errorText: string): SendFailureClass {
  const payload = parseLarkError(errorText);
  if (payload === undefined) {
    return { authorization: false, retryable: /"retryable"\s*:\s*true/.test(errorText) };
  }
  const err = readErrorField(payload);
  const rawCode = err?.["code"] ?? payload["code"];
  const code = typeof rawCode === "number" ? rawCode : Number.NaN;
  const subtype = typeof err?.["subtype"] === "string" ? (err["subtype"] as string) : undefined;
  const type = typeof err?.["type"] === "string" ? (err["type"] as string) : "";
  // 只认硬信号：230027，或 type=authorization。文案会变，code/type 不会。
  const authorization = code === 230027 || type === "authorization";
  const retryable = payload["retryable"] === true || (err !== undefined && err["retryable"] === true);
  const out: SendFailureClass = { authorization: authorization, retryable: retryable };
  if (Number.isFinite(code)) out.code = code;
  if (subtype !== undefined) out.subtype = subtype;
  return out;
}

// owner 告警正文：必须写清三件事 —— 哪条需求、谁没收到、原消息是哪条。
// 「需人工转达」这句是给 owner 的行动项：外部群我们发不进去，只有他能补发。
export function ownerAlertMarkdown(input: {
  wishId?: string;
  requester?: string;
  requesterOpenId?: string;
  chatId?: string;
  replyTo?: string;
  code?: number;
  reason?: string;
  excerpt?: string;
}): string {
  const lines: string[] = [];
  lines.push("⚠️ 外部群回执未送达，需人工转达");
  if (input.wishId !== undefined && input.wishId !== "") {
    lines.push("需求：" + input.wishId);
  }
  const who = [input.requester ?? "", input.requesterOpenId ?? ""].filter((s) => s !== "").join(" / ");
  lines.push("需求方：" + (who === "" ? "(未知)" : who));
  if (input.chatId !== undefined && input.chatId !== "") {
    lines.push("目标群：" + input.chatId);
  }
  if (input.replyTo !== undefined && input.replyTo !== "") {
    lines.push("原消息：" + input.replyTo);
  }
  if (input.code !== undefined) {
    lines.push("失败码：" + String(input.code) + (input.reason !== undefined && input.reason !== "" ? "（" + input.reason + "）" : ""));
  }
  if (input.excerpt !== undefined && input.excerpt !== "") {
    lines.push("原回执：" + input.excerpt);
  }
  lines.push("已按「一次告警」处理，不会重试；请你在群里或私聊转达一次。");
  return lines.join("\n");
}
