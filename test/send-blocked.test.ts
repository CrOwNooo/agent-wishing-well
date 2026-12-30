// 外部群 230027 的降级（WW-14D21888，2026-12-25 RSI t3）。
//
// 线上实况：外部群（external=true，成员跨租户）里，以 user 身份发群消息必被拒：
//   lark-cli im +messages-reply --as user → code 230027 authorization/user_unauthorized
// 12-25 04:06 的回执因此原样重试两次（31s / 37s），两次都是同一个 230027；第三次才改发 owner 私聊告警。
// 重试永远无效（授权/租户策略，不是抖动），需求方一条都收不到。
//
// 本套件钉住：
//   1) 230027 识别为 authorization 类失败，不再原样重试；
//   2) 降级为一次 owner 私聊告警（带 wishId / 目标群 / 原消息 id），并记账 send.blocked；
//   3) 非授权类失败保持原行为（只记 send.error，不发告警）；
//   4) owner 告警也失败时不静默：输出里明确说告警没发出去。
// 全程假 lark-cli：夹具现造在 mkdtempSync 里，跑完即删，不联网、不碰真飞书。
import { strictEqual } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import type { CliDeps } from "../src/cli.ts";
import { readOutbound } from "../src/log.ts";
import { classifySendFailure, ownerAlertMarkdown } from "../src/channels/feishu/send-guard.ts";

const NOW = "2026-12-25T04:06:31.000Z";
const OWNER = "ou_owner";
const REQUESTER = "ou_requester";
const EXT_GROUP = "oc_ext_group";
const SOURCE_MSG = "om_fake_source_0001";

function larkError(code: number, type: string, subtype: string): string {
  return (
    "Command failed: lark-cli im +messages-reply --as user\n" +
    JSON.stringify({
      ok: false,
      identity: "user",
      error: { type: type, subtype: subtype, code: code, message: "access denied for this operation" },
    })
  );
}

interface FakeLark {
  dir: string;
  fakePath: string;
  markerPath: string;
}

// 假 lark-cli：除「发给 owner 的告警」外一律按 failBody 失败。
// 判据用 --user-id ou_owner：owner 告警走的是单聊，能发通；群消息必失败。
function makeFakeLark(failBody: string, alertFails: boolean = false): FakeLark {
  const dir = mkdtempSync(join(tmpdir(), "ww-blocked-"));
  const fakePath = join(dir, "fake-lark-cli");
  const markerPath = join(dir, "marker.txt");
  const script = [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> '" + markerPath + "'",
    "case \"$*\" in",
    "  *\"--user-id " + OWNER + "\"*)" +
      (alertFails
        ? " printf '%s\\n' 'alert send failed' 1>&2; exit 1 ;;"
        : " printf '%s\\n' '{\"message_id\":\"om_alert_1\",\"chat_id\":\"" + OWNER + "\"}'; exit 0 ;;"),
    "  *messages-send*|*messages-reply*) printf '%s\\n' '" + failBody.replace(/'/g, "'\\''") + "' 1>&2; exit 1 ;;",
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
      persona: { name: "小助手", ownerName: "Owner", ownerOpenId: OWNER },
      feishu: {
        baseToken: "fake-base",
        tableId: "fake-table",
        cliBin: fx.fakePath,
        cliHome: fx.dir,
        cliWorkdir: fx.dir,
        selfOpenId: OWNER,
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
      out: (line: string): void => { out.push(line); },
      err: (line: string): void => { err.push(line); },
      now: (): string => NOW,
      dataDir: dataDir,
    },
  };
}

// 告警正文是多行 markdown：printf 会把一条调用打成多行。所以「调用次数」按「行首 im +messages-」数，
// 而「告警正文里有什么」用整份文本判 —— 两者不能混。
function markerCalls(markerPath: string): string[] {
  if (!existsSync(markerPath)) return [];
  const lines = readFileSync(markerPath, "utf8").split("\n");
  const out: string[] = [];
  let current: string[] | null = null;
  for (const line of lines) {
    if (line.startsWith("im +messages-")) {
      if (current !== null) out.push(current.join("\n"));
      current = [line];
      continue;
    }
    if (current !== null) current.push(line);
  }
  if (current !== null) out.push(current.join("\n"));
  return out;
}

function markerText(markerPath: string): string {
  return existsSync(markerPath) ? readFileSync(markerPath, "utf8") : "";
}

test("S1 classifySendFailure：230027 / authorization 才算授权类，参数错不算", () => {
  const blocked = classifySendFailure(larkError(230027, "authorization", "user_unauthorized"));
  strictEqual(blocked.authorization, true);
  strictEqual(blocked.code, 230027);
  strictEqual(blocked.subtype, "user_unauthorized");
  strictEqual(blocked.retryable, false);

  const other = classifySendFailure(larkError(230013, "api", "unknown"));
  strictEqual(other.authorization, false, "230013 不是外部群授权问题，不许乱走告警");

  const garbage = classifySendFailure("Command failed: unknown flag \"--reply-to\"");
  strictEqual(garbage.authorization, false, "解析不出 JSON 就按普通失败处理，绝不猜");
});

test("S2 外部群 230027：不重试，只发一次 owner 告警，并记账 send.blocked", () => {
  const fx = makeFakeLark(larkError(230027, "authorization", "user_unauthorized"));
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      ["send", "--chat-id", EXT_GROUP, "--reply-to", SOURCE_MSG, "--wish-id", "WW-TEST0001", "--markdown", "已收到，已排期：某需求（WW-TEST0001）"],
      cap.deps,
    );
    strictEqual(code, 1, "原发送失败就该返回非 0（调用方据此不再重试）");
    const calls = markerCalls(fx.markerPath);
    strictEqual(calls.length, 2, "恰好两次调用：原发送 1 次 + owner 告警 1 次，绝无重试");
    strictEqual(calls[0]?.indexOf("+messages-reply") !== -1, true, "第一次是原群内引用回复");
    strictEqual(calls[1]?.indexOf("--user-id " + OWNER) !== -1, true, "第二次降级为 owner 私聊告警");
    const alert = calls[1] ?? "";
    strictEqual(alert.indexOf("WW-TEST0001") !== -1, true, "告警要带 wishId");
    strictEqual(alert.indexOf(SOURCE_MSG) !== -1, true, "告警要带原消息 id");
    strictEqual(alert.indexOf(EXT_GROUP) !== -1, true, "告警要带目标群");

    const printed = JSON.parse(cap.out.join("\n")) as { ok: boolean; blocked: boolean; alertSent: boolean; retried: boolean };
    strictEqual(printed.ok, false);
    strictEqual(printed.blocked, true);
    strictEqual(printed.alertSent, true);
    strictEqual(printed.retried, false);

    const runs = readFileSync(join(fx.dir, "runs.jsonl"), "utf8");
    strictEqual(runs.indexOf("send.blocked") !== -1, true, "台账要记 send.blocked");
    strictEqual(readOutbound(fx.dir).has("om_alert_1"), true, "owner 告警发出去了也要记进发件台账");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("S3 非授权类失败：保持原行为 —— 只记 send.error，不发 owner 告警", () => {
  const fx = makeFakeLark(larkError(230013, "api", "unknown"));
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      ["send", "--chat-id", EXT_GROUP, "--markdown", "已收到，已排期：某需求（WW-TEST0001）"],
      cap.deps,
    );
    strictEqual(code, 1);
    strictEqual(markerCalls(fx.markerPath).length, 1, "普通失败不许发 owner 告警");
    const runs = readFileSync(join(fx.dir, "runs.jsonl"), "utf8");
    strictEqual(runs.indexOf("send.error") !== -1, true);
    strictEqual(runs.indexOf("send.blocked") === -1, true);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("S4 owner 告警也失败：不许静默 —— 输出里明说告警没发出去", () => {
  const fx = makeFakeLark(larkError(230027, "authorization", "user_unauthorized"), true);
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      ["send", "--chat-id", EXT_GROUP, "--wish-id", "WW-TEST0001", "--markdown", "回执（WW-TEST0001）"],
      cap.deps,
    );
    strictEqual(code, 1);
    const printed = JSON.parse(cap.out.join("\n")) as { alertSent: boolean };
    strictEqual(printed.alertSent, false);
    strictEqual(cap.err.join("\n").indexOf("owner 告警也没发出去") !== -1, true, "告警失败必须说出来，不能静默");
    const runs = readFileSync(join(fx.dir, "runs.jsonl"), "utf8");
    strictEqual(runs.indexOf("send.blocked") !== -1, true, "失败也要记 send.blocked（含告警失败原因）");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("S5 ownerAlertMarkdown：正文写清需求、需求方、目标、原消息、失败码与「需人工转达」", () => {
  const text = ownerAlertMarkdown({
    wishId: "WW-TEST0001",
    requesterOpenId: REQUESTER,
    chatId: EXT_GROUP,
    replyTo: SOURCE_MSG,
    code: 230027,
    reason: "user_unauthorized",
  });
  strictEqual(text.indexOf("外部群回执未送达") !== -1, true);
  strictEqual(text.indexOf("需人工转达") !== -1, true);
  strictEqual(text.indexOf("WW-TEST0001") !== -1, true);
  strictEqual(text.indexOf(REQUESTER) !== -1, true);
  strictEqual(text.indexOf(EXT_GROUP) !== -1, true);
  strictEqual(text.indexOf(SOURCE_MSG) !== -1, true);
  strictEqual(text.indexOf("230027") !== -1, true);
});
