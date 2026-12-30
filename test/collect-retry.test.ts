// collect 的会话目录重试与窗口回补（WW-E53CAAED）。
//
// 线上实况：im +chat-list 间歇性回 2200 server_error（lark-cli 自己在 JSON 里标 retryable:true），
// collect 只拉一次、失败即整轮放弃 —— 那一轮 5 分钟窗口一个会话都没扫，消息永久漏收。
// 这里钉三件事：① retryable 失败要退避重试；② 非 retryable 一次都不重试（别拿重试掩盖参数错误）；
// ③ 重试也失败时记下「从哪一刻起没扫」，下一轮把窗口左端拉回去补（有上限，不许把窗口拉到无穷大）。
import { strictEqual, ok } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import type { CliDeps } from "../src/cli.ts";
import { isRetryableLarkFailure, runLarkWithRetry } from "../src/channels/feishu/client.ts";
import { applyBackfill, clearPendingSince, markPendingSince, MAX_BACKFILL_HOURS, readPendingSince } from "../src/store/collect-backfill.ts";

const NOW = "2026-01-01T12:00:00.000Z";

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

// 假 lark-cli：chat-list 前 failTimes 次按 failBody 失败，之后成功；调用次数记进 counter 文件。
function writeFakeLark(dir: string, failTimes: number, failBody: string): string {
  const fakePath = join(dir, "fake-lark-cli");
  const counterPath = join(dir, "chatlist-count.txt");
  const chatListOk = JSON.stringify({
    data: {
      chats: [
        { chat_id: "oc_one", chat_mode: "p2p", name: "会话一", p2p_target_id: "ou_a" },
      ],
    },
  });
  const messages = JSON.stringify({
    data: {
      messages: [{
        message_id: "om_retry_1",
        chat_id: "oc_one",
        chat_name: "会话一",
        sender: { id: "ou_a", name: "张三", sender_type: "user" },
        msg_type: "text",
        content: "帮我做一件事",
        create_time: "2026-01-01 11:30",
        reply_to: "",
      }],
    },
  });
  const recordList = JSON.stringify({ data: { fields: [], data: [], record_id_list: [], has_more: false } });
  const script = [
    "#!/bin/sh",
    'case "$2" in',
    "  +chat-list)",
    "    n=0",
    "    [ -f '" + counterPath + "' ] && n=$(cat '" + counterPath + "')",
    "    n=$((n+1))",
    "    printf '%s' \"$n\" > '" + counterPath + "'",
    "    if [ \"$n\" -le " + String(failTimes) + " ]; then",
    // lark-cli 失败时把那段 JSON 打到 stderr（实测 runs.jsonl 里的 collect.error 就是它）：
    // 判据读的是 runLark 收进 error 的那段文本，所以假 CLI 也必须走 stderr。
    "      printf '%s\\n' '" + failBody.replace(/'/g, "'\\''") + "' 1>&2",
    "      exit 1",
    "    fi",
    "    printf '%s' '" + chatListOk + "'",
    "    ;;",
    "  +messages-search) exit 1 ;;",
    "  +chat-messages-list) printf '%s' '" + messages + "' ;;",
    "  +record-list) printf '%s' '" + recordList + "' ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(fakePath, script);
  chmodSync(fakePath, 0o755);
  return fakePath;
}

function writeConfig(dir: string, fakeLark: string): void {
  writeFileSync(join(dir, "config.json"), JSON.stringify({
    version: "1.0.0",
    dataDir: dir,
    feishu: { baseToken: "base-fake", tableId: "tbl-fake", cliBin: fakeLark, cliHome: dir, cliWorkdir: dir },
    hosts: ["openclaw"],
    boardMode: "display",
  }), "utf8");
}

const RETRYABLE_BODY = JSON.stringify({
  ok: false,
  error: { type: "api", subtype: "server_error", code: 2200, message: "check incr user_access_token scope fail", retryable: true },
});

const FATAL_BODY = JSON.stringify({
  ok: false,
  error: { type: "api", subtype: "param_error", code: 99992354, message: "invalid open_message_id" },
});

// 退避等待在测试里压到 0：次数与判据是这套用例要钉的，不是真实墙钟。
function withZeroBackoff<T>(run: () => T): T {
  const prev = process.env.WISHING_WELL_LARK_RETRY_BASE_MS;
  process.env.WISHING_WELL_LARK_RETRY_BASE_MS = "0";
  try {
    return run();
  } finally {
    if (prev === undefined) delete process.env.WISHING_WELL_LARK_RETRY_BASE_MS;
    else process.env.WISHING_WELL_LARK_RETRY_BASE_MS = prev;
  }
}

test("R1 retryable 失败按次数重试：前 2 次 2200，第 3 次成功 → collect 跑通且 attempts=3", () => {
  const dir = mkdtempSync(join(tmpdir(), "ww-collect-retry-"));
  try {
    writeConfig(dir, writeFakeLark(dir, 2, RETRYABLE_BODY));
    const cap = makeDeps(dir);
    withZeroBackoff(() => {
      strictEqual(main(["collect"], cap.deps), 0, "重试救回来之后 collect 必须成功");
    });
    const printed = JSON.parse(cap.out.join("\n")) as Record<string, unknown>;
    strictEqual(printed["count"], 1, "第 3 次拿到的会话目录里那条消息必须被端出来");
    const count = Number(readFileSync(join(dir, "chatlist-count.txt"), "utf8"));
    strictEqual(count, 3, "chat-list 恰好被调 3 次（2 次失败 + 1 次成功）");
    strictEqual(existsSync(join(dir, "collect-backfill.json")), false, "救回来了就不该留待补标记");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R2 三次都 2200：collect 失败并留下「从窗口左端起待补」标记", () => {
  const dir = mkdtempSync(join(tmpdir(), "ww-collect-retry-"));
  try {
    writeConfig(dir, writeFakeLark(dir, 99, RETRYABLE_BODY));
    const cap = makeDeps(dir);
    let code = 0;
    withZeroBackoff(() => {
      code = main(["collect"], cap.deps);
    });
    strictEqual(code, 1, "重试用尽仍然失败必须退出 1");
    const count = Number(readFileSync(join(dir, "chatlist-count.txt"), "utf8"));
    strictEqual(count, 3, "总尝试次数 = 3，不许无限重试");
    const pending = readPendingSince(dir);
    ok(pending !== undefined, "失败必须留下待补标记");
    // 窗口左端 = 12:00 往前 90 分钟再减 settle 1 分钟 = 10:29
    // 窗口左端是带本地偏移的串（windowOf 的输出），这里比时刻而不是比字面量。
    strictEqual(Date.parse(pending ?? ""), Date.parse("2026-01-01T10:29:00.000Z"), "待补时刻就是这一轮的窗口左端");
    const runs = readFileSync(join(dir, "runs.jsonl"), "utf8");
    ok(runs.indexOf("collect.error") >= 0, "仍要记一条 collect.error 让缺口可见");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R3 非 retryable 失败一次都不重试（别拿重试掩盖参数错误）", () => {
  const dir = mkdtempSync(join(tmpdir(), "ww-collect-retry-"));
  try {
    writeConfig(dir, writeFakeLark(dir, 99, FATAL_BODY));
    const cap = makeDeps(dir);
    let code = 0;
    withZeroBackoff(() => {
      code = main(["collect"], cap.deps);
    });
    strictEqual(code, 1, "失败退出 1");
    const count = Number(readFileSync(join(dir, "chatlist-count.txt"), "utf8"));
    strictEqual(count, 1, "非 retryable 只调 1 次");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R4 待补标记生效：下一轮把窗口左端拉回到失败那一刻，成功后清掉", () => {
  const dir = mkdtempSync(join(tmpdir(), "ww-collect-retry-"));
  try {
    writeConfig(dir, writeFakeLark(dir, 0, RETRYABLE_BODY));
    // 上一轮（10:29 起）失败留下的标记：本轮窗口本来从 10:29 起（NOW 固定），
    // 这里塞一个更早的时刻，等价于「失败持续了好几轮」。
    markPendingSince(dir, "2026-01-01T09:00:00.000Z");
    const cap = makeDeps(dir);
    strictEqual(main(["collect"], cap.deps), 0, "恢复后 collect 必须成功");
    const printed = JSON.parse(cap.out.join("\n")) as Record<string, unknown>;
    const window = printed["window"] as Record<string, unknown>;
    strictEqual(window["startIso"], "2026-01-01T09:00:00.000Z", "窗口左端必须拉回到待补时刻");
    strictEqual(readPendingSince(dir), undefined, "补上了就清标记，下一轮回到正常窗口");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R5 回补有上限：不会把窗口左端拉到 6 小时以前", () => {
  const end = "2026-01-01T12:00:00.000Z";
  const start = "2026-01-01T10:29:00.000Z";
  strictEqual(applyBackfill(start, undefined, end), start, "没有待补标记就原样返回");
  strictEqual(applyBackfill(start, "2026-01-01T11:00:00.000Z", end), start, "待补时刻晚于左端就无需放宽");
  strictEqual(applyBackfill(start, "2026-01-01T09:00:00.000Z", end), "2026-01-01T09:00:00.000Z", "正常回补");
  const capped = applyBackfill(start, "2025-12-31T00:00:00.000Z", end);
  strictEqual(capped, new Date(Date.parse(end) - MAX_BACKFILL_HOURS * 3600000).toISOString(), "超出上限就夹在 6 小时前");
});

test("R6 待补标记只往更早推：连续失败不许被后来的失败时刻盖掉；clear 可清", () => {
  const dir = mkdtempSync(join(tmpdir(), "ww-collect-retry-"));
  try {
    markPendingSince(dir, "2026-01-01T09:00:00.000Z");
    markPendingSince(dir, "2026-01-01T11:00:00.000Z");
    strictEqual(readPendingSince(dir), "2026-01-01T09:00:00.000Z", "保留更早的那一刻");
    markPendingSince(dir, "2026-01-01T08:00:00.000Z");
    strictEqual(readPendingSince(dir), "2026-01-01T08:00:00.000Z", "更早的可以覆盖");
    markPendingSince(dir, "不是时间");
    strictEqual(readPendingSince(dir), "2026-01-01T08:00:00.000Z", "坏时刻直接忽略");
    clearPendingSince(dir);
    strictEqual(readPendingSince(dir), undefined, "clear 之后读不到");
    clearPendingSince(dir);
    strictEqual(readPendingSince(dir), undefined, "重复 clear 不炸");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R7 isRetryableLarkFailure 只认硬信号（retryable:true 或我们自己的 timeout）", () => {
  strictEqual(isRetryableLarkFailure({ ok: true, stdout: "{}" }), false, "成功永远不重试");
  strictEqual(isRetryableLarkFailure({ ok: false, stdout: "", error: RETRYABLE_BODY }), true, "retryable:true 要重试");
  strictEqual(isRetryableLarkFailure({ ok: false, stdout: "", error: FATAL_BODY }), false, "非 retryable 不重试");
  strictEqual(isRetryableLarkFailure({ ok: false, stdout: "", error: "timeout(60000ms): ETIMEDOUT" }), true, "超时要重试");
  strictEqual(isRetryableLarkFailure({ ok: false, stdout: "", error: "stdout-too-large(67108864B): ENOBUFS" }), false, "缓冲溢出不靠重试解决");
});

test("R8 runLarkWithRetry 的 attempts 计数：首次成功就是 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "ww-collect-retry-"));
  try {
    const fake = writeFakeLark(dir, 0, RETRYABLE_BODY);
    const ctx = { bin: fake, home: dir, workdir: dir };
    const slept: number[] = [];
    const result = runLarkWithRetry(ctx, ["im", "+chat-list", "--json"], {
      attempts: 3,
      baseDelayMs: 100,
      sleep: (ms: number) => {
        slept.push(ms);
      },
    });
    strictEqual(result.ok, true, "首次成功");
    strictEqual(result.attempts, 1, "attempts=1");
    strictEqual(slept.length, 0, "一次都没睡");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R9 runLarkWithRetry 指数退避：1 次失败后等 base，2 次失败后等 2×base", () => {
  const dir = mkdtempSync(join(tmpdir(), "ww-collect-retry-"));
  try {
    const fake = writeFakeLark(dir, 2, RETRYABLE_BODY);
    const ctx = { bin: fake, home: dir, workdir: dir };
    const slept: number[] = [];
    const result = runLarkWithRetry(ctx, ["im", "+chat-list", "--json"], {
      attempts: 3,
      baseDelayMs: 100,
      sleep: (ms: number) => {
        slept.push(ms);
      },
    });
    strictEqual(result.ok, true, "第 3 次成功");
    strictEqual(result.attempts, 3, "总共 3 次");
    strictEqual(slept.length, 2, "两次重试各睡一次");
    strictEqual(slept[0], 100, "第一次退避 = base");
    strictEqual(slept[1], 200, "第二次退避 = 2×base");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
