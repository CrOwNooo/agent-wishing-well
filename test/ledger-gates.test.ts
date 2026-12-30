// ask / reject 两个记账号令，与 collect 的两道闸门（冷却标记 askedRecently、否决缓存 skippedRejected）的验收套件。
// 判据只有一条：本地台账是「这个会话最近问过没」「这条消息判过没」的唯一依据，表里有什么都不影响它。
// 夹具一律现造在 mkdtempSync 出来的随机目录里，跑完即删；不联网、不碰真飞书、不碰仓库里任何真实 dataDir。
import { deepStrictEqual, strictEqual } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import type { CliDeps } from "../src/cli.ts";
import { ASK_COOLDOWN_HOURS } from "../src/domain/rules.ts";
import { appendOutbound, appendRun, readRuns, recentAskChats, rejectedMessageIds } from "../src/log.ts";

// 固定时刻：输出的 askedAt 必须是 deps.now() 给的那一串，不许另取墙上时钟。
const NOW = "2026-01-01T12:00:00.000Z";

// 随机临时目录当作调用方眼里的 dataDir。
function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "ww-ask-verb-"));
}

// 造一份「攒下输出、时刻由测试给定」的依赖：main 只通过这三个函数与外界打交道。
function makeDeps(dataDir: string): { deps: CliDeps; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: out,
    err: err,
    deps: {
      out: (line: string): void => {
        out.push(line);
      },
      err: (line: string): void => {
        err.push(line);
      },
      now: (): string => NOW,
      dataDir: dataDir,
    },
  };
}

test("(a) ask 非 dry-run：台账恰好一条 ask.sent，输出 ok:true / askedAt", () => {
  const dir = makeTmpDir();
  try {
    const cap = makeDeps(dir);
    strictEqual(main(["ask", "--chat-id", "oc_demo"], cap.deps), 0, "合法入参必须退出 0");
    deepStrictEqual(readRuns(dir), [
      { ts: NOW, event: "ask.sent", wishId: null, detail: "chatId=oc_demo" },
    ], "非 dry-run 必须往台账追加恰好一条 ask.sent，detail 是 chatId=<oc_…>");
    const printed: unknown = JSON.parse(cap.out.join("\n"));
    deepStrictEqual(printed, { ok: true, chatId: "oc_demo", askedAt: NOW, dryRun: false }, "输出必须带 ok:true 与 askedAt");
    deepStrictEqual(cap.err, [], "成功路径不该往 stderr 写东西");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(b) ask --dry-run：台账文件不被创建，输出 dryRun:true", () => {
  const dir = makeTmpDir();
  try {
    const cap = makeDeps(dir);
    strictEqual(main(["ask", "--chat-id", "oc_demo", "--dry-run"], cap.deps), 0, "dry-run 也是成功路径");
    strictEqual(existsSync(join(dir, "runs.jsonl")), false, "dry-run 连台账文件都不许创建");
    const printed: unknown = JSON.parse(cap.out.join("\n"));
    deepStrictEqual(printed, { ok: true, chatId: "oc_demo", askedAt: NOW, dryRun: true }, "dry-run 的输出形状与真跑一致，只差 dryRun");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(c1) ask 缺 --chat-id：退出码 2，不写台账", () => {
  const dir = makeTmpDir();
  try {
    const cap = makeDeps(dir);
    strictEqual(main(["ask"], cap.deps), 2, "缺必填入参一律退出 2");
    strictEqual(existsSync(join(dir, "runs.jsonl")), false, "校验不通过时一个字节都不许写");
    deepStrictEqual(cap.err, ["ask 需要 --chat-id <oc_…>"], "错误文案照契约原文");
    deepStrictEqual(cap.out, [], "失败路径不输出 JSON");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(c2) ask 的 --chat-id 不是 oc_ 前缀：退出码 2，不写台账", () => {
  const dir = makeTmpDir();
  try {
    const cap = makeDeps(dir);
    strictEqual(main(["ask", "--chat-id", "/x-1"], cap.deps), 2, "非 oc_ 前缀的会话 id 一律拒绝");
    strictEqual(existsSync(join(dir, "runs.jsonl")), false, "拒绝之后台账里不能留下任何东西");
    deepStrictEqual(cap.err, ["ask 需要 --chat-id <oc_…>"]);
    deepStrictEqual(cap.out, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(d) recentAskChats：冷却期内命中并给出最新 ts，超期/坏格式/未来时刻都不算", () => {
  const dir = makeTmpDir();
  try {
    const nowMs = Date.parse(NOW);
    const hoursAgo = (h: number): string => new Date(nowMs - h * 3600 * 1000).toISOString();
    // 同一个会话两条：只保留 ts 最大的那条
    appendRun(dir, { ts: hoursAgo(3), event: "ask.sent", wishId: null, detail: "chatId=oc_hit" });
    appendRun(dir, { ts: hoursAgo(1), event: "ask.sent", wishId: null, detail: "chatId=oc_hit" });
    // 另一个会话：各算各的，互不覆盖
    appendRun(dir, { ts: hoursAgo(4), event: "ask.sent", wishId: null, detail: "chatId=oc_peer" });
    // 正好 24 小时：边界是闭区间，仍算冷却期内
    appendRun(dir, { ts: hoursAgo(ASK_COOLDOWN_HOURS), event: "ask.sent", wishId: null, detail: "chatId=oc_edge" });
    // 超期 25 小时：不命中
    appendRun(dir, { ts: hoursAgo(25), event: "ask.sent", wishId: null, detail: "chatId=oc_expired" });
    // detail 里没有 chatId= ：格式不对，跳过
    appendRun(dir, { ts: hoursAgo(2), event: "ask.sent", wishId: null, detail: "who=oc_malformed" });
    // 不是 ask.sent 的行：不认
    appendRun(dir, { ts: hoursAgo(2), event: "collect.done", wishId: null, detail: "chatId=oc_other_event" });
    // ts 算不出：跳过
    appendRun(dir, { ts: "不是时刻", event: "ask.sent", wishId: null, detail: "chatId=oc_bad_ts" });
    // 晚于 now：跳过
    appendRun(dir, { ts: hoursAgo(-5), event: "ask.sent", wishId: null, detail: "chatId=oc_future" });
    strictEqual(ASK_COOLDOWN_HOURS, 24, "冷却期常量就是 24 小时");
    const found = recentAskChats(dir, NOW, ASK_COOLDOWN_HOURS);
    deepStrictEqual(Array.from(found.keys()).sort(), ["oc_edge", "oc_hit", "oc_peer"], "只有 event/detail/时刻三样都对、且还在冷却期内的会话才进表");
    strictEqual(found.get("oc_hit"), hoursAgo(1), "同一个 chatId 有多条时保留 ts 最大的那条");
    strictEqual(found.get("oc_peer"), hoursAgo(4), "各会话各自独立，互不覆盖");
    strictEqual(found.get("oc_edge"), hoursAgo(ASK_COOLDOWN_HOURS), "正好 24 小时算「还在冷却期内」");
    strictEqual(found.get("oc_expired"), undefined, "超期 1 小时就不在表里");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 从 unknown 里取一层字段：判不成普通对象就返回空表 —— 测试里不做类型断言，也不引入 any。
function asFields(value: unknown): Map<string, unknown> {
  const fields = new Map<string, unknown>();
  if (typeof value !== "object" || value === null) return fields;
  for (const [key, item] of Object.entries(value)) {
    fields.set(key, item);
  }
  return fields;
}

function localStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// createTime 是飞书给的本机时区字符串；按台账时刻反推，UTC 与 +08 跑结果都是 10 分钟。
const ASKED_LOCAL = localStamp(Date.parse("2026-01-01T10:50:00+08:00") + 10 * 60000);
const COLD_LOCAL = localStamp(Date.parse("2026-01-01T10:50:00+08:00") + 40 * 60000);

// 假 lark-cli：collect 依次调 chat-list / messages-search / chat-messages-list / record-list，
// 这里按子命令给固定应答，全程不联网；messages-search 故意失败 —— watch 容忍它失败（热会话只是加速信号）。
function writeFakeLark(dir: string): string {
  const fakePath = join(dir, "fake-lark-cli");
  const chatList = JSON.stringify({
    data: {
      chats: [
        { chat_id: "oc_asked", chat_mode: "p2p", name: "问过的会话", p2p_target_id: "ou_a" },
        { chat_id: "oc_cold", chat_mode: "group", name: "没问过的会话", p2p_target_id: "" },
      ],
    },
  });
  const askedMessages = JSON.stringify({
    data: {
      messages: [{
        message_id: "om_asked_1",
        chat_id: "oc_asked",
        chat_name: "问过的会话",
        sender: { id: "ou_a", name: "张三", sender_type: "user" },
        msg_type: "text",
        content: "帮我做一件事",
        create_time: ASKED_LOCAL,
        reply_to: "",
      }],
    },
  });
  const coldMessages = JSON.stringify({
    data: {
      messages: [{
        message_id: "om_cold_1",
        chat_id: "oc_cold",
        chat_name: "没问过的会话",
        sender: { id: "ou_b", name: "李四", sender_type: "user" },
        msg_type: "text",
        content: "另一件事",
        create_time: COLD_LOCAL,
        reply_to: "",
      }],
    },
  });
  const recordList = JSON.stringify({ data: { fields: [], data: [], record_id_list: [], has_more: false } });
  const script = [
    "#!/bin/sh",
    'case "$2" in',
    "  +chat-list) printf '%s' '" + chatList + "' ;;",
    "  +messages-search) exit 1 ;;",
    "  +chat-messages-list)",
    '    case "$*" in',
    "      *oc_asked*) printf '%s' '" + askedMessages + "' ;;",
    "      *oc_cold*) printf '%s' '" + coldMessages + "' ;;",
    "    esac",
    "    ;;",
    "  +record-list) printf '%s' '" + recordList + "' ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(fakePath, script);
  chmodSync(fakePath, 0o755);
  return fakePath;
}

test("(e) collect：候选带上 askedRecently / askedAt，既有字段与顺序一个不动", () => {
  const dir = makeTmpDir();
  try {
    // 冷却期内问过 oc_asked 一次；oc_cold 从没问过。
    const askedAt = new Date(Date.parse(NOW) - 2 * 3600 * 1000).toISOString();
    appendRun(dir, { ts: askedAt, event: "ask.sent", wishId: null, detail: "chatId=oc_asked" });
    // 2026-12-14 WW-AA947FDE：同一会话里我们 10 分钟前发过消息 —— 判断层要靠这个字段认「正在对话中」。
    appendOutbound(dir, { ts: "2026-01-01T10:50:00+08:00", messageId: "om_ours_earlier", chatId: "oc_asked", kind: "notify" });
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      version: "1.0.0",
      dataDir: dir,
      feishu: { baseToken: "base-fake", tableId: "tbl-fake", cliBin: writeFakeLark(dir), cliHome: dir, cliWorkdir: dir },
      hosts: ["openclaw"],
      boardMode: "display",
    }), "utf8");
    const cap = makeDeps(dir);
    strictEqual(main(["collect"], cap.deps), 0, "collect 必须跑通（假 lark-cli 不出网）");
    const printed: unknown = JSON.parse(cap.out.join("\n"));
    const top = asFields(printed);
    const rawMessages = top.get("messages");
    strictEqual(Array.isArray(rawMessages), true, "输出里必须有 messages 数组");
    const messages: unknown[] = Array.isArray(rawMessages) ? rawMessages : [];
    strictEqual(messages.length, 2, "两个会话各出一条候选");
    const first = asFields(messages[0]);
    strictEqual(first.get("chatId"), "oc_asked", "窗口内的候选顺序按 create_time 升序");
    strictEqual(first.get("askedRecently"), true, "冷却期内问过的会话标记为 true");
    strictEqual(first.get("askedAt"), askedAt, "askedAt 就是台账里那条 ask.sent 的 ts");
    deepStrictEqual(Array.from(first.keys()), [
      "wishId", "messageId", "chatId", "chatName", "senderId", "senderName", "senderType",
      "msgType", "text", "createTime", "replyTo", "quote",
      // 2026-12-08 加的「被引用那条是谁发的」三件套（WW-C9DCFC5D 误判后加的硬证据）：
      // 判断层第 ⑤ 条 (b) 只认 quoteIsSelf，另外两项用来解释「为什么不算」。
      "replyToSenderId", "replyToSenderType", "quoteIsSelf",
      // 2026-12-01 加的「谁在说话」三件套：判断层靠它们分辨单聊/群聊与说话人身份，
      // 顺序钉死，防止哪天顺手挪位置让下游解析静默错位。
      "chatMode", "chatPeerOpenId", "senderIsOwner",
      // 2026-12-03 加的「owner 点名召唤」两件套：bot 进不了别人单聊，
      // 只能靠这两个字段告诉判断层「这条是张三在别人的单聊里喊测试助手」。
      "ownerSummon", "ownerSummonTarget",
      // 2026-12-14 加的「刚跟他说过话」两件套（WW-AA947FDE 漏判后加的硬证据）：
      // 第 ⑤ 条 (b)「接着我们上一条回答继续说」不再靠 LLM 从单条正文猜语境。
      "lastOurMessageAt", "lastOurMessageMinutesAgo",
      "askedRecently", "askedAt",
    ], "既有字段一个不动、顺序不变；身份三件套与召唤两件套插在 quote 之后、asked* 之前");
    const second = asFields(messages[1]);
    strictEqual(second.get("chatId"), "oc_cold", "第二个会话的候选紧随其后");
    strictEqual(first.get("lastOurMessageAt"), "2026-01-01T10:50:00+08:00", "台账里同会话最近一条我方消息原样带出");
    strictEqual(first.get("lastOurMessageMinutesAgo"), 10, "距本条消息 10 分钟：判断层据此认定「正在对话中」");
    strictEqual(second.get("lastOurMessageMinutesAgo"), null, "没发过消息的会话是 null，不许估成 0");
    strictEqual(second.get("askedRecently"), false, "没问过的会话是 false");
    strictEqual(second.get("askedAt"), null, "没问过的会话 askedAt 是 null 而不是缺席");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// reject 与否决缓存：判过的消息不该每 5 分钟被端出来重判一遍。
test("(f) reject：台账恰好一条 judge.no，输出 ok / wishId / rejectedAt", () => {
  const dir = makeTmpDir();
  try {
    const cap = makeDeps(dir);
    strictEqual(main(["reject", "--message-id", "om_x1", "--note", "跟测试助手无关"], cap.deps), 0, "合法入参必须退出 0");
    const entries = readRuns(dir);
    strictEqual(entries.length, 1, "只写一条台账");
    const entry = entries[0];
    if (entry === undefined) {
      throw new Error("期望恰好一条 judge.no，实际一条都没有");
    }
    strictEqual(entry.event, "judge.no", "事件名就是 judge.no");
    strictEqual(entry.detail, "messageId=om_x1｜跟测试助手无关", "detail 固定形状：messageId=…｜理由");
    const printed = JSON.parse(cap.out.join("\n"));
    const out = asFields(printed);
    strictEqual(out.get("ok"), true);
    strictEqual(out.get("messageId"), "om_x1");
    strictEqual(out.get("rejectedAt"), NOW, "时刻必须来自 deps.now()，不许另取墙上时钟");
    strictEqual(typeof out.get("wishId"), "string", "顺带回报派生出来的需求 id，方便和池子对账");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(g) reject 不合法的调用：dry-run 与缺 --message-id 都不许写台账", () => {
  const dry = makeTmpDir();
  const bad = makeTmpDir();
  try {
    const dryCap = makeDeps(dry);
    strictEqual(main(["reject", "--message-id", "om_x2", "--dry-run"], dryCap.deps), 0, "dry-run 仍退出 0（只演练形状）");
    strictEqual(existsSync(join(dry, "runs.jsonl")), false, "dry-run 一个字节都不许写");
    const badCap = makeDeps(bad);
    strictEqual(main(["reject"], badCap.deps), 2, "缺 --message-id 是用法错误，退出码 2");
    strictEqual(existsSync(join(bad, "runs.jsonl")), false, "用法错误的调用不写台账");
    strictEqual(badCap.err.length, 1, "必须往 stderr 说清楚缺什么");
  } finally {
    rmSync(dry, { recursive: true, force: true });
    rmSync(bad, { recursive: true, force: true });
  }
});

test("(h) rejectedMessageIds：只认 judge.no 且 detail 形状对的行", () => {
  const dir = makeTmpDir();
  try {
    appendRun(dir, { ts: NOW, event: "judge.no", wishId: null, detail: "messageId=om_a｜找不到指向测试助手的线索" });
    appendRun(dir, { ts: NOW, event: "judge.no", wishId: null, detail: "messageId=om_b" });
    appendRun(dir, { ts: NOW, event: "judge.no", wishId: null, detail: "who=om_malformed" });
    appendRun(dir, { ts: NOW, event: "ask.sent", wishId: null, detail: "messageId=om_other_event" });
    appendRun(dir, { ts: NOW, event: "judge.no", wishId: null });
    deepStrictEqual(Array.from(rejectedMessageIds(dir)).sort(), ["om_a", "om_b"], "带理由的和不带理由的都算；别的 event、坏形状、没 detail 的一律不算");
    deepStrictEqual(Array.from(rejectedMessageIds(join(dir, "not-exist"))), [], "台账不存在时给空集合，绝不抛");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(i) collect：判过否的消息被否决缓存挡住，并单独计入 skippedRejected", () => {
  const dir = makeTmpDir();
  try {
    // oc_cold 那条上一轮已经判否：本轮不该再端出来，但要在计数里留下痕迹。
    appendRun(dir, { ts: NOW, event: "judge.no", wishId: null, detail: "messageId=om_cold_1｜跟测试助手无关" });
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      version: "1.0.0",
      dataDir: dir,
      feishu: { baseToken: "base-fake", tableId: "tbl-fake", cliBin: writeFakeLark(dir), cliHome: dir, cliWorkdir: dir },
      hosts: ["openclaw"],
      boardMode: "display",
    }), "utf8");
    const cap = makeDeps(dir);
    strictEqual(main(["collect"], cap.deps), 0, "collect 必须跑通（假 lark-cli 不出网）");
    const top = asFields(JSON.parse(cap.out.join("\n")));
    const rawMessages = top.get("messages");
    const messages: unknown[] = Array.isArray(rawMessages) ? rawMessages : [];
    strictEqual(top.get("count"), 1, "只剩没判过的那一条候选");
    strictEqual(top.get("skippedRejected"), 1, "判过否的那条单独计数，不和「池里已有」混在一起");
    strictEqual(messages.length, 1, "候选数组与 count 必须一致");
    strictEqual(asFields(messages[0]).get("messageId"), "om_asked_1", "留下的是没判过否的那条");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});