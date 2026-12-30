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
  lastOurMessageBefore,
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
    lastOurMessageAt: "",
    lastOurMessageMinutesAgo: null,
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

// 身份入参：selfAppId 空 + selfOpenId = 测试里的「我们自己」；台账一律空集（这批断言与台账无关）。
const IDENT = { selfAppId: "", selfOpenId: "ou_self" };
const NO_LEDGER = new Set<string>();

test("isCandidate：自己发的、机器人、空文本、非文本类型都不算候选", () => {
  assert.equal(isCandidate(message({}), IDENT, NO_LEDGER), true);
  assert.equal(isCandidate(message({ senderId: "ou_self" }), IDENT, NO_LEDGER), false);
  // owner 自己的话只在「点名召唤」时放行
  assert.equal(isCandidate(message({ senderId: "ou_self", text: "测试助手大人，救救她" }), IDENT, NO_LEDGER, KW), true);
  assert.equal(isCandidate(message({ senderId: "ou_self", text: "去测试助手许愿池许个愿" }), IDENT, NO_LEDGER, KW), true);
  assert.equal(isCandidate(message({ senderId: "ou_self", text: "这个数据跑一下" }), IDENT, NO_LEDGER, KW), false);
  assert.equal(isCandidate(message({ senderType: "bot" }), IDENT, NO_LEDGER, KW), false);
  assert.equal(isCandidate(message({ text: "   " }), IDENT, NO_LEDGER, KW), false);
  assert.equal(isCandidate(message({ msgType: "image" }), IDENT, NO_LEDGER, KW), false);
  assert.equal(isCandidate(message({ senderId: "" }), IDENT, NO_LEDGER, KW), false);
  // 换了召唤词之后，原作者的词不再命中 —— 这是分享给别人时最容易静默失效的一条。
  assert.equal(isCandidate(message({ senderId: "ou_self", text: "测试助手大人，救救她" }), IDENT, NO_LEDGER, ["阿甲", "许愿池"]), false);
  assert.equal(isCandidate(message({ senderId: "ou_self", text: "阿甲大人，救救她" }), IDENT, NO_LEDGER, ["阿甲", "许愿池"]), true);
});

// 2026-12-08「全部补上」：我们自己 --as user 发出去的回执/通知也必须被认出来并排除。
// 少了这条，每轮巡检都会把「已收到，已排期（WW-…）」当成新需求重新建单。
test("isCandidate：我们自己 --as user 发出的回执不进判断层（台账与话术两条路都认）", () => {
  const receipt = "已收到，已排期：核查 P00001（WW-1BB4CBCE）。任务最迟 5 分钟内开工。";
  // ① 台账命中：正文里连话术都没有（交付文件就是这样），也必须认出来
  assert.equal(
    isCandidate(message({ messageId: "om_ledger", senderId: "ou_self", senderType: "user", text: "<file key=\"k\"/>" }), IDENT, new Set(["om_ledger"])),
    false,
    "台账登记过的是我们发的，不能当成人提的需求",
  );
  // ② 台账没有（历史消息）：靠固定话术兜底
  assert.equal(isCandidate(message({ senderId: "ou_self", senderType: "user", text: receipt }), IDENT, NO_LEDGER), false);
  // ③ owner 亲手打的一句普通话，没有话术、也不在台账 → 仍然按「owner 的话只在点名召唤时放行」处理
  assert.equal(isCandidate(message({ senderId: "ou_self", senderType: "user", text: "这个数据跑一下" }), IDENT, NO_LEDGER), false);
  // ④ 同事说的话照常是候选
  assert.equal(isCandidate(message({ senderId: "ou_other", senderType: "user", text: "帮我查一下 P00001" }), IDENT, NO_LEDGER), true);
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
// 真实经过：同事甲在群「对账T+1」回了一句「MTE迁移订单缺失字段，现在处理」，
// reply_to 指向的是**另一个应用**（对账字段巡检 cli_c08abc…）当天自动发的巡检卡片。
// 那条卡片不是我们发的、群里也没有小王虾，判断层却因为「回复了某张卡片」把第 ⑤ 条 (b) 判成成立。
const SELF_APP = "cli_placeholderapp";
const SELF_OPEN = "ou_self";

const OUR_IDENT = { selfAppId: SELF_APP, selfOpenId: SELF_OPEN };
const NO_LEDGER2 = new Set<string>();

test("isOurQuote：只有我们自己 app 发的、或 owner 身份带我们固定话术的引用才算数", () => {
  // 我们自己 app 发的卡片 → 算
  assert.equal(isOurQuote({ messageId: "om_1", text: "小王虾：巡检结果", senderId: SELF_APP, senderType: "app" }, OUR_IDENT, NO_LEDGER2), true);
  // 别人家 app 发的巡检卡片 → 不算（这就是 WW-C9DCFC5D 的那条）
  assert.equal(
    isOurQuote({ messageId: "om_2", text: "对账字段巡检：<card>", senderId: "cli_otherapp", senderType: "app" }, OUR_IDENT, NO_LEDGER2),
    false,
  );
  // 同事说的话 → 不算
  assert.equal(isOurQuote({ messageId: "om_3", text: "同事甲：现在处理", senderId: "ou_example_user", senderType: "user" }, OUR_IDENT, NO_LEDGER2), false);
  // owner 本人身份、但正文是我们发的回执话术（--as user 发出去的）→ 算
  assert.equal(isOurQuote({ messageId: "om_4", text: "同事乙：已收到，已排期：核查 P00001（WW-1BB4CBCE）", senderId: SELF_OPEN, senderType: "user" }, OUR_IDENT, NO_LEDGER2), true);
  assert.equal(isOurQuote({ messageId: "om_5", text: "同事乙：【许愿池】「X」过了验收期", senderId: SELF_OPEN, senderType: "user" }, OUR_IDENT, NO_LEDGER2), true);
  // owner 本人随口说的话 → 不算（那不是「我们的产出」）
  assert.equal(isOurQuote({ messageId: "om_6", text: "同事乙：这个数据跑一下", senderId: SELF_OPEN, senderType: "user" }, OUR_IDENT, NO_LEDGER2), false);
  // 取不到被引用那条 → 不算（找不到证据就是不算，与第 ⑤ 条同一个原则）
  assert.equal(isOurQuote(undefined, OUR_IDENT, NO_LEDGER2), false);
  // 旧配置没写 selfAppId 时保持旧行为，不静默变成「永不命中」
  assert.equal(isOurQuote({ messageId: "om_7", text: "x：y", senderId: "cli_any", senderType: "app" }, { selfAppId: "", selfOpenId: SELF_OPEN }, NO_LEDGER2), true);
});

// 2026-12-08：台账是唯一能认出「我们自己 --as user 发的交付文件」的东西 —— 正文里一条话术都没有。
test("isOurQuote：台账里登记过的消息，无论正文长什么样都算我们发的", () => {
  assert.equal(
    isOurQuote(
      { messageId: "om_delivered_file", text: "同事乙：<file key=\"file_v3_x\"/>", senderId: SELF_OPEN, senderType: "user" },
      OUR_IDENT,
      new Set(["om_delivered_file"]),
    ),
    true,
    "自己发出的交付文件必须靠台账认出来，否则交付核对会漏判",
  );
  // 同一个 messageId 不查台账时 → 正文没有话术 → 不算（证明「算」确实是台账带来的）
  assert.equal(
    isOurQuote({ messageId: "om_delivered_file", text: "同事乙：<file key=\"file_v3_x\"/>", senderId: SELF_OPEN, senderType: "user" }, OUR_IDENT, NO_LEDGER2),
    false,
  );
});

test("isCandidate：别人家 app 发的播报/卡片不进判断层", () => {
  const ident = { selfAppId: SELF_APP, selfOpenId: "ou_self" };
  assert.equal(isCandidate(message({ senderType: "app", senderId: "cli_otherapp" }), ident, NO_LEDGER2), false);
  // 我们自己 app 发的同样不算「人提的需求」
  assert.equal(isCandidate(message({ senderType: "app", senderId: SELF_APP }), ident, NO_LEDGER2), false);
});

// 2026-12-14 WW-AA947FDE：单聊里紧接着我们自己的验收通知提的新需求，曾被判成「无点名 → 否」。
// 这条证据必须由台账机械算出来，不能让 LLM 从单条正文里猜。
function localStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// createTime 是飞书给的本机时区字符串；用「台账时刻 + 4 分钟」反推，测试在 UTC 与 +08 都成立。
const FOUR_MIN_AFTER = localStamp(Date.parse("2026-12-14T16:18:00+08:00") + 4 * 60000);

test("lastOurMessageBefore：只认同一会话、严格早于本条的我方消息", () => {
  const marks = [
    { chatId: "oc_p2p", ts: "2026-12-14T16:18:00+08:00", messageId: "om_ours_1618" },
    { chatId: "oc_p2p", ts: "2026-12-14T15:30:00+08:00", messageId: "om_ours_1530" },
    { chatId: "oc_other", ts: "2026-12-14T16:20:00+08:00", messageId: "om_ours_other_chat" },
    { chatId: "oc_p2p", ts: "2026-12-14T16:30:00+08:00", messageId: "om_ours_later" },
  ];
  const hit = lastOurMessageBefore(
    message({ chatId: "oc_p2p", createTime: FOUR_MIN_AFTER, senderId: "ou_peer", senderType: "user" }),
    marks,
  );
  assert.ok(hit !== null, "16:18 说过话，16:22 这条就该拿到证据");
  assert.equal(hit.at, "2026-12-14T16:18:00+08:00", "取最近一条，而不是最早那条");
  assert.equal(hit.minutesAgo, 4, "分钟差按四舍五入算");
  // 之后才发的回执不能当成本条的证据（否则「已经交付」会反过来污染判定）
  assert.equal(
    lastOurMessageBefore(message({ chatId: "oc_p2p", createTime: FOUR_MIN_AFTER }), [
      { chatId: "oc_p2p", ts: "2026-12-14T16:30:00+08:00", messageId: "om_later" },
    ]),
    null,
  );
  // 别的会话不算
  assert.equal(
    lastOurMessageBefore(message({ chatId: "oc_p2p", createTime: FOUR_MIN_AFTER }), [
      { chatId: "oc_other", ts: "2026-12-14T16:20:00+08:00", messageId: "om_x" },
    ]),
    null,
  );
  // 台账为空 → 空证据，而不是「刚刚说过」
  assert.equal(lastOurMessageBefore(message({ chatId: "oc_p2p", createTime: FOUR_MIN_AFTER }), []), null);
});
