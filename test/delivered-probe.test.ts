// 已交付核对（2026-12-02 张三第三次指出同一个 bug）。
//
// 2026-12-01 修过一次：prompt 第 3.5 步让监控「入池后看一眼**提问那个会话**最近 5 条」。
// 2026-12-02 又犯了，因为交付发生在**另一个会话**：
//   李四 11:45 单聊问 P00001 单价 99.90 vs 成本表 88.80；
//   11:50 / 11:54 我们已在「项目协作群」群交付 P00001 核查 + O 列归因；
//   11:52 监控仍给她私聊发「已收到，已排期（WW-1BB4CBCE）」，并在池里建了一行「已排期」。
//
// 本套件钉住三件事：
//   1) 关键词提取 / 回执识别 / 实质交付判定 都是纯函数，可离线断言；
//   2) 跨会话命中的判据：晚于提问 + app 发的 + 有实质内容 + 需求方在该会话里；
//   3) admit 命中已交付时落「待验收」并写认领，**不再落「已排期」**（干活载体因此不会重做）。
// 全程假 lark-cli：夹具现造在 mkdtempSync 里，跑完即删，不联网、不碰真飞书。
import { deepStrictEqual, strictEqual } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import type { CliDeps } from "../src/cli.ts";
import {
  extractTokens,
  isReceipt,
  isSubstantive,
  pickDelivery,
  toIsoWithOffset,
  DELIVERY_WINDOW_HOURS,
} from "../src/channels/feishu/delivered.ts";
import type { SourceMessage } from "../src/channels/feishu/delivered.ts";
import type { ChatMessage } from "../src/channels/feishu/watch.ts";

const NOW = "2026-12-02T06:10:00.000Z";

// ── 纯函数：关键词与「什么算交付」 ──

test("G1 关键词提取：先编码，再长数字小数，最多两个", () => {
  deepStrictEqual(
    extractTokens("P00001单价跑出来是99.90 但是网点成本表取的是88.80"),
    ["P00001"],
    "编码优先，且第一个就够用时不浪费第二个名额",
  );
  deepStrictEqual(extractTokens("P00002 2025-06 settlement 18,294"), ["P00002", "settlement"], "编码排第一，第二个名额给长英文词");
  deepStrictEqual(extractTokens("这个调整完了？ 可以发布我看看嘛"), [], "没有可检索词就返回空，由调用方决定怎么处理");
});

test("G2 回执不是交付：『已收到，已排期』一律不算", () => {
  strictEqual(isReceipt("已收到，已排期：核查 P00001（WW-1BB4CBCE）。任务最迟 5 分钟内开工"), true);
  strictEqual(isReceipt("收到"), true);
  strictEqual(isReceipt("✅ New session started."), true);
  strictEqual(isReceipt("查到了，唔係算错，係「时间差」"), false, "真实结论不是回执");
});

test("G3 实质交付的机械判据：附件直接算，文字要够长或带链接", () => {
  strictEqual(isSubstantive("file", "<file key=\"file_v3_00180_x\" name=\"P00001_核查.xlsx\"/>"), true, "文件就是交付");
  strictEqual(isSubstantive("image", "![Image](img_v3_x)"), true, "图片就是交付");
  strictEqual(isSubstantive("post", "已收到，已排期：核查 P00001（WW-1BB4CBCE）"), false, "回执不算");
  strictEqual(isSubstantive("post", "https://example.feishu.cn/page/abc"), true, "带链接算");
  strictEqual(isSubstantive("post", "短"), false, "过短且无链接不算");
  strictEqual(
    isSubstantive("post", "查到了，唔係算错，係「时间差」⏰ 两个数各自都算对，只係停在不同月份：88.8000 是 2026-10 的价，99.9000 是 2026-11 的价。"),
    true,
    "完整结论算交付",
  );
  strictEqual(isSubstantive("interactive", "<card>别的 agent 的播报</card>"), false, "别人 agent 的卡片不算我们的交付");
});

test("G4 时间窗两端必须带本机偏移：Z 结尾会让 lark-cli 返回空", () => {
  const iso = toIsoWithOffset("2026-12-02 11:45");
  strictEqual(iso.indexOf("T11:45:00") !== -1, true, "时分要保留");
  strictEqual(/[+-]\d{2}:\d{2}$/.test(iso), true, "必须显式带偏移");
  strictEqual(iso.endsWith("Z"), false, "不许用 Z 结尾");
});

// ── 命中判据：晚于提问 + app + 实质 + 需求方在会话里 ──

function sourceMessage(): SourceMessage {
  return {
    messageId: "om_source",
    chatId: "oc_p2p",
    chatName: "李四",
    senderId: "ou_wxl",
    senderName: "李四",
    senderType: "user",
    msgType: "text",
    text: "P00001单价跑出来是99.90 但是网点成本表取的是88.80",
    createTime: "2026-12-02 11:45",
    position: 100,
  };
}

function msg(over: Partial<ChatMessage>): ChatMessage {
  return {
    messageId: "om_x",
    chatId: "oc_p2p",
    chatName: "",
    senderId: "cli_app",
    senderName: "测试助手",
    senderType: "app",
    msgType: "post",
    text: "",
    createTime: "2026-12-02 11:50",
    position: 101,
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
    ...over,
  };
}

test("G5 跨会话命中：群里的文件交付算数（这正是 12-02 那次漏掉的情况）", () => {
  const hit = pickDelivery(
    sourceMessage(),
    [
      msg({
        messageId: "om_group_file",
        chatId: "oc_group",
        msgType: "file",
        text: "<file key=\"file_v3_00180_x\" name=\"P00001_单价差异核查_20261202_115016.xlsx\"/>",
      }),
    ],
    new Set(["oc_p2p", "oc_group"]),
    new Map([["oc_group", "项目协作群"]]),
  );
  strictEqual(hit !== undefined, true, "同一人所在的群里已交付，必须命中");
  strictEqual(hit?.via, "cross-chat");
  strictEqual(hit?.chatName, "项目协作群");
});

test("G6 三条排除：早于提问 / 需求方不在那个会话 / 只是回执", () => {
  const requesterChats = new Set(["oc_p2p"]);
  // 早于提问
  strictEqual(
    pickDelivery(sourceMessage(), [msg({ messageId: "om_early", msgType: "file", text: "<file key=\"k\"/>", createTime: "2026-12-02 11:40" })], requesterChats, new Map()) === undefined,
    true,
    "提问之前的交付不是这条需求的交付",
  );
  // 需求方不在那个群
  strictEqual(
    pickDelivery(sourceMessage(), [msg({ messageId: "om_other", chatId: "oc_other", msgType: "file", text: "<file key=\"k\"/>" })], requesterChats, new Map()) === undefined,
    true,
    "需求方看不见的会话里交付，不算给他交付",
  );
  // 只是回执
  strictEqual(
    pickDelivery(sourceMessage(), [msg({ messageId: "om_receipt", text: "已收到，已排期：核查 P00001（WW-1BB4CBCE）" })], requesterChats, new Map()) === undefined,
    true,
    "回执不是交付",
  );
});

test("G7 取最早的一次交付：同一件事第一次交付的时间点才是证据", () => {
  const hit = pickDelivery(
    sourceMessage(),
    [
      msg({ messageId: "om_late", chatId: "oc_group", msgType: "post", text: "收到，O 列我逐行查完了，96% 是月份错位，明细见附件。", createTime: "2026-12-02 11:54" }),
      msg({ messageId: "om_early", chatId: "oc_group", msgType: "file", text: "<file key=\"k\" name=\"P00001_核查.xlsx\"/>", createTime: "2026-12-02 11:50" }),
    ],
    new Set(["oc_p2p", "oc_group"]),
    new Map(),
  );
  strictEqual(hit?.messageId, "om_early");
  strictEqual(hit?.createTime, "2026-12-02 11:50");
});

// ── admit 集成：命中已交付 → 待验收 + 认领；没命中 → 已排期 ──

const SOURCE_JSON = JSON.stringify({
  ok: true,
  data: {
    messages: [
      {
        chat_id: "oc_p2p",
        content: "P00001单价跑出来是99.90 但是网点成本表取的是88.80",
        create_time: "2026-12-02 11:45",
        message_id: "om_source",
        msg_type: "text",
        sender: { id: "ou_wxl", name: "李四", sender_type: "user" },
      },
    ],
    total: 1,
  },
});

const MEMBER_CHATS_JSON = JSON.stringify({
  ok: true,
  data: {
    chats: [
      { chat_id: "oc_p2p", chat_mode: "p2p", name: "李四" },
      { chat_id: "oc_group", chat_mode: "group", name: "项目协作群" },
    ],
  },
});

const SEARCH_HIT_JSON = JSON.stringify({
  ok: true,
  data: {
    messages: [
      {
        chat_id: "oc_group",
        chat_name: "项目协作群",
        content: "<file key=\"file_v3_00180_x\" name=\"P00001_单价差异核查_20261202_115016.xlsx\"/>",
        create_time: "2026-12-02 11:50",
        message_id: "om_delivered",
        msg_type: "file",
        sender: { id: "cli_app", name: "测试助手", sender_type: "app" },
      },
    ],
  },
});

const SEARCH_EMPTY_JSON = JSON.stringify({ ok: true, data: { messages: [] } });

// 需求池表：只有列名，没有行（admit 的查重读它）
const POOL_EMPTY_JSON = JSON.stringify({
  ok: true,
  data: { fields: ["需求标题", "需求ID", "状态", "需求方", "需求方open_id"], data: [], record_id_list: [], has_more: false },
});

interface FakeLark {
  dir: string;
  fakePath: string;
  markerPath: string;
  payloadPath: string;
}

// 假 lark-cli：按子命令回不同夹具；写类命令把 argv 记进 marker，把载荷正文记进 payload
function makeFakeLark(searchJson: string): FakeLark {
  const dir = mkdtempSync(join(tmpdir(), "ww-delivered-"));
  const fakePath = join(dir, "fake-lark-cli");
  const markerPath = join(dir, "marker.txt");
  const payloadPath = join(dir, "payload.txt");
  const script = [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> '" + markerPath + "'",
    // 载荷被 runLarkWithJson 换成 @临时文件，argv 里只剩路径 —— 把它读出来存到单独文件，才能断言到底写了什么
    "for a in \"$@\"; do",
    "  case \"$a\" in",
    "    @*) cat \"${a#@}\" >> '" + payloadPath + "'; printf '\\n' >> '" + payloadPath + "' ;;",
    "  esac",
    "done",
    "case \"$*\" in",
    "  *+record-list*) printf '%s\\n' '" + POOL_EMPTY_JSON + "' ;;",
    "  *+record-batch-create*) printf '%s\\n' '{\"ok\":true,\"data\":{\"record_id_list\":[\"rec_new\"]}}' ;;",
    "  *+messages-mget*) printf '%s\\n' '" + SOURCE_JSON + "' ;;",
    "  *+chat-search*) printf '%s\\n' '" + MEMBER_CHATS_JSON + "' ;;",
    "  *+messages-search*) printf '%s\\n' '" + searchJson + "' ;;",
    "  *+chat-messages-list*) printf '%s\\n' '" + SEARCH_EMPTY_JSON + "' ;;",
    "  *) printf '%s\\n' '" + SEARCH_EMPTY_JSON + "' ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(fakePath, script);
  chmodSync(fakePath, 0o755);
  return { dir: dir, fakePath: fakePath, markerPath: markerPath, payloadPath: payloadPath };
}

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

function writeConfig(dataDir: string, fx: FakeLark): void {
  writeFileSync(
    join(dataDir, "config.json"),
    JSON.stringify({
      version: "1.0.0",
      dataDir: dataDir,
      hosts: ["openclaw"],
      boardMode: "display",
      feishu: {
        baseToken: "fake-base",
        tableId: "fake-table",
        cliBin: fx.fakePath,
        cliHome: fx.dir,
        cliWorkdir: fx.dir,
        selfOpenId: "ou_example000000000000000000000000",
      },
    }),
  );
}

function markerLines(markerPath: string): string[] {
  if (!existsSync(markerPath)) return [];
  return readFileSync(markerPath, "utf8").split("\n").filter((line) => line !== "");
}

test("G8 admit 命中跨会话已交付：落「待验收」、写认领、输出 delivered:true", () => {
  const fx = makeFakeLark(SEARCH_HIT_JSON);
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      [
        "admit",
        "--message-id", "om_source",
        "--title", "核查 P00001 单价与网点成本表不一致",
        "--requester", "李四",
        "--requester-open-id", "ou_wxl",
      ],
      cap.deps,
    );
    strictEqual(code, 0, "admit 必须成功");
    const printed = JSON.parse(cap.out.join("\n")) as { state: string; delivered: boolean; deliveryReply?: string; claim?: string };
    strictEqual(printed.delivered, true, "必须报告命中已交付");
    strictEqual(printed.state, "待验收", "已交付的行不许落「已排期」——否则干活载体会重做");
    strictEqual((printed.deliveryReply ?? "").indexOf("项目协作群") !== -1, true, "回复里要写明在哪个会话交付的");
    strictEqual((printed.claim ?? "").length > 0, true, "必须落认领文件，让干活载体看得见");
    // 建单载荷里状态必须是「待验收」
    const create = markerLines(fx.markerPath).filter((line) => line.indexOf("+record-batch-create") !== -1);
    strictEqual(create.length, 1, "恰好一次建单");
    const payload = existsSync(fx.payloadPath) ? readFileSync(fx.payloadPath, "utf8") : "";
    strictEqual(payload.indexOf("待验收") !== -1, true, "建单载荷要带「待验收」");
    strictEqual(payload.indexOf("已排期") !== -1, false, "载荷里不许出现「已排期」");
    // 认领文件真的落盘了（wishId 由 om_source 派生 = WW-28C477DD）
    const claimFile = join(fx.dir, "claims", "WW-28C477DD.json");
    strictEqual(existsSync(claimFile), true, "命中已交付必须落认领文件");
    const claimBody = readFileSync(claimFile, "utf8");
    strictEqual(claimBody.indexOf("交互会话(已交付)") !== -1, true, "认领 owner 要写明是交互会话已交付");
    strictEqual(claimBody.indexOf("DONE") !== -1, true, "认领必须是 DONE 状态，否则干活载体仍会当它没人干");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("G9 admit 没命中：照常落「已排期」，不写认领", () => {
  const fx = makeFakeLark(SEARCH_EMPTY_JSON);
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      [
        "admit",
        "--message-id", "om_source",
        "--title", "核查 P00001 单价与网点成本表不一致",
        "--requester", "李四",
        "--requester-open-id", "ou_wxl",
      ],
      cap.deps,
    );
    strictEqual(code, 0, "admit 必须成功");
    const printed = JSON.parse(cap.out.join("\n")) as { state: string; delivered: boolean };
    strictEqual(printed.delivered, false, "没交付就别谎报");
    strictEqual(printed.state, "已排期", "正常派发路径不变");
    strictEqual(existsSync(join(fx.dir, "claims")), false, "没命中就不该落认领");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("G10 admit --skip-delivery-probe：显式跳过核对，一次消息接口都不调", () => {
  const fx = makeFakeLark(SEARCH_HIT_JSON);
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      [
        "admit",
        "--message-id", "om_source",
        "--title", "显式跳过核对",
        "--requester", "李四",
        "--requester-open-id", "ou_wxl",
        "--skip-delivery-probe",
      ],
      cap.deps,
    );
    strictEqual(code, 0);
    const printed = JSON.parse(cap.out.join("\n")) as { state: string; delivered: boolean };
    strictEqual(printed.delivered, false);
    strictEqual(printed.state, "已排期");
    const reads = markerLines(fx.markerPath).filter((line) => line.indexOf("+messages-search") !== -1 || line.indexOf("+messages-mget") !== -1);
    strictEqual(reads.length, 0, "跳过核对时不许打任何消息接口");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("G11 delivered 子命令：只读核对，给出命中与会话名，不写表", () => {
  const fx = makeFakeLark(SEARCH_HIT_JSON);
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(["delivered", "--message-id", "om_source", "--requester-open-id", "ou_wxl"], cap.deps);
    strictEqual(code, 0);
    const printed = JSON.parse(cap.out.join("\n")) as { delivered: boolean; hit?: { chatName: string; via: string } };
    strictEqual(printed.delivered, true);
    strictEqual(printed.hit?.chatName, "项目协作群");
    strictEqual(printed.hit?.via, "cross-chat");
    strictEqual(markerLines(fx.markerPath).filter((line) => line.indexOf("+record-batch") !== -1).length, 0, "核对是只读的，绝不许写表");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("G12 默认核对窗口足够覆盖『上午提、十分钟后交付』", () => {
  strictEqual(DELIVERY_WINDOW_HOURS >= 4, true, "窗口太短会把真实交付漏掉");
});

test("G13 没给需求方 open_id 时 scope 要如实说「只看了提问会话」", () => {
  const fx = makeFakeLark(SEARCH_EMPTY_JSON);
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    strictEqual(main(["delivered", "--message-id", "om_source"], cap.deps), 0);
    const printed = JSON.parse(cap.out.join("\n")) as { scope: string; delivered: boolean };
    strictEqual(printed.scope, "same-chat-only", "没给 open_id 就不能声称跨会话查过");
    strictEqual(printed.delivered, false);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("G14 admit 没给 open_id 时：仍建单，但带 deliveryCheckError 提醒核对不全", () => {
  const fx = makeFakeLark(SEARCH_EMPTY_JSON);
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(["admit", "--message-id", "om_source", "--title", "没给 open_id 的需求"], cap.deps);
    strictEqual(code, 0, "核对不全不能拦住建单");
    const printed = JSON.parse(cap.out.join("\n")) as { delivered: boolean; deliveryCheckError?: string; state: string };
    strictEqual(printed.delivered, false);
    strictEqual(printed.state, "已排期");
    strictEqual((printed.deliveryCheckError ?? "").indexOf("requester-open-id") !== -1, true, "要明确告诉调用方缺什么");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// 只有消息类接口失败（限流/鉴权），读表正常 —— 这是真实最常见的部分失败形态
function makeBrokenMessagesLark(): FakeLark {
  const dir = mkdtempSync(join(tmpdir(), "ww-delivered-broken-"));
  const fakePath = join(dir, "fake-lark-cli");
  const markerPath = join(dir, "marker.txt");
  const payloadPath = join(dir, "payload.txt");
  const script = [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> '" + markerPath + "'",
    "case \"$*\" in",
    "  *+record-list*) printf '%s\\n' '" + POOL_EMPTY_JSON + "' ;;",
    "  *+record-batch-create*) printf '%s\\n' '{\"ok\":true,\"data\":{\"record_id_list\":[\"rec_new\"]}}' ;;",
    "  *) printf '%s\\n' '{\"ok\":false,\"error\":{\"message\":\"rate limited\"}}'; exit 1 ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(fakePath, script);
  chmodSync(fakePath, 0o755);
  return { dir: dir, fakePath: fakePath, markerPath: markerPath, payloadPath: payloadPath };
}

// 全部接口都失败（连读表也失败）
function makeBrokenLark(): FakeLark {
  const dir = mkdtempSync(join(tmpdir(), "ww-delivered-broken-all-"));
  const fakePath = join(dir, "fake-lark-cli");
  const markerPath = join(dir, "marker.txt");
  const payloadPath = join(dir, "payload.txt");
  const script = [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> '" + markerPath + "'",
    "printf '%s\\n' '{\"ok\":false,\"error\":{\"message\":\"rate limited\"}}'",
    "exit 1",
    "",
  ].join("\n");
  writeFileSync(fakePath, script);
  chmodSync(fakePath, 0o755);
  return { dir: dir, fakePath: fakePath, markerPath: markerPath, payloadPath: payloadPath };
}

test("G15 全部检索失败：delivered 子命令必须报错，不许谎报「未交付」", () => {
  const fx = makeBrokenLark();
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(["delivered", "--message-id", "om_source", "--requester-open-id", "ou_wxl"], cap.deps);
    strictEqual(code, 1, "没核对成就必须非零退出");
    strictEqual(cap.out.length, 0, "不许输出一个看起来正常的 JSON");
    strictEqual(cap.err.join("\n").indexOf("交付核对失败") !== -1, true, "要说清是核对失败，不是没交付");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("G16 全部检索失败时 admit 仍建单，但必须带 deliveryCheckError", () => {
  const fx = makeBrokenMessagesLark();
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(["admit", "--message-id", "om_source", "--title", "核对失败的需求", "--requester-open-id", "ou_wxl"], cap.deps);
    strictEqual(code, 0, "核对失败不该拦住建单");
    const printed = JSON.parse(cap.out.join("\n")) as { delivered: boolean; deliveryCheckError?: string };
    strictEqual(printed.delivered, false);
    strictEqual((printed.deliveryCheckError ?? "").length > 0, true, "必须留痕：这次没核对成");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ── 同分钟交付：create_time 只到分钟，必须靠会话内序号分辨先后 ──

test("G17 同一分钟内的交付也要算数（问完 20 秒就交付是最常见的形态）", () => {
  const source = sourceMessage(); // createTime 11:45, position 100
  // 同会话、同分钟、序号在后 → 算交付
  strictEqual(
    pickDelivery(
      source,
      [msg({ messageId: "om_same_min", createTime: "2026-12-02 11:45", position: 102, msgType: "file", text: "<file key=\"k\"/>" })],
      new Set(["oc_p2p"]),
      new Map(),
    )?.messageId,
    "om_same_min",
    "同分钟但序号在后，必须算交付",
  );
  // 同会话、同分钟、序号在前 → 不算（那是提问之前就发出去的东西）
  strictEqual(
    pickDelivery(
      source,
      [msg({ messageId: "om_before", createTime: "2026-12-02 11:45", position: 99, msgType: "file", text: "<file key=\"k\"/>" })],
      new Set(["oc_p2p"]),
      new Map(),
    ),
    undefined,
    "同分钟但序号在前，是提问之前的消息",
  );
  // 跨会话同分钟没有可比序号 → 算（宁可疑命中，也不漏掉刚交付的活）
  strictEqual(
    pickDelivery(
      source,
      [msg({ messageId: "om_cross", chatId: "oc_group", createTime: "2026-12-02 11:45", position: 5, msgType: "file", text: "<file key=\"k\"/>" })],
      new Set(["oc_p2p", "oc_group"]),
      new Map(),
    )?.messageId,
    "om_cross",
    "跨会话没有可比序号，同分钟按「之后」处理",
  );
});

// ── 没有关键词但同会话交付：不能因为抽不出 token 就放弃核对 ──

test("G18 源消息抽不出关键词时，同会话的交付仍然要能命中", () => {
  const source = sourceMessage();
  source.text = "能不能设定一个逻辑"; // 纯中文，没有编码、没有长数字
  strictEqual(extractTokens(source.text).length, 0, "先确认这条确实抽不出 token");
  // 同会话、晚于提问的附件 → 必须命中（第 ③ 步的会话内扫描负责兜住这种情况）
  const hit = pickDelivery(
    source,
    [msg({ messageId: "om_same_chat_file", createTime: "2026-12-02 11:52", position: 103, msgType: "file", text: "<file key=\"k\" name=\"结论.xlsx\"/>" })],
    new Set(["oc_p2p"]),
    new Map(),
  );
  strictEqual(hit?.messageId, "om_same_chat_file", "抽不出关键词不代表没交付，会话内扫描必须兜住");
});

// ── 「是我们发的」不能只看 sender_type=app ──

test("G19 别的机器人（系统推送）不算我们的交付", () => {
  const source = sourceMessage();
  // 同一个群里、晚于提问、有实质内容，但 sender 是另一个 app
  const otherBot = msg({
    messageId: "om_other_bot",
    chatId: "oc_group",
    senderId: "cli_other_agent",
    senderType: "app",
    msgType: "post",
    text: "【系统推送】uat项目：VisaLam 品类：lounge 同步指定订单结束 订单号：[72611269912150]",
  });
  const ident = { selfAppId: "cli_example00000000", selfOpenId: "ou_owner" };
  strictEqual(
    pickDelivery(source, [otherBot], new Set(["oc_p2p", "oc_group"]), new Map(), ident, new Set()),
    undefined,
    "别的 app 发的不是我们的交付；把它当成交付会让真活没人干",
  );
  // 同一个候选，senderId 换成我们自己的 app → 必须命中
  strictEqual(
    pickDelivery(source, [{ ...otherBot, senderId: "cli_example00000000" }], new Set(["oc_p2p", "oc_group"]), new Map(), ident, new Set())?.messageId,
    "om_other_bot",
    "同一条件换成自己的 app id 就该命中",
  );
  // 没配 selfAppId（旧配置）→ 保持旧行为，不静默变成「永不命中」
  strictEqual(
    pickDelivery(source, [otherBot], new Set(["oc_p2p", "oc_group"]), new Map(), { selfAppId: "", selfOpenId: "ou_owner" }, new Set())?.messageId,
    "om_other_bot",
    "旧配置下不能把核对废掉",
  );
  // 台账里登记过 → 就算 app id 对不上也必须认（发送即登记，台账是硬证据）
  strictEqual(
    pickDelivery(source, [otherBot], new Set(["oc_p2p", "oc_group"]), new Map(), ident, new Set(["om_other_bot"]))?.messageId,
    "om_other_bot",
    "台账命中的消息是我们发的，不受 selfAppId 配错影响",
  );
});

test("G20 非 app 身份永远不算交付", () => {
  const source = sourceMessage();
  for (const senderType of ["user", "bot", ""]) {
    strictEqual(
      pickDelivery(
        source,
        [msg({ messageId: "om_" + senderType, chatId: "oc_group", senderType: senderType, msgType: "file", text: "<file key=\"k\"/>" })],
        new Set(["oc_p2p", "oc_group"]),
        new Map(),
        { selfAppId: "cli_example00000000", selfOpenId: "ou_owner" },
        new Set(),
      ),
      undefined,
      "senderType=" + senderType + " 不是我们的交付",
    );
  }
});

// 2026-12-08「全部补上」：交付走 --as user 发出（bot 身份发单聊报 230013），
// 飞书里与 owner 手打完全无法区分 —— 只能靠发件台账认。不认，交付核对永远漏判，活被重做。
test("G20b 台账登记过的 --as user 交付必须命中（文件正文里没有一条话术）", () => {
  const source = sourceMessage();
  const fileDelivered = msg({
    messageId: "om_user_file",
    chatId: "oc_p2p",
    senderId: "ou_owner",
    senderType: "user",
    msgType: "file",
    text: "<file key=\"file_v3_x\" name=\"P00001_核查.xlsx\"/>",
  });
  const ident = { selfAppId: "cli_example00000000", selfOpenId: "ou_owner" };
  // 台账没有这条 → 正文无话术 → 不算（旧行为：漏判）
  strictEqual(
    pickDelivery(source, [fileDelivered], new Set(["oc_p2p"]), new Map(), ident, new Set()),
    undefined,
    "没台账时无从证明是我们发的",
  );
  // 台账有这条 → 必须命中
  strictEqual(
    pickDelivery(source, [fileDelivered], new Set(["oc_p2p"]), new Map(), ident, new Set(["om_user_file"]))?.messageId,
    "om_user_file",
    "台账是我们 --as user 发出交付的唯一证据",
  );
});

// ── 配置里的 selfAppId 必须真的被读出来 ──
// 这个字段一旦加载器漏解析，写入 config.json 也完全静默无效 —— delivered 会退化成「现场问一次」，
// 而现场问失败时又退化成「任意 app 都算」，等于这次修的东西白修。
test("G21 loadConfig 必须解析 selfAppId（漏了会静默失效）", () => {
  const dir = mkdtempSync(join(tmpdir(), "ww-cfg-appid-"));
  try {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        version: "1.0.0",
        dataDir: dir,
        hosts: ["openclaw"],
        boardMode: "display",
        feishu: { baseToken: "b", tableId: "t", selfOpenId: "ou_owner", selfAppId: "cli_abc123" },
      }),
    );
    const cfg = loadConfig(dir);
    strictEqual(cfg.feishu?.selfAppId, "cli_abc123", "selfAppId 必须从配置里读出来");
    strictEqual(cfg.feishu?.selfOpenId, "ou_owner", "selfOpenId 照旧");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 抽不出关键词时的兜底：只列线索，绝不判命中 ──
// 为什么要有这条：纯中文需求（「能不能设定一个逻辑」）抽不出任何 token，关键词搜一条都发不出去，
// 于是「已交付核对」永远返回「没交付」—— 这是真盲区。但反过来把兜底扫到的消息直接判成命中更糟：
// 那些会话里我们发过的任何一条（别的需求的回执、别的群的播报）都长得像交付，判命中 = 活没人干。
// 所以兜底只回答「之后我们在哪些会话里发过东西」，落成 deliveryCheckError 里的线索，由人来认。

const SOURCE_NO_TOKEN_JSON = JSON.stringify({
  ok: true,
  data: {
    messages: [
      {
        chat_id: "oc_p2p",
        content: "能不能设定一个逻辑",
        create_time: "2026-12-02 11:45",
        message_id: "om_source",
        msg_type: "text",
        sender: { id: "ou_wxl", name: "李四", sender_type: "user" },
      },
    ],
    total: 1,
  },
});

const OUR_MESSAGE_IN_GROUP_JSON = JSON.stringify({
  ok: true,
  data: {
    messages: [
      {
        chat_id: "oc_group",
        chat_name: "项目协作群",
        content: "<file key=\"file_v3_00180_y\" name=\"别的需求的结论.xlsx\"/>",
        create_time: "2026-12-02 11:58",
        message_id: "om_other_work",
        msg_type: "file",
        sender: { id: "cli_app", name: "测试助手", sender_type: "app" },
      },
    ],
  },
});

function makeNoTokenLark(): FakeLark {
  const dir = mkdtempSync(join(tmpdir(), "ww-hints-"));
  const fakePath = join(dir, "fake-lark-cli");
  const markerPath = join(dir, "marker.txt");
  const payloadPath = join(dir, "payload.txt");
  const script = [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> '" + markerPath + "'",
    "for a in \"$@\"; do",
    "  case \"$a\" in",
    "    @*) cat \"${a#@}\" >> '" + payloadPath + "'; printf '\\n' >> '" + payloadPath + "' ;;",
    "  esac",
    "done",
    "case \"$*\" in",
    "  *+record-list*) printf '%s\\n' '" + POOL_EMPTY_JSON + "' ;;",
    "  *+record-batch-create*) printf '%s\\n' '{\"ok\":true,\"data\":{\"record_id_list\":[\"rec_new\"]}}' ;;",
    "  *+messages-mget*) printf '%s\\n' '" + SOURCE_NO_TOKEN_JSON + "' ;;",
    "  *+chat-search*) printf '%s\\n' '" + MEMBER_CHATS_JSON + "' ;;",
    "  *--chat-id\\ oc_group*) printf '%s\\n' '" + OUR_MESSAGE_IN_GROUP_JSON + "' ;;",
    "  *+messages-search*) printf '%s\\n' '" + SEARCH_EMPTY_JSON + "' ;;",
    "  *) printf '%s\\n' '" + SEARCH_EMPTY_JSON + "' ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(fakePath, script);
  chmodSync(fakePath, 0o755);
  return { dir: dir, fakePath: fakePath, markerPath: markerPath, payloadPath: payloadPath };
}

test("G22 抽不出关键词：兜底线索进 deliveryCheckError，但绝不判「已交付」", () => {
  const fx = makeNoTokenLark();
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      ["admit", "--message-id", "om_source", "--title", "设定一个逻辑", "--requester", "李四", "--requester-open-id", "ou_wxl"],
      cap.deps,
    );
    strictEqual(code, 0, "线索不是错误，不能拦住建单");
    const printed = JSON.parse(cap.out.join("\n")) as { state: string; delivered: boolean; deliveryCheckError?: string };
    strictEqual(printed.delivered, false, "线索不是交付证据：判成已交付会让这行落「待验收」，真活就没人干");
    strictEqual(printed.state, "已排期", "没核对成就照常排期");
    const err = printed.deliveryCheckError ?? "";
    strictEqual(err.indexOf("没有可检索的关键词") !== -1, true, "要说清是抽不出关键词");
    strictEqual(err.indexOf("项目协作群") !== -1, true, "线索要指名在哪个会话看到的");
    strictEqual(err.indexOf("人工确认") !== -1, true, "必须交给人认，不许自己下结论");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
