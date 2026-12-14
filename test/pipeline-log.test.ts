// runPipeline 留痕的验收套件：三个分支里谁写、谁不写、写成哪个事件名，全部在假 lark-cli 上跑。
// 绝不碰真飞书：cliBin 一律指向 mkdtempSync 里现造的假二进制，夹具跑完即删；假二进制同时写 marker 自证被调用过。
import { deepStrictEqual, strictEqual } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultConfig } from "../src/config.ts";
import type { WellConfig } from "../src/config.ts";
import { readRuns } from "../src/log.ts";
import type { RunLogEntry } from "../src/log.ts";
import { runPipeline } from "../src/pipeline.ts";

// 固定时刻：台账的 ts 必须是调用方传进来的这一串，不许另取墙上时钟。
const NOW = "2026-01-01T00:00:00.000Z";

// 假 lark-cli 的应答：形状照 pull.ts 的 record-list 解析约定——data.fields 是裸字符串数组（列名即列序）、
// data.data 是二维字符串行（值不带字段名）、data.record_id_list 按下标对齐、has_more 不为 true 才不翻页。
const RECORD_LIST_JSON = JSON.stringify({
  data: {
    fields: ["需求标题", "状态", "最近回复时间"],
    data: [["假需求", "待判断", NOW]],
    record_id_list: ["rec-fake-1"],
    has_more: false,
  },
});

// 写回那一轮用的应答：状态「待验收」+ 验收通知时间早于 NOW 十二天（远超 72 小时超时线），
// tick 于是产出「超期关闭」这个机械动作，引擎必然调一次 +record-batch-update；
// 「需求方open_id」列刻意留空：写回失败后引擎直接 continue，通知那一步根本不会走到。
const WRITE_BACK_JSON = JSON.stringify({
  data: {
    fields: ["需求标题", "状态", "验收通知时间", "最近回复时间"],
    data: [["假需求-待验收", "待验收", "2025-12-20T00:00:00.000Z", "2025-12-20T00:00:00.000Z"]],
    record_id_list: ["rec-fake-2"],
    has_more: false,
  },
});

interface FakeLark {
  dir: string;
  fakePath: string;
  markerPath: string;
}

// 把一段 shell 正文落成随机目录里的可执行假二进制：正文之前先固定加一行，把自己的 argv 追加进 marker。
function writeFakeLark(body: string[]): FakeLark {
  const dir = mkdtempSync(join(tmpdir(), "ww-pipeline-log-"));
  const fakePath = join(dir, "fake-lark-cli");
  const markerPath = join(dir, "fake-marker.txt");
  const script = [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> '" + markerPath + "'",
    ...body,
    "",
  ].join("\n");
  writeFileSync(fakePath, script);
  chmodSync(fakePath, 0o755);
  return { dir: dir, fakePath: fakePath, markerPath: markerPath };
}

// 全成功 / 全失败的假 lark-cli：按 ok 决定打出合法应答还是非 0 退出。
function makeFakeLark(ok: boolean): FakeLark {
  const body = ok
    ? ["printf '%s\\n' '" + RECORD_LIST_JSON + "'", "exit 0"]
    : ["printf '%s\\n' 'lark-cli: 飞书接口 500' 1>&2", "exit 3"];
  return writeFakeLark(body);
}

// 写回专用的假 lark-cli：+record-list 照常成功，+record-batch-update 一律非 0 退出——模拟「拉得到，写不回」。
function makeFakeLarkWriteFails(): FakeLark {
  const body = [
    "case \"$*\" in",
    "  *+record-batch-update*) printf '%s\\n' 'lark-cli: 写回失败 500' 1>&2; exit 4 ;;",
    "esac",
    "printf '%s\\n' '" + WRITE_BACK_JSON + "'",
    "exit 0",
  ];
  return writeFakeLark(body);
}

// 历史教训：`test -x` 对目录也为真，所以先排除目录，再确认执行位。
function assertFakeIsUsable(fakePath: string): void {
  const stat = statSync(fakePath);
  strictEqual(stat.isFile(), true, "假可执行文件必须是普通文件（目录 test -x 也为真）：" + fakePath);
  strictEqual((stat.mode & 0o111) !== 0, true, "假可执行文件必须有执行位：mode=" + stat.mode.toString(8));
}

// marker 的行数即「真被调了几次」：用来证明这一轮除拉取之外没有别的 CLI 调用。
function markerLines(markerPath: string): string[] {
  if (!existsSync(markerPath)) {
    return [];
  }
  return readFileSync(markerPath, "utf8").split("\n").filter((line) => line !== "");
}

// 底座用 defaultConfig，只把飞书那一段换成指向假二进制的；真实 baseToken / tableId / 真 CLI 一律不进这个文件。
function makeCfg(dataDir: string, fx: FakeLark): WellConfig {
  const cfg = defaultConfig(dataDir);
  cfg.feishu = {
    baseToken: "fake-base-token",
    tableId: "fake-table-id",
    cliBin: fx.fakePath,
    cliHome: fx.dir,
    cliWorkdir: fx.dir,
  };
  return cfg;
}

// 取第一条：noUncheckedIndexedAccess 下下标访问可能是 undefined，测试里直接抛出，别让它混进断言。
function first(entries: RunLogEntry[]): RunLogEntry {
  const one = entries[0];
  if (one === undefined) {
    throw new Error("期望至少有一条台账记录，实际一条都没有");
  }
  return one;
}

test("P1 未配置飞书渠道：只返回错误，一条台账都不写", () => {
  const fx = makeFakeLark(true);
  try {
    const dataDir = join(fx.dir, "data");
    const cfg = defaultConfig(dataDir);
    strictEqual(cfg.feishu === undefined, true, "前提：defaultConfig 本来就不带飞书配置");
    const result = runPipeline(cfg, NOW, true);
    strictEqual(result.ok, false, "没有渠道这一轮必须失败");
    strictEqual(result.error, "未配置飞书渠道", "错误原文要逐字是「未配置飞书渠道」");
    strictEqual(existsSync(join(dataDir, "runs.jsonl")), false, "没渠道就没什么可记：台账文件根本不该被建出来");
    deepStrictEqual(readRuns(dataDir), [], "读回也必须是空的");
    deepStrictEqual(markerLines(fx.markerPath), [], "连渠道都没有，假 lark-cli 不该被调用");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("P2 拉取失败：台账里有且只有一条 tick.error，detail 就是那句错误原文", () => {
  const fx = makeFakeLark(false);
  try {
    assertFakeIsUsable(fx.fakePath);
    const dataDir = join(fx.dir, "data");
    const result = runPipeline(makeCfg(dataDir, fx), NOW, true);
    strictEqual(result.ok, false, "假二进制非 0 退出，拉取必须失败");
    const entries = readRuns(dataDir);
    strictEqual(entries.length, 1, "失败一轮只留一条，且恰好一条：实际 " + JSON.stringify(entries));
    const entry = first(entries);
    strictEqual(entry.event, "tick.error", "拉取失败的事件名");
    strictEqual(entry.wishId, null, "整轮失败不指向任何一条需求");
    strictEqual(entry.ts, NOW, "ts 用调用方传进来的时刻，不另取墙上时钟");
    strictEqual(entry.detail, result.error, "detail 必须是那句错误原文，与返回的 error 逐字一致");
    strictEqual(entry.detail === "", false, "错误原文不能是空串，空串等于没留痕");
    strictEqual(markerLines(fx.markerPath).length, 1, "失败这一轮只该调一次假 lark-cli：不重试，也不写回");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("P3 dryRun 跑通：留下的是 tick.dryrun，readRuns 能读回且 detail 里带拉取条数", () => {
  const fx = makeFakeLark(true);
  try {
    assertFakeIsUsable(fx.fakePath);
    const dataDir = join(fx.dir, "data");
    const result = runPipeline(makeCfg(dataDir, fx), NOW, true);
    strictEqual(result.ok, true, "假应答是合法 record-list，这一轮该跑通");
    const report = result.report;
    if (report === undefined) {
      throw new Error("跑通的一轮必须带回 report");
    }
    strictEqual(report.pulled, 1, "假 JSON 里就一行，拉取条数必须是 1");
    strictEqual(report.closed.length, 0, "「待判断」不触发任何机械动作");
    strictEqual(report.judgment.length, 1, "「待判断」恰好换来一条判断动作");

    const entries = readRuns(dataDir);
    strictEqual(entries.length, 1, "跑完一轮只追加一条：实际 " + JSON.stringify(entries));
    const entry = first(entries);
    strictEqual(entry.event, "tick.dryrun", "dryRun 必须自成一个事件名，不能混进 tick.done");
    strictEqual(entry.wishId, null, "一整轮的台账不指向任何一条需求");
    strictEqual(entry.ts, NOW, "ts 用调用方传进来的时刻");
    strictEqual(entry.detail, "拉取 1 条；收口 无；待判断 1", "detail 逐字：分号隔开三段，一条都没关时写「无」");
    deepStrictEqual(readRuns(dataDir, 1).map((one) => one.event), ["tick.dryrun"], "readRuns(dir, 1) 取回的就是这一条");
    strictEqual(markerLines(fx.markerPath).length, 1, "dryRun 全程只读：只该有一次 +record-list 调用");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("P4 非 dryRun 跑通：同一份假数据写出的却是 tick.done", () => {
  const fx = makeFakeLark(true);
  try {
    const dataDir = join(fx.dir, "data");
    const result = runPipeline(makeCfg(dataDir, fx), NOW, false);
    strictEqual(result.ok, true, "非 dryRun 下这份假应答同样该跑通");
    const entry = first(readRuns(dataDir));
    strictEqual(entry.event, "tick.done", "真跑成功是 tick.done，与 tick.dryrun 分得开");
    strictEqual(entry.detail, "拉取 1 条；收口 无；待判断 1", "同一个夹具下 detail 与 dryRun 那条逐字相同：差别只在事件名");
    strictEqual(markerLines(fx.markerPath).length, 1, "这行是「待判断」，没有机械动作，就没有第二次 CLI 调用");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("P5 写回失败的一轮：report.ok 仍是 true，但台账必须记成 tick.failed", () => {
  const fx = makeFakeLarkWriteFails();
  try {
    assertFakeIsUsable(fx.fakePath);
    const dataDir = join(fx.dir, "data");
    const result = runPipeline(makeCfg(dataDir, fx), NOW, false);
    strictEqual(result.ok, true, "前提：engine 把 ok 写死成 true，写回失败也翻不动它");
    const report = result.report;
    if (report === undefined) {
      throw new Error("跑通的一轮必须带回 report");
    }
    strictEqual(report.ok, true, "前提：这一轮的 report.ok 确实是 true——失败信号不在 ok 里");
    strictEqual(report.errors.length, 1, "唯一的错误就是那次写回失败：实际 " + JSON.stringify(report.errors));
    const firstError = report.errors[0];
    if (firstError === undefined) {
      throw new Error("写回失败必须留下一条 error");
    }
    strictEqual(firstError.startsWith("写回失败："), true, "错误原文要以「写回失败：」开头，实际 " + firstError);
    strictEqual(report.closed.length, 0, "写回没落地就不能记成已关闭");

    const entry = first(readRuns(dataDir));
    strictEqual(entry.event === "tick.done", false, "绝不能记成「真动过手且成功」");
    strictEqual(entry.event, "tick.failed", "写回失败的一轮必须记 tick.failed");
    strictEqual(entry.detail, "拉取 1 条；收口 无；待判断 0", "detail 那句没跟着改，仍按 拉取/收口/待判断 拼");
    const calls = markerLines(fx.markerPath);
    strictEqual(calls.length, 2, "先 +record-list，再 +record-batch-update：实际 " + JSON.stringify(calls));
    strictEqual(calls.slice(1).join("|").includes("+record-batch-update"), true, "第二次调用就是写回；失败后既不重试也不发通知");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
