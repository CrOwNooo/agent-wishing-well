// `wishing-well send` 与发件台账的验收套件（2026-12-08「全部补上」）。
//
// 为什么要专门钉这一组：我们发飞书消息有两种身份，而 `--as user` 发出去的消息在飞书里
// 与 owner 亲手打的字**完全无法区分**（消息字段里没有任何一项标记「这条是应用代发的」，实测）。
// 于是「这条是不是我们发的」只能靠发件台账（<dataDir>/outbound.jsonl）。
// 台账漏记一次，代价是：下一轮巡检把我们自己发的回执当成新需求重新建单，
// 或者交付核对把我们自己发的交付文件判成「不是我们的」—— 活被重做一遍。
// 真实事故：WW-DDB4A06B、WW-1BB4CBCE、WW-C9DCFC5D。
//
// 全程假 lark-cli：夹具现造在 mkdtempSync 里，跑完即删，不联网、不碰真飞书。
import { strictEqual, deepStrictEqual } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import type { CliDeps } from "../src/cli.ts";
import { appendOutbound, readOutbound } from "../src/log.ts";
import { parseSendResult } from "../src/channels/feishu/notify.ts";
import { isCandidate } from "../src/channels/feishu/watch.ts";
import type { ChatMessage } from "../src/channels/feishu/watch.ts";

const NOW = "2026-12-08T06:30:00.000Z";

interface FakeLark {
  dir: string;
  fakePath: string;
  markerPath: string;
}

// 假 lark-cli：把 argv 记进 marker，按 SEND_JSON 回一条「发送成功」。
// 故意只认 +messages-send：send 子命令只该调这一条命令。
function makeFakeLark(sendJson: string): FakeLark {
  const dir = mkdtempSync(join(tmpdir(), "ww-send-"));
  const fakePath = join(dir, "fake-lark-cli");
  const markerPath = join(dir, "marker.txt");
  const script = [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> '" + markerPath + "'",
    "case \"$*\" in",
    "  *+messages-send*) printf '%s\\n' '" + sendJson + "' ;;",
    "  *) printf '%s\\n' '{\"ok\":true}' ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(fakePath, script);
  chmodSync(fakePath, 0o755);
  return { dir: dir, fakePath: fakePath, markerPath: markerPath };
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
        selfOpenId: "ou_owner",
        selfAppId: "cli_self",
      },
    }),
  );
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

function markerLines(markerPath: string): string[] {
  if (!existsSync(markerPath)) return [];
  return readFileSync(markerPath, "utf8").split("\n").filter((line) => line !== "");
}

function message(patch: Partial<ChatMessage>): ChatMessage {
  return {
    messageId: "om_x",
    chatId: "oc_p2p",
    chatName: "单聊",
    senderId: "ou_other",
    senderName: "别人",
    senderType: "user",
    msgType: "text",
    text: "帮我查一下 P00001",
    createTime: "2026-12-08 14:20",
    position: 1,
    replyTo: "",
    quote: "",
    replyToSenderId: "",
    replyToSenderType: "",
    quoteIsSelf: false,
    chatMode: "p2p",
    chatPeerOpenId: "",
    senderIsOwner: false,
    ownerSummon: false,
    ownerSummonTarget: "",
    lastOurMessageAt: "",
    lastOurMessageMinutesAgo: null,
    ...patch,
  };
}

// ── 台账本身 ──

test("L1 台账：写进去读得回；坏行跳过不炸；空 messageId 直接拒收", () => {
  const dir = mkdtempSync(join(tmpdir(), "ww-outbound-"));
  try {
    strictEqual(readOutbound(dir).size, 0, "一次都没发过 → 空集，不抛");
    strictEqual(appendOutbound(dir, { ts: NOW, messageId: "om_a", chatId: "ou_x", kind: "notify" }), true);
    strictEqual(appendOutbound(dir, { ts: NOW, messageId: "om_b", chatId: "oc_y", kind: "delivery" }), true);
    // 没有 messageId 的记录没有任何意义：宁可拒收，也不要往台账里塞脏行
    strictEqual(appendOutbound(dir, { ts: NOW, messageId: "", chatId: "oc_z", kind: "other" }), false);
    deepStrictEqual([...readOutbound(dir)].sort(), ["om_a", "om_b"]);
    // 手工塞一行半截 JSON（模拟崩溃），后面的好记录必须照旧读出来
    writeFileSync(join(dir, "outbound.jsonl"), readFileSync(join(dir, "outbound.jsonl"), "utf8") + '{"ts":"x","mess\n', "utf8");
    deepStrictEqual([...readOutbound(dir)].sort(), ["om_a", "om_b"], "坏行跳过，好行一条不少");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L2 parseSendResult：顶层与 data 里的 message_id 都认，取不到返回空串", () => {
  deepStrictEqual(parseSendResult('{"message_id":"om_top","chat_id":"oc_1"}'), { messageId: "om_top", chatId: "oc_1" });
  deepStrictEqual(parseSendResult('{"data":{"message_id":"om_nested","chat_id":"oc_2"}}'), { messageId: "om_nested", chatId: "oc_2" });
  deepStrictEqual(parseSendResult('{"ok":true}'), { messageId: "", chatId: "" }, "取不到就是空串，绝不编一个");
  deepStrictEqual(parseSendResult("not json"), { messageId: "", chatId: "" }, "非 JSON 不许抛，发送已经成功了");
});

// ── send 子命令 ──

test("L3 send 发单聊：以 user 身份发、返回 messageId、并且登记进台账", () => {
  const fx = makeFakeLark('{"message_id":"om_sent_1","chat_id":"oc_p2p"}');
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(["send", "--user-id", "ou_wxl", "--markdown", "已收到，已排期：核查 P00001（WW-1BB4CBCE）"], cap.deps);
    strictEqual(code, 0, "发送成功必须返回 0");
    const printed = JSON.parse(cap.out.join("\n")) as { ok: boolean; messageId: string; recorded: boolean };
    strictEqual(printed.messageId, "om_sent_1");
    strictEqual(printed.recorded, true, "发出去就必须记上账 —— 这是 send 存在的唯一理由");
    // 身份必须是 user：bot 身份发单聊会报 230013
    const line = markerLines(fx.markerPath)[0] ?? "";
    strictEqual(line.indexOf("--as user") !== -1, true, "一律以 owner 身份发送");
    strictEqual(line.indexOf("--user-id ou_wxl") !== -1, true, "单聊按 open_id 发");
    // 台账真的落盘了，而且能被判断层读回来
    strictEqual(readOutbound(fx.dir).has("om_sent_1"), true, "台账里必须有这条 message_id");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("L4 send 发群：--chat-id 走群消息，同样记账", () => {
  const fx = makeFakeLark('{"message_id":"om_sent_group","chat_id":"oc_group"}');
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(["send", "--chat-id", "oc_group", "--markdown", "【许愿池】本周收口"], cap.deps);
    strictEqual(code, 0);
    const line = markerLines(fx.markerPath)[0] ?? "";
    strictEqual(line.indexOf("--chat-id oc_group") !== -1, true);
    strictEqual(line.indexOf("--as user") !== -1, true);
    strictEqual(readOutbound(fx.dir).has("om_sent_group"), true);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("L5 send 的三种非法入参：一个请求都不发（退出 2）", () => {
  const fx = makeFakeLark('{"message_id":"om_never"}');
  try {
    writeConfig(fx.dir, fx);
    // 收件人一个都没给
    let cap = makeDeps(fx.dir);
    strictEqual(main(["send", "--markdown", "x"], cap.deps), 2);
    // 两个都给：不知道该发哪
    cap = makeDeps(fx.dir);
    strictEqual(main(["send", "--user-id", "ou_a", "--chat-id", "oc_b", "--markdown", "x"], cap.deps), 2);
    // 正文为空
    cap = makeDeps(fx.dir);
    strictEqual(main(["send", "--user-id", "ou_a"], cap.deps), 2);
    strictEqual(markerLines(fx.markerPath).length, 0, "参数不合法时不许碰飞书");
    strictEqual(readOutbound(fx.dir).size, 0, "没发出去就绝不许记账");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("L6 send 取不到 message_id：消息算发出去了，但必须明说台账没记上（不许静默）", () => {
  const fx = makeFakeLark('{"ok":true}');
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(["send", "--user-id", "ou_wxl", "--markdown", "回执"], cap.deps);
    strictEqual(code, 0, "消息确实发出去了，不该因为记账失败而报失败");
    const printed = JSON.parse(cap.out.join("\n")) as { recorded: boolean };
    strictEqual(printed.recorded, false);
    strictEqual(cap.err.join("\n").indexOf("没登记发件台账") !== -1, true, "必须把这件事说出来 —— 静默漏记才是真难查的故障");
    strictEqual(readOutbound(fx.dir).size, 0);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ── 端到端：send 发出去 → 判断层不再把它当新需求 ──
// 上面几条证明「记账了」，这条证明「记账真的救了下一轮巡检」：
// 用 send 写出来的真台账文件 + 真 isCandidate，中间不塞任何手搓的 Set。
test("L7 端到端：send 发出的消息，判断层靠台账认出来（台账文件 → readOutbound → isCandidate）", () => {
  const fx = makeFakeLark('{"message_id":"om_receipt_1","chat_id":"oc_p2p"}');
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    // 一条**不带任何固定话术**的消息：这正是交付说明/文件的样子
    strictEqual(main(["send", "--user-id", "ou_wxl", "--markdown", "结论：99.90 是 11 月价，88.80 是 10 月价，两个数都对。"], cap.deps), 0);
    const ledger = readOutbound(fx.dir); // 只读磁盘，不引用 send 的任何内存状态
    strictEqual(ledger.has("om_receipt_1"), true, "前提：send 真的把 message_id 落盘了");

    // 身份信息缺失（老配置没填 selfOpenId）时，话术兜底也失效 —— 只剩台账能证明是我们发的
    const blind = { selfAppId: "", selfOpenId: "" };
    const sent = message({
      messageId: "om_receipt_1",
      senderId: "ou_owner",
      senderType: "user",
      msgType: "post",
      text: "结论：99.90 是 11 月价，88.80 是 10 月价，两个数都对。",
    });
    strictEqual(isCandidate(sent, blind, ledger), false, "台账里有的消息是我们发的，不许当成人提的新需求");
    // 反证：同一个 messageId 不在台账里 → 会被当成候选（说明「不算」确实是台账带来的）
    strictEqual(isCandidate(sent, blind, new Set()), true, "没有台账时无从证明，只能放行 —— 这正是漏判的来源");
    // 正常配置下再确认一次（话术与台账任一条命中即可）
    strictEqual(isCandidate(sent, { selfAppId: "cli_self", selfOpenId: "ou_owner" }, ledger), false);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
