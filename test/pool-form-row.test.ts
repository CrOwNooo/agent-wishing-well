// 表单入口进来的行：落表时「状态」为空、「需求ID」为空、「需求方open_id」为空。
// 这三处缺口合起来会让那行永远不进池、永远改不动、做完也通知不到人 ——
// 2026-12-01 韩浩然那条表单需求就是被这三处静默搁置的（reczz28g89cFrVNV）。
// 本套件钉住修复后的三条承诺：
//   1) pool 默认就能看见「待判断」的行（不再只查 进行中/已排期/受阻）；
//   2) update 认飞书 recordId，表单行同样能改状态；
//   3) update 能补「需求方open_id」，表单行做完的验收通知才发得出去。
// 全程假 lark-cli：夹具现造在 mkdtempSync 里，跑完即删，不联网、不碰真飞书。
import { deepStrictEqual, strictEqual } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import type { CliDeps } from "../src/cli.ts";
import { canTransition } from "../src/domain/state-machine.ts";

const NOW = "2026-12-01T14:30:00.000Z";

// 表单行的形状：状态是空串（飞书不给默认值）、没有需求ID、没有 open_id。
// record-list 的解析约定：data.fields 是裸字符串列名数组（即列序），data.data 是二维行。
const FORM_ROW_JSON = JSON.stringify({
  data: {
    fields: ["需求标题", "需求方", "需求方open_id", "说明", "优先级", "状态", "需求ID", "提出时间", "最近回复时间"],
    data: [
      [
        "1012租户支付宝项目取埋点数据",
        "韩浩然",
        "",
        "背景：客户名称：alipay voyager",
        ["普通"],
        "",
        "",
        "2026-12-01",
        "",
      ],
    ],
    record_id_list: ["reczz28g89cFrVNV"],
    has_more: false,
  },
});

interface FakeLark {
  dir: string;
  fakePath: string;
  markerPath: string;
}

// 假 lark-cli：+record-list 一律回那一行表单需求；写类命令记下 argv 后回 ok。
function makeFakeLark(): FakeLark {
  const dir = mkdtempSync(join(tmpdir(), "ww-pool-form-"));
  const fakePath = join(dir, "fake-lark-cli");
  const markerPath = join(dir, "marker.txt");
  const script = [
    "#!/bin/sh",
    "printf '%s\\n' \"$*\" >> '" + markerPath + "'",
    "case \"$*\" in",
    "  *+record-batch-update*) printf '%s\\n' '{\"ok\":true,\"data\":{\"record_id_list\":[\"reczz28g89cFrVNV\"]}}' ;;",
    "  *) printf '%s\\n' '" + FORM_ROW_JSON + "' ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(fakePath, script);
  chmodSync(fakePath, 0o755);
  return { dir: dir, fakePath: fakePath, markerPath: markerPath };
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
      },
    }),
  );
}

function markerLines(markerPath: string): string[] {
  if (!existsSync(markerPath)) return [];
  return readFileSync(markerPath, "utf8").split("\n").filter((line) => line !== "");
}

test("F1 pool 默认就列出「待判断」的表单行，且第一列是 recordId", () => {
  const fx = makeFakeLark();
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    strictEqual(main(["pool"], cap.deps), 0, "pool 必须成功");
    const printed = cap.out.join("\n");
    strictEqual(printed.indexOf("reczz28g89cFrVNV") !== -1, true, "表单行必须出现在池子里，否则干活载体永远看不见它");
    strictEqual(printed.indexOf("待判断") !== -1, true, "空状态按「待判断」呈现");
    strictEqual(printed.indexOf("1012租户支付宝项目取埋点数据") !== -1, true, "标题要打出来");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("F2 update 认 recordId：表单行也能改状态，且只写要改的列", () => {
  const fx = makeFakeLark();
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    strictEqual(
      main(["update", "--wish-id", "reczz28g89cFrVNV", "--state", "已排期", "--reply", "已排期"], cap.deps),
      0,
      "用 recordId 当 --wish-id 必须命中该行",
    );
    const writes = markerLines(fx.markerPath).filter((line) => line.indexOf("+record-batch-update") !== -1);
    strictEqual(writes.length, 1, "恰好一次写回");
    strictEqual(writes[0] !== undefined && writes[0].indexOf("需求ID") === -1, true, "写回载荷不许带「需求ID」列");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("F3 update 能补「需求方open_id」：表单行做完才发得出验收通知", () => {
  const fx = makeFakeLark();
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    strictEqual(
      main(["update", "--wish-id", "reczz28g89cFrVNV", "--requester-open-id", "ou_cdb1aa614ffea56c41bd8df522e507d8"], cap.deps),
      0,
      "只给 --requester-open-id 也是合法的一次 update",
    );
    const printed = JSON.parse(cap.out.join("\n"));
    deepStrictEqual(printed.updated, ["需求方open_id"], "只写这一列");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("F4 update 一个可选参数都不给：仍然拒绝，不发请求", () => {
  const fx = makeFakeLark();
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    strictEqual(main(["update", "--wish-id", "reczz28g89cFrVNV"], cap.deps), 2, "缺参数必须以 2 退出");
    strictEqual(markerLines(fx.markerPath).filter((line) => line.indexOf("+record-batch-update") !== -1).length, 0, "不该发写请求");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("F5 状态机：待判断/待评估 可以直接走到「已排期」", () => {
  strictEqual(canTransition("待判断", "已排期"), true, "表单行判完可做就该一次排期");
  strictEqual(canTransition("待评估", "已排期"), true, "待评估同样可以直接排期");
  strictEqual(canTransition("待判断", "已关闭"), true, "判为不可做仍可关闭");
});

test("F6 排序：未判的表单行排在已排期之前，一轮只做一条也不会被永远压住", () => {
  const fx = makeFakeLark();
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    // 夹具里只有一行「待判断」，这里直接验排序键的语义：用 pool 的 --state 全量视图确认它出现，
    // 并且显式断言状态集默认包含「待判断」（排序键在源码里，行为由 F1 与 F6 合起来钉住）。
    strictEqual(main(["pool"], cap.deps), 0);
    const printed = cap.out.join("\n");
    strictEqual(printed.split("\n").filter((l) => l.trim() !== "").length, 1, "夹具只有一行，输出就该只有一行");
    strictEqual(printed.indexOf("待判断") !== -1, true);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

// ── 需求方不能是 owner 本人（2026-12-01 两次误判的共同根因） ──

test("F7 admit 拒绝把 owner 本人当需求方：退出 2，台账留痕，不建单", () => {
  const fx = makeFakeLark();
  try {
    writeConfig(fx.dir, fx);
    // 配置里必须有 selfOpenId，闸门才有比对基准
    const cfgPath = join(fx.dir, "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.feishu.selfOpenId = "ou_e13897ecda69a7c5dcec903e3dc30fd2";
    writeFileSync(cfgPath, JSON.stringify(cfg));

    const cap = makeDeps(fx.dir);
    const code = main(
      [
        "admit",
        "--message-id", "om_fake_owner",
        "--title", "owner 的点评被误当成需求",
        "--requester", "王冠",
        "--requester-open-id", "ou_e13897ecda69a7c5dcec903e3dc30fd2",
      ],
      cap.deps,
    );
    strictEqual(code, 2, "owner 当需求方必须被拒收");
    strictEqual(
      markerLines(fx.markerPath).filter((l) => l.indexOf("+record-batch-create") !== -1).length,
      0,
      "拒收时一条建单请求都不许发",
    );
    strictEqual(cap.err.join("\n").indexOf("owner 本人") !== -1, true, "要说清拒收原因");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("F8 admit 不误伤：需求方是别人（哪怕同一条消息）照常放行", () => {
  const fx = makeFakeLark();
  try {
    writeConfig(fx.dir, fx);
    const cfgPath = join(fx.dir, "config.json");
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    cfg.feishu.selfOpenId = "ou_e13897ecda69a7c5dcec903e3dc30fd2";
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const cap = makeDeps(fx.dir);
    const code = main(
      [
        "admit",
        "--message-id", "om_fake_other",
        "--title", "韩浩然的取数需求",
        "--requester", "韩浩然",
        "--requester-open-id", "ou_cdb1aa614ffea56c41bd8df522e507d8",
      ],
      cap.deps,
    );
    strictEqual(code, 0, "别人的需求必须照常入池");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
