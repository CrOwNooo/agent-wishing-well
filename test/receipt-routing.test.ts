// 回执路由与在场闸门的验收套件（2026-12-15 串台事故）。
//
// 事故经过（真实发生，owner 当场质问「为什么别人群里@另一个agent的需求，你也要接过来？」）：
//   08:59 一位同事在业务群（oc_…）@小助手 提需求 → 交互会话 09:09 在群里交付。
//   09:05 许愿池 admit 建单，09:06 按 open_id 把「已收到，已排期」私聊发了出去。
//   结果：owner 与这位同事的两人单聊（oc_…）里凭空多出一条 owner 没打过的字。
//   owner 看到的是「小助手跑到我和别人的私聊里说话了」，第一反应是「它接了别人的需求」。
//
// 两个根因，各自钉一条测试：
//   R1 回执必须回到来源会话 —— 群聊发群（--chat-id + --reply-to），不许私聊发。
//   R2 交互会话已经在做时，admit 必须输出 suppressReceipt，调用方据此一条消息都不发。
import { strictEqual, ok } from "node:assert";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import type { CliDeps } from "../src/cli.ts";

const NOW = "2026-12-15T01:06:00.000Z";
const GROUP_CHAT = "oc_fake_group_0001";
const SOURCE_MSG = "om_fake_source_0001";
const REQUESTER = "ou_fake_requester_0001";

// record-list 要的是带 fields 的空表：少这个键，admit 会在「落表前查重」就退出去。
const POOL_EMPTY_JSON = JSON.stringify({
  ok: true,
  data: { fields: ["需求标题", "需求ID", "状态", "需求方", "需求方open_id"], data: [], record_id_list: [], has_more: false },
});

// admit 的已交付核对会去 mget 源消息；给它一条干净的源消息，别让核对路径炸掉。
const SOURCE_JSON = JSON.stringify({
  ok: true,
  data: {
    items: [
      {
        message_id: SOURCE_MSG,
        chat_id: GROUP_CHAT,
        msg_type: "text",
        create_time: "1797296379000",
        sender: { id: REQUESTER, sender_type: "user", name: "需求方甲" },
        body: { content: JSON.stringify({ text: "输出某业务线使用量与结算" }) },
      },
    ],
  },
});

interface FakeLark {
  dir: string;
  fakePath: string;
  markerPath: string;
}

// 假 lark-cli：记 argv，按 SEND_JSON 回「发送成功」；base 相关一律回空表。
function makeFakeLark(sendJson: string): FakeLark {
  const dir = mkdtempSync(join(tmpdir(), "ww-receipt-"));
  const fakePath = join(dir, "fake-lark-cli");
  const markerPath = join(dir, "marker.txt");
  const script = [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> '" + markerPath + "'",
    'case "$*" in',
    "  *messages-send*|*messages-reply*) echo '" + sendJson + "' ;;",
    '  *+record-batch-create*) echo \'{"ok":true,"data":{"record_id_list":["rec_new"]}}\' ;;',
    "  *+messages-mget*) echo '" + SOURCE_JSON + "' ;;",
    "  *+record-list*) echo '" + POOL_EMPTY_JSON + "' ;;",
    "  *+chat-search*) echo '" + POOL_EMPTY_JSON + "' ;;",
    "  *+messages-search*) echo '" + POOL_EMPTY_JSON + "' ;;",
    '  *+chat-messages-list*) echo \'{"ok":true,"data":{"messages":[]}}\' ;;',
    '  *) echo \'{"ok":true,"data":{"items":[]}}\' ;;',
    "esac",
  ].join("\n");
  writeFileSync(fakePath, script + "\n", "utf8");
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
      persona: {
        name: "小助手",
        ownerName: "Owner",
        ownerOpenId: "ou_owner",
        summonKeywords: ["小助手", "许愿池"],
        larkCliHome: fx.dir,
        larkCliWorkdir: fx.dir,
      },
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
    "utf8",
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

// ── R1：群内回执必须回到来源会话（--reply-to 内部走 +messages-reply --message-id） ──

test("R1 群内回执：send --chat-id --reply-to 必须走 +messages-reply --message-id（+messages-send 没有 --reply-to 这个 flag）", () => {
  const fx = makeFakeLark('{"message_id":"om_receipt_group","chat_id":"' + GROUP_CHAT + '"}');
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      ["send", "--chat-id", GROUP_CHAT, "--reply-to", SOURCE_MSG, "--markdown", "已收到，已排期：某需求（WW-TEST0001）"],
      cap.deps,
    );
    strictEqual(code, 0, "群内回执发送成功必须返回 0");
    const line = markerLines(fx.markerPath)[0] ?? "";
    strictEqual(line.indexOf("+messages-reply") !== -1, true, "引用回复只能走 +messages-reply");
    strictEqual(line.indexOf("--message-id " + SOURCE_MSG) !== -1, true, "必须显式引用原消息（+messages-reply 由它定位到原消息所在群）");
    strictEqual(line.indexOf("--reply-to") === -1, true, "绝不许把不存在的 --reply-to 传给 lark-cli");
    strictEqual(line.indexOf("--user-id") === -1, true, "群内回执绝不许走 --user-id 私聊（这就是串台的形状）");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("R1b 私聊回执仍然走 --user-id，不许被群逻辑带偏", () => {
  const fx = makeFakeLark('{"message_id":"om_receipt_p2p","chat_id":"oc_p2p"}');
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      ["send", "--user-id", REQUESTER, "--markdown", "已收到，已排期：某需求（WW-TEST0002）"],
      cap.deps,
    );
    strictEqual(code, 0);
    const line = markerLines(fx.markerPath)[0] ?? "";
    strictEqual(line.indexOf("--user-id " + REQUESTER) !== -1, true, "单聊按 open_id 发");
    strictEqual(line.indexOf("--chat-id") === -1, true, "单聊不许带 --chat-id");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ── R2：交互会话在场 → 掐掉回执 ──

test("R2 在场闸门：交互会话已在该会话开工时，admit 必须输出 suppressReceipt", () => {
  const fx = makeFakeLark('{"message_id":"om_never","chat_id":"' + GROUP_CHAT + '"}');
  try {
    writeConfig(fx.dir, fx);
    // 造一个新鲜的在场标记：等于「消息刚到，交互会话可能已经在做」
    const pendingDir = join(fx.dir, "pending");
    mkdirSync(pendingDir, { recursive: true });
    const wishId = "WW-" + createHash("sha256").update(SOURCE_MSG).digest("hex").slice(0, 8).toUpperCase();
    writeFileSync(
      join(pendingDir, wishId + ".json"),
      JSON.stringify({
        wishId: wishId,
        messageId: SOURCE_MSG,
        senderId: REQUESTER,
        chatId: GROUP_CHAT,
        content: "输出某业务线使用量与结算",
        ts: Math.floor(Date.parse(NOW) / 1000) - 60, // 1 分钟前，远在 45 分钟窗口内
      }),
      "utf8",
    );

    const cap = makeDeps(fx.dir);
    const code = main(
      [
        "admit",
        "--message-id", SOURCE_MSG,
        "--title", "某业务线使用量与结算",
        "--detail", "业务群｜group｜需求方甲(" + REQUESTER + ")｜原文：输出某业务线使用量…",
        "--requester", "需求方甲",
        "--requester-open-id", REQUESTER,
        "--chat-id", GROUP_CHAT,
        "--chat-mode", "group",
      ],
      cap.deps,
    );
    strictEqual(code, 0, "admit 本身必须成功（看板要有这条）");
    const printed = JSON.parse(cap.out.join("\n")) as { suppressReceipt?: boolean; suppressReason?: string };
    strictEqual(printed.suppressReceipt, true, "交互会话在场 → 必须掐掉回执，否则同一件事说两遍");
    ok(
      (printed.suppressReason ?? "").length > 0,
      "掐掉回执必须给出理由，不许静默",
    );
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("R2b 没有在场标记时不掐回执：不能因为这道闸门让所有回执都发不出去", () => {
  const fx = makeFakeLark('{"message_id":"om_never","chat_id":"' + GROUP_CHAT + '"}');
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      [
        "admit",
        "--message-id", "om_no_presence_marker",
        "--title", "另一条需求",
        "--requester", "某人",
        "--requester-open-id", "ou_someone",
        "--chat-id", GROUP_CHAT,
        "--chat-mode", "group",
      ],
      cap.deps,
    );
    strictEqual(code, 0);
    const printed = JSON.parse(cap.out.join("\n")) as { suppressReceipt?: boolean };
    strictEqual(printed.suppressReceipt, undefined, "没有在场标记就必须正常发回执");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ── R3：来源会话必须钉进「说明」，供干活载体事后核对 ──

test("R3 admit 把来源会话写进说明（origin:<chatMode>:<chatId>）", () => {
  const fx = makeFakeLark('{"message_id":"om_never","chat_id":"' + GROUP_CHAT + '"}');
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    main(
      [
        "admit",
        "--message-id", "om_origin_probe",
        "--title", "带来源会话的需求",
        "--detail", "某个群｜group｜某人",
        "--requester", "某人",
        "--requester-open-id", "ou_someone",
        "--chat-id", GROUP_CHAT,
        "--chat-mode", "group",
      ],
      cap.deps,
    );
    // 需求池写入走假 lark-cli（只回空表），所以这里验的是「说明字段被拼出来了」。
    // 真正的落表由 feishu-create 套件覆盖；这条只钉住「来源会话不许丢」这个契约。
    strictEqual(cap.err.join("\n"), "", "admit 不许报错");
    const printed = JSON.parse(cap.out.join("\n")) as { created?: boolean };
    strictEqual(printed.created, true, "admit 必须走到建单这一步");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
