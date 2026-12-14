// runs.jsonl 运行台账的验收套件：只钉四条硬要求——追加成行、坏行不炸、目录自建、limit 取尾。
// 夹具一律现造在 mkdtempSync 出来的随机目录里，跑完即删；不碰仓库里任何真实 dataDir。
import { deepStrictEqual, strictEqual } from "node:assert";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendRun, readRuns } from "../src/log.ts";
import type { RunLogEntry } from "../src/log.ts";

// 造一条记录：ts 由调用方给定，断言的是顺序而不是墙上时钟。
function mkEntry(ts: string, event: string, wishId: string | null): RunLogEntry {
  return { ts: ts, event: event, wishId: wishId };
}

// 随机临时目录当作调用方眼里的 dataDir。
function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "ww-runs-log-"));
}

test("(a) 连追两条：文件恰好 2 行，每行都能 JSON.parse", () => {
  const dir = makeTmpDir();
  try {
    appendRun(dir, mkEntry("2026-01-01T00:00:00.000Z", "tick.start", null));
    appendRun(dir, mkEntry("2026-01-01T00:00:01.000Z", "decide", "w-1"));
    const text = readFileSync(join(dir, "runs.jsonl"), "utf8");
    strictEqual(text.endsWith("\n"), true, "每次追加都必须以换行收尾");
    // 文件以换行结尾，按 "\n" 切会多出一个空串，先滤掉再数行。
    const lines = text.split("\n").filter((line) => line !== "");
    strictEqual(lines.length, 2, "两条记录就该是两行：不合并成一行，也不多出空行");
    for (const line of lines) {
      // 任意一行不可解析都会在这里抛出去，测试直接红。
      const parsed: unknown = JSON.parse(line);
      strictEqual(typeof parsed, "object", "每行都必须是独立可解析的 JSON 对象");
    }
    deepStrictEqual(readRuns(dir), [
      { ts: "2026-01-01T00:00:00.000Z", event: "tick.start", wishId: null },
      { ts: "2026-01-01T00:00:01.000Z", event: "decide", wishId: "w-1" },
    ], "读回的两条要与写进去的逐字段相同，且旧的在前");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(b1) 中间夹一行坏 JSON：readRuns 不抛异常且跳过它", () => {
  const dir = makeTmpDir();
  try {
    appendRun(dir, mkEntry("2026-01-01T00:00:00.000Z", "tick.start", null));
    // 直接往文件里插一行坏 JSON，模拟「上一轮崩在这里」的现场。
    appendFileSync(join(dir, "runs.jsonl"), "{ 这不是 JSON ]\n", "utf8");
    appendRun(dir, mkEntry("2026-01-01T00:00:02.000Z", "push.ok", "w-2"));
    const entries = readRuns(dir);
    strictEqual(entries.length, 2, "中间那条坏行必须被跳过，前后两条都要在");
    deepStrictEqual(entries.map((one) => one.ts), [
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:02.000Z",
    ], "坏行只丢它自己，不牵连前后两行");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(b2) 末尾半行（写到一半被杀）：readRuns 不抛异常，只丢这半行", () => {
  const dir = makeTmpDir();
  try {
    appendRun(dir, mkEntry("2026-01-01T00:00:00.000Z", "tick.start", null));
    // 手工造出「第 N 行写到一半被 kill」的现场：没有收尾换行，JSON 也不完整。
    appendFileSync(join(dir, "runs.jsonl"), '{"ts":"2026-01-01T00:00:09.000Z","event":"push', "utf8");
    strictEqual(readFileSync(join(dir, "runs.jsonl"), "utf8").endsWith("\n"), false, "前提：这个现场确实收在半行上");
    const entries = readRuns(dir);
    strictEqual(entries.length, 1, "半行只丢它自己");
    deepStrictEqual(entries, [
      { ts: "2026-01-01T00:00:00.000Z", event: "tick.start", wishId: null },
    ], "半行之前那条完整记录必须原样读回");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(b3) JSON 能解析但不是记录：一并当坏行跳过", () => {
  const dir = makeTmpDir();
  try {
    appendRun(dir, mkEntry("2026-01-01T00:00:00.000Z", "tick.start", null));
    // 合法 JSON、但不是一条台账记录（对象形状不对 / 根本不是对象）。
    appendFileSync(join(dir, "runs.jsonl"), '{"hello":"world"}\n42\n', "utf8");
    appendRun(dir, mkEntry("2026-01-01T00:00:03.000Z", "push.fail", "w-3"));
    deepStrictEqual(readRuns(dir).map((one) => one.event), ["tick.start", "push.fail"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(c) dataDir 不存在：appendRun 自己把目录建出来", () => {
  const root = makeTmpDir();
  try {
    const dataDir = join(root, "nested", "data");
    strictEqual(existsSync(dataDir), false, "前提：这个目录一开始确实不存在");
    strictEqual(existsSync(join(root, "never-used")), false, "前提：另一个目录也不存在");
    // 没跑过任何一轮 tick 的目录读回空数组，而不是抛 ENOENT。
    deepStrictEqual(readRuns(join(root, "never-used")), []);
    appendRun(dataDir, mkEntry("2026-01-01T00:00:00.000Z", "push.ok", "w-9"));
    strictEqual(existsSync(dataDir), true, "appendRun 必须自己建出目录");
    strictEqual(existsSync(join(dataDir, "runs.jsonl")), true, "文件必须落在 <dataDir>/runs.jsonl");
    deepStrictEqual(readRuns(dataDir).map((one) => one.wishId), ["w-9"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("(d) 写够 5 条后 readRuns(dir, 2) 恰好是最后 2 条，旧的在前", () => {
  const dir = makeTmpDir();
  try {
    for (let i = 0; i < 5; i += 1) {
      appendRun(dir, mkEntry("2026-01-01T00:00:0" + String(i) + ".000Z", "tick." + String(i), i === 2 ? null : "w-" + String(i)));
    }
    const tail = readRuns(dir, 2);
    strictEqual(tail.length, 2, "limit=2 就只返回 2 条");
    deepStrictEqual(tail.map((one) => one.ts), [
      "2026-01-01T00:00:03.000Z",
      "2026-01-01T00:00:04.000Z",
    ], "取的是最后两条，且旧在前——不是反过来，也不是前两条");
    strictEqual(readRuns(dir, 99).length, 5, "limit 比总数大时返回全部，不越界");
    deepStrictEqual(readRuns(dir, 0), [], "limit=0 是「一条都不要」，不是「不限量」");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(e1) 半行后面还有下一条：坏行丢掉，好记录必须留下", () => {
  const dir = makeTmpDir();
  try {
    // 崩溃现场：写到一半被 kill，这一行既不是完整 JSON，也没有收尾换行。
    const torn = '{"ts":"2026-01-01T00:00:00.000Z","event":"a","wishId":null';
    appendFileSync(join(dir, "runs.jsonl"), torn, "utf8");
    appendRun(dir, mkEntry("2026-01-01T00:00:01.000Z", "b", null));
    const entries = readRuns(dir);
    deepStrictEqual(entries, [
      { ts: "2026-01-01T00:00:01.000Z", event: "b", wishId: null },
    ], "残行丢掉是对的，但紧随其后的那条好记录绝不能跟着丢");
    // 坏行与新行各占一行：追加前补的那个换行把残行封住了。
    const lines = readFileSync(join(dir, "runs.jsonl"), "utf8").split("\n").filter((line) => line !== "");
    strictEqual(lines.length, 2, "坏行与新行各占一行，没有粘成一条");
    strictEqual(lines[0], torn, "残行必须一个字节都没被改过（只追加，不回写）");
    strictEqual(lines[1], JSON.stringify(mkEntry("2026-01-01T00:00:01.000Z", "b", null)), "第二行是好记录的原文");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(e2) 连续三次崩溃后照常工作：好记录一条不少", () => {
  const dir = makeTmpDir();
  try {
    for (let i = 0; i < 3; i += 1) {
      // 每次追加之前都先留下一条「上一轮崩在半路」的残行。
      appendFileSync(join(dir, "runs.jsonl"), '{"ts":"2026-01-01T00:0' + String(i) + ':00.000Z","event":"torn', "utf8");
      appendRun(dir, mkEntry("2026-01-01T00:10:0" + String(i) + ".000Z", "good." + String(i), "w-" + String(i)));
    }
    const entries = readRuns(dir);
    deepStrictEqual(entries.map((one) => one.event), ["good.0", "good.1", "good.2"], "三次崩溃留下的残行各丢各的，三条好记录一条不少");
    strictEqual(readFileSync(join(dir, "runs.jsonl"), "utf8").split("\n").filter((line) => line !== "").length, 6, "每个残行与每条好记录各占一行");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("(e3) 正常路径：末尾本来就有换行时，不许被多塞出空行", () => {
  const dir = makeTmpDir();
  try {
    const first = mkEntry("2026-01-01T00:00:00.000Z", "tick.start", null);
    appendRun(dir, first);
    strictEqual(readFileSync(join(dir, "runs.jsonl"), "utf8"), JSON.stringify(first) + "\n", "第一条后面不该凭空多一个换行");
    appendRun(dir, mkEntry("2026-01-01T00:00:01.000Z", "decide", "w-1"));
    const text = readFileSync(join(dir, "runs.jsonl"), "utf8");
    strictEqual(text.split("\n").filter((line) => line !== "").length, 2, "写两条就是两行");
    strictEqual(text.includes("\n\n"), false, "正常路径不许补出空行");
    strictEqual(readRuns(dir).length, 2, "两条都要能读回来");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

