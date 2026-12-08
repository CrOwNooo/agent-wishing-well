// watch.ts 的纯函数测试：一条飞书请求都不发，只断言命令行与解析结果。

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  argsMessagesMget,
  argsMessagesSearch,
  dropKnown,
  isCandidate,
  isOurQuote,
  isOwnerSummon,
  parseChatList,
  parseMessageOutput,
  parseMessagesMget,
  sliceOf,
  sortByCreateTime,
  sweepMinutes,
  WATCH_DEFAULTS,
  windowOf,
  wishIdOfMessage,
} from "../src/channels/feishu/watch.ts";
import type { ChatMessage, ChatSummary } from "../src/channels/feishu/watch.ts";

function message(patch: Partial<ChatMessage>): ChatMessage {
  return {
    messageId: "om_1",
    chatId: "oc_1",
    chatName: "群",
    senderId: "ou_other",
    senderName: "别人",
    senderType: "user",
    msgType: "text",
    text: "帮我做个成本表",
    createTime: "2026-11-24 15:00",
    position: 1,
    replyTo: "",
    quote: "",
    replyToSenderId: "",
    replyToSenderType: "",
    quoteIsSelf: false,
    chatMode: "group",
    chatPeerOpenId: "",
    senderIsOwner: false,
    ownerSummon: false,
    ownerSummonTarget: "",
    ...patch,
  };
}

test("引用回复：reply_to 只给 id，正文靠 mget 换回来", () => {
  // 工厂形状照抄 +chat-messages-list 实测：回复消息多一个 reply_to（裸 id，没有正文）
  const raw = {
    data: {
      messages: [
        {
          message_id: "om_child",
          chat_id: "oc_1",
          content: "新增一个模块：每日访问人数",
          create_time: "2026-11-24 16:04",
          msg_type: "text",
          reply_to: "om_parent",
          sender: { id: "ou_chen", name: "陈正燕", sender_type: "user" },
        },
      ],
    },
  };
  const parsed = parseMessageOutput(JSON.stringify(raw));
  assert.equal(parsed.length, 1);
  const only = parsed[0];
  assert.ok(only !== undefined);
  assert.equal(only.replyTo, "om_parent");
  assert.equal(only.quote, "");

  const mget = {
    data: {
      messages: [
        {
          message_id: "om_parent",
          content: "青岛银行看板已按您 11:38 的意见完成修改（返工版已上线）",
          create_time: "2026-11-24 15:40",
          sender: { id: "ou_bot", name: "张三", sender_type: "user" },
        },
      ],
    },
  };
  const quotes = parseMessagesMget(JSON.stringify(mget));
  const quoted = quotes.get("om_parent");
  assert.ok(quoted !== undefined);
  assert.equal(quoted.text, "张三：青岛银行看板已按您 11:38 的意见完成修改（返工版已上线）");
  assert.equal(quoted.senderId, "ou_bot", "被引用那条的发送者 id 必须一起带出来：第 ⑤ 条 (b) 要靠它核对");
  assert.equal(quoted.senderType, "user");
  assert.deepEqual(argsMessagesMget(["om_parent"]).slice(0, 4), ["im", "+messages-mget", "--as", "user"]);
});

test("windowOf：右端留 settle 分钟，窗口宽度等于 windowMinutes", () => {
  const window = windowOf("2026-11-24T15:30:00+08:00", WATCH_DEFAULTS);
  const now = Date.parse("2026-11-24T15:30:00+08:00");
  assert.equal(Date.parse(window.endIso), now - WATCH_DEFAULTS.settleMinutes * 60000);
  assert.equal(
    Date.parse(window.endIso) - Date.parse(window.startIso),
    WATCH_DEFAULTS.windowMinutes * 60000,
  );
});

test("windowOf：时间串解析不了就直接抛错，不允许静默扫一个空窗口", () => {
  assert.throws(() => windowOf("不是时间", WATCH_DEFAULTS));
});

test("argsMessagesSearch：固定用户身份、跨会话、排除机器人、跳过 reactions", () => {
  const window = windowOf("2026-11-24T15:30:00+08:00", WATCH_DEFAULTS);
  const args = argsMessagesSearch(window, WATCH_DEFAULTS);
  assert.deepEqual(args, [
    "im", "+messages-search",
    "--as", "user",
    "--start", window.startIso,
    "--end", window.endIso,
    "--exclude-sender-type", "bot",
    "--page-size", "50",
    "--page-all",
    "--page-limit", "10",
    "--no-reactions",
    "--json",
  ]);
});

test("parseMessageOutput：读出消息与发送者，忽略 _notice，坏形状返回空", () => {
  const stdout = JSON.stringify({
    ok: true,
    identity: "user",
    data: {
      messages: [
        {
          message_id: "om_aaa",
          chat_id: "oc_1",
          chat_name: "产品群",
          msg_type: "text",
          content: "能不能加一个导出",
          create_time: "2026-11-24 15:01",
          sender: { id: "ou_x", name: "小王", sender_type: "user" },
        },
        { chat_id: "oc_1" },
      ],
    },
    _notice: { update: { latest: "9.9.9" } },
  });
  const messages = parseMessageOutput(stdout);
  assert.equal(messages.length, 1);
  const [first] = messages;
  assert.ok(first);
  assert.equal(first.messageId, "om_aaa");
  assert.equal(first.chatName, "产品群");
  assert.equal(first.senderName, "小王");
  assert.equal(first.text, "能不能加一个导出");
  assert.deepEqual(parseMessageOutput("{坏 JSON"), []);
  assert.deepEqual(parseMessageOutput(JSON.stringify({ data: { messages: "x" } })), []);
});

// 召唤词现在是部署可配的（persona.summonKeywords），测试里显式传一份，
// 顺带证明「换名字的人不会被原作者的名字命中」。
const KW = ["测试助手", "测试助手2", "许愿池"];

test("isCandidate：自己发的、机器人、空文本、非文本类型都不算候选", () => {
  assert.equal(isCandidate(message({}), "ou_self"), true);
  assert.equal(isCandidate(message({ senderId: "ou_self" }), "ou_self"), false);
  // owner 自己的话只在「点名召唤」时放行
  assert.equal(isCandidate(message({ senderId: "ou_self", text: "测试助手大人，救救她" }), "ou_self", KW), true);
  assert.equal(isCandidate(message({ senderId: "ou_self", text: "去测试助手许愿池许个愿" }), "ou_self", KW), true);
  assert.equal(isCandidate(message({ senderId: "ou_self", text: "这个数据跑一下" }), "ou_self", KW), false);
  assert.equal(isCandidate(message({ senderType: "bot" }), "ou_self", KW), false);
  assert.equal(isCandidate(message({ text: "   " }), "ou_self", KW), false);
  assert.equal(isCandidate(message({ msgType: "image" }), "ou_self", KW), false);
  assert.equal(isCandidate(message({ senderId: "" }), "ou_self", KW), false);
  // 换了召唤词之后，原作者的词不再命中 —— 这是分享给别人时最容易静默失效的一条。
  assert.equal(isCandidate(message({ senderId: "ou_self", text: "测试助手大人，救救她" }), "ou_self", ["阿甲", "许愿池"]), false);
  assert.equal(isCandidate(message({ senderId: "ou_self", text: "阿甲大人，救救她" }), "ou_self", ["阿甲", "许愿池"]), true);
});

test("isOwnerSummon：点名召唤词才算，普通指令不算", () => {
  assert.equal(isOwnerSummon("测试助手大人，救救她", KW), true);
  assert.equal(isOwnerSummon("去测试助手许愿池，向测试助手大人许个愿", KW), true);
  assert.equal(isOwnerSummon("许愿池里这条撤回", KW), true);
  assert.equal(isOwnerSummon("测试助手", KW), true);
  assert.equal(isOwnerSummon("某总，这个表跑一下", KW), false);
  // 我们自己以 owner 身份发出的系统通知（tick 收口/催办）正文里带「许愿池」，
  // 必须靠前缀排除，否则每轮都会被当成召唤重新建单。
  assert.equal(isOwnerSummon("【许愿池】「发送汇率到邮件」过了验收期，已自动标记为已完成。", KW), false);
  assert.equal(isOwnerSummon("【许愿池】已收到，已排期：xxx（WW-12345678）", KW), false);
  assert.equal(isOwnerSummon("", KW), false);
  assert.equal(isOwnerSummon("   ", KW), false);
  // 自定义词表：只认配的那些。
  assert.equal(isOwnerSummon("阿甲大人，救救她", ["阿甲", "许愿池"]), true);
  assert.equal(isOwnerSummon("测试助手大人，救救她", ["阿甲", "许愿池"]), false);
  // 不给词表时回落到内置兜底表，不能因为没配就变成「永远不命中」。
  assert.equal(isOwnerSummon("许愿池里这条撤回"), true);
});

test("sortByCreateTime：按分钟时间升序，同分钟按 message_id 稳定排序", () => {
  const sorted = sortByCreateTime([
    message({ messageId: "om_b", createTime: "2026-11-24 15:05" }),
    message({ messageId: "om_a", createTime: "2026-11-24 15:01" }),
    message({ messageId: "om_c", createTime: "2026-11-24 15:01" }),
  ]);
  assert.deepEqual(sorted.map((m) => m.messageId), ["om_a", "om_c", "om_b"]);
});

test("dropKnown：已经入池的候选被丢掉，其余原样保留", () => {
  const known = wishIdOfMessage("om_aaa");
  const left = dropKnown(
    [message({ messageId: "om_aaa" }), message({ messageId: "om_bbb" })],
    [known],
  );
  assert.deepEqual(left.map((m) => m.messageId), ["om_bbb"]);
  assert.deepEqual(dropKnown([message({ messageId: "om_aaa" })], []).length, 1);
});

test("wishIdOfMessage：同一条消息永远同一个 id，不同消息不同 id", () => {
  const first = wishIdOfMessage("om_aaa");
  assert.equal(first, wishIdOfMessage("om_aaa"));
  assert.equal(first.startsWith("WW-"), true);
  assert.equal(first.length, 11);
  assert.notEqual(first, wishIdOfMessage("om_bbb"));
});
test("parseChatList：读出会话目录，chat_mode 区分 p2p/群，坏形状返回空", () => {
  const stdout = JSON.stringify({
    ok: true,
    data: {
      chats: [
        { chat_id: "oc_1", chat_mode: "group", name: "产品群" },
        { chat_id: "oc_2", chat_mode: "p2p", p2p_target_id: "ou_x" },
        { name: "没有 id" },
      ],
    },
  });
  const chats = parseChatList(stdout);
  assert.equal(chats.length, 2);
  const [first] = chats;
  assert.ok(first);
  assert.equal(first.chatMode, "group");
  const second = chats[1];
  assert.ok(second);
  assert.equal(second.p2pTargetId, "ou_x");
  assert.deepEqual(parseChatList("不是 JSON"), []);
});

test("sliceOf：分片序号由时钟推导，同一分钟稳定、下一分钟换片，转完一轮回到起点", () => {
  const chats: ChatSummary[] = [];
  for (let i = 0; i < 50; i++) {
    chats.push({ chatId: "oc_" + String(i), chatMode: "p2p", name: "", p2pTargetId: "" });
  }
  const options = { ...WATCH_DEFAULTS, chatsPerSlice: 20, sliceMinutes: 1 };
  const minute = 60000;
  // 50 个会话、每片 20 → 3 片；第 1000 分钟落在第 1 片（1000 % 3）
  const first = sliceOf(chats, 1000 * minute, options).map((c) => c.chatId);
  assert.deepEqual(first, sliceOf(chats, 1000 * minute, options).map((c) => c.chatId));
  assert.equal(first.length, 20);
  assert.equal(first[0], "oc_20");
  assert.equal(first[19], "oc_39");
  const later = sliceOf(chats, 1001 * minute, options).map((c) => c.chatId);
  assert.equal(later[0], "oc_40");
  assert.equal(later.length, 10); // 最后一片不满
  assert.deepEqual(sliceOf(chats, 1003 * minute, options).map((c) => c.chatId), first); // 1003 % 3 与 1000 % 3 同片
  assert.deepEqual(sliceOf([], 1000 * minute, options), []);
});

test("sweepMinutes：窗口必须罩得住一轮分片，否则冷会话在两次访问之间漏消息", () => {
  const options = { ...WATCH_DEFAULTS, chatsPerSlice: 20, sliceMinutes: 1 };
  assert.equal(sweepMinutes(578, options), 29);
  assert.equal(sweepMinutes(20, options), 1);
  assert.ok(WATCH_DEFAULTS.windowMinutes > sweepMinutes(578, WATCH_DEFAULTS));
  // 与 /loop 节奏的硬耦合：切片步长必须等于 loop 间隔，否则一轮会跳过整片会话
  assert.equal(WATCH_DEFAULTS.sliceMinutes, 5);
  assert.equal(sweepMinutes(578, WATCH_DEFAULTS), 50);
  assert.ok(WATCH_DEFAULTS.windowMinutes > sweepMinutes(578, WATCH_DEFAULTS), "窗口必须罩得住一整轮分片");
});

// ── 2026-12-08 WW-C9DCFC5D：回复「别人家应用」发的卡片，不许算成「对我们在说话」 ──
// 真实经过：李文豪在群「MC对账T+1」回了一句「MTE迁移订单缺失字段，现在处理」，
// reply_to 指向的是**另一个应用**（MC对账字段巡检 cli_c08abc…）当天自动发的巡检卡片。
// 那条卡片不是我们发的、群里也没有小王虾，判断层却因为「回复了某张卡片」把第 ⑤ 条 (b) 判成成立。
const SELF_APP = "cli_a92fcc4d2338dbdb";
const SELF_OPEN = "ou_self";

test("isOurQuote：只有我们自己 app 发的、或 owner 身份带我们固定话术的引用才算数", () => {
  // 我们自己 app 发的卡片 → 算
  assert.equal(isOurQuote({ text: "小王虾：巡检结果", senderId: SELF_APP, senderType: "app" }, SELF_APP, SELF_OPEN), true);
  // 别人家 app 发的巡检卡片 → 不算（这就是 WW-C9DCFC5D 的那条）
  assert.equal(
    isOurQuote({ text: "MC对账字段巡检：<card>", senderId: "cli_c08abc1da138d00f", senderType: "app" }, SELF_APP, SELF_OPEN),
    false,
  );
  // 同事说的话 → 不算
  assert.equal(isOurQuote({ text: "李文豪：现在处理", senderId: "ou_liwenhao", senderType: "user" }, SELF_APP, SELF_OPEN), false);
  // owner 本人身份、但正文是我们发的回执话术（--as user 发出去的）→ 算
  assert.equal(isOurQuote({ text: "王冠：已收到，已排期：核查 P00123（WW-1BB4CBCE）", senderId: SELF_OPEN, senderType: "user" }, SELF_APP, SELF_OPEN), true);
  assert.equal(isOurQuote({ text: "王冠：【许愿池】「X」过了验收期", senderId: SELF_OPEN, senderType: "user" }, SELF_APP, SELF_OPEN), true);
  // owner 本人随口说的话 → 不算（那不是「我们的产出」）
  assert.equal(isOurQuote({ text: "王冠：这个数据跑一下", senderId: SELF_OPEN, senderType: "user" }, SELF_APP, SELF_OPEN), false);
  // 取不到被引用那条 → 不算（找不到证据就是不算，与第 ⑤ 条同一个原则）
  assert.equal(isOurQuote(undefined, SELF_APP, SELF_OPEN), false);
  // 旧配置没写 selfAppId 时保持旧行为，不静默变成「永不命中」
  assert.equal(isOurQuote({ text: "x：y", senderId: "cli_any", senderType: "app" }, "", SELF_OPEN), true);
});

test("isCandidate：别人家 app 发的播报/卡片不进判断层", () => {
  assert.equal(isCandidate(message({ senderType: "app", senderId: "cli_c08abc1da138d00f" }), "ou_self"), false);
  // 我们自己 app 发的同样不算「人提的需求」
  assert.equal(isCandidate(message({ senderType: "app", senderId: SELF_APP }), "ou_self"), false);
});
