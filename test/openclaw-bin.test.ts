// OpenClaw 的 bin 验收套件：证明 bin 真的被用在 execFileSync 上，而不是「代码里写了 bin 这个词」。
// 夹具一律现造在 mkdtempSync 出来的随机目录里：不碰 /tmp 下的可预测名字，也绝不放 PATH 上的任何目录。
// 本项目历史上正是「假 openclaw 没拦住 → 真二进制被执行」，误建过一个生产 cron 任务。
// 本套件只调只读动词（cron list / workboard list），就算穿透断了，也不会在真宿主上留下任何东西。
import { deepStrictEqual, strictEqual } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeOpenClawAdapters, runOpenClaw } from "../src/hosts/openclaw.ts";

// 一份夹具：随机目录 + 假可执行文件（绝对路径）+ 它写 argv 的 marker 文件。
interface BinFixture {
  dir: string;
  fakePath: string;
  markerPath: string;
}

// 假 openclaw 只做两件事：把自己的 argv 追加写进 marker，然后打印一段合法 JSON 并退出 0。
// JSON 形状按 parseCronList 的输入约定给（{"jobs":[]}），与只读动词 cron list 对得上。
function makeFixture(): BinFixture {
  const dir = mkdtempSync(join(tmpdir(), "ww-openclaw-bin-"));
  const fakePath = join(dir, "fake-openclaw");
  const markerPath = join(dir, "fake-marker.txt");
  const script = [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> '" + markerPath + "'",
    "printf '%s\\n' '{\"jobs\":[]}'",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(fakePath, script);
  chmodSync(fakePath, 0o755);
  return { dir: dir, fakePath: fakePath, markerPath: markerPath };
}

// 历史教训：`test -x` 对目录也返回真，于是「假文件没造出来」被读成「拦住了」。
// 所以这里自证三件事：是普通文件、带执行位、且不在 PATH 的任何一层里。
function assertFakeIsUsable(fx: BinFixture): void {
  const stat = statSync(fx.fakePath);
  strictEqual(stat.isFile(), true, "假可执行文件必须是普通文件（目录 test -x 也为真，必须显式排除）：" + fx.fakePath);
  strictEqual((stat.mode & 0o111) !== 0, true, "假可执行文件必须有执行位：mode=" + stat.mode.toString(8));
  const pathValue = process.env["PATH"] === undefined ? "" : process.env["PATH"];
  let onPath = false;
  for (const one of pathValue.split(":")) {
    if (one !== "" && join(one, "fake-openclaw") === fx.fakePath) {
      onPath = true;
    }
  }
  strictEqual(onPath, false, "假可执行文件必须不在 PATH 上的任何目录里：" + fx.fakePath);
}

// marker 按行读：返回第一行；文件不存在返回 undefined，由调用方在断言里说清楚。
function firstMarkerLine(markerPath: string): string | undefined {
  if (!existsSync(markerPath)) {
    return undefined;
  }
  return readFileSync(markerPath, "utf8").split("\n")[0];
}

test("T1 runOpenClaw 执行的是传进来的 bin", () => {
  const fx = makeFixture();
  try {
    assertFakeIsUsable(fx);
    rmSync(fx.markerPath, { force: true });
    strictEqual(existsSync(fx.markerPath), false, "前置：marker 必须先不存在：" + fx.markerPath);

    const result = runOpenClaw(["cron", "list", "--json"], fx.fakePath);

    strictEqual(result.ok, true, "runOpenClaw.ok 期望 true，实际 " + String(result.ok) + "（error=" + String(result.error) + "）");
    strictEqual(existsSync(fx.markerPath), true, "marker 期望被假 bin 写出，实际不存在：" + fx.markerPath);
    strictEqual(firstMarkerLine(fx.markerPath), "cron list --json", "marker 第一行期望 \"cron list --json\"，实际 " + JSON.stringify(firstMarkerLine(fx.markerPath)));
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("T2 反证：bin 指到不存在的路径时 marker 不出现", () => {
  const fx = makeFixture();
  try {
    const missingPath = join(fx.dir, "no-such-binary");
    strictEqual(existsSync(missingPath), false, "前置：这个路径本身必须不存在：" + missingPath);

    const result = runOpenClaw(["cron", "list", "--json"], missingPath);

    strictEqual(result.ok, false, "runOpenClaw.ok 期望 false（execFileSync 应抛错），实际 " + String(result.ok));
    strictEqual(existsSync(fx.markerPath), false, "marker 期望不存在（存在即说明 marker 另有来源），实际存在：" + fx.markerPath);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("T3 bin 从 makeOpenClawAdapters 入口一路穿透到 execFileSync", () => {
  const fx = makeFixture();
  try {
    assertFakeIsUsable(fx);
    rmSync(fx.markerPath, { force: true });

    const adapters = makeOpenClawAdapters("main", "isolated", "", "display", fx.fakePath);
    const specs = adapters.scheduler.list();

    deepStrictEqual(specs, [], "假 JSON {\"jobs\":[]} 期望被 parseCronList 解析成空列表，实际 " + JSON.stringify(specs));
    strictEqual(existsSync(fx.markerPath), true, "marker 期望被假 bin 写出，实际不存在：" + fx.markerPath);
    strictEqual(firstMarkerLine(fx.markerPath), "cron list --json", "marker 第一行期望 \"cron list --json\"，实际 " + JSON.stringify(firstMarkerLine(fx.markerPath)));
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
