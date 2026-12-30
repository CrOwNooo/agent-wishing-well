// 「验收通知时间」列的写入方（2026-12-24 RSI t3 提案 WW-DCE44FBC）。
//
// 背景：这一列有 schema、有读写映射、有超时回落逻辑，却没有任何赋值点 ——
// 3 条待验收行（WW-E27210F6 / WW-19270F76 / WW-0E99569D）通知确实发出，列却是空的。
// 本套件钉住：
//   1) 验收通知发送成功 → 回写该行「验收通知时间」= 调用方传入的时刻（ISO）；
//   2) 只有「待验收」行、或正文本身是验收通知（含「请验收」）才写；回执/受阻通知不写；
//   3) 写表失败不推翻已经发出的消息（只记账 + 警告）。
// 全程假 lark-cli：夹具现造在 mkdtempSync 里，跑完即删，不联网、不碰真飞书。
import { deepStrictEqual, strictEqual } from "node:assert";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../src/cli.ts";
import type { CliDeps } from "../src/cli.ts";
import { extractWishId } from "../src/channels/feishu/acceptance-notified.ts";

const NOW = "2026-12-24T01:23:45.000Z";

function poolJson(state: string, notified: string = ""): string {
  return JSON.stringify({
    data: {
      fields: ["需求标题", "状态", "需求ID", "最近回复时间", "验收通知时间"],
      data: [["测试需求", state, "WW-ABCD0001", "2026-12-24T00:00:00.000Z", notified]],
      record_id_list: ["rec_test_1"],
      has_more: false,
    },
  });
}

interface FakeLark {
  dir: string;
  fakePath: string;
  markerPath: string;
  payloadPath: string;
}

function makeFakeLark(state: string, writeFails: boolean = false, notified: string = ""): FakeLark {
  const dir = mkdtempSync(join(tmpdir(), "ww-notifiedat-"));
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
    "  *+record-list*) printf '%s\\n' '" + poolJson(state, notified) + "' ;;",
    "  *+record-batch-update*)",
    writeFails
      ? "    printf '%s\\n' 'write failed 500' 1>&2; exit 4 ;;"
      : "    printf '%s\\n' '{\"ok\":true}' ;;",
    "  *+messages-send*) printf '%s\\n' '{\"message_id\":\"om_sent_1\",\"chat_id\":\"ou_x\"}' ;;",
    "  *) printf '%s\\n' '{\"ok\":true}' ;;",
    "esac",
    "exit 0",
    "",
  ].join("\n");
  writeFileSync(fakePath, script);
  chmodSync(fakePath, 0o755);
  return { dir: dir, fakePath: fakePath, markerPath: markerPath, payloadPath: payloadPath };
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

test("N1 extractWishId：恰好一个 WW-… 才算数，多个就不猜", () => {
  strictEqual(extractWishId("您提的『X』已经做完（WW-ABCD0001），请验收"), "WW-ABCD0001");
  strictEqual(extractWishId("WW-ABCD0001 与 WW-ABCD0002 都提一下"), undefined, "多个 id 不知道该写哪一行");
  strictEqual(extractWishId("没有 id 的通知"), undefined);
});

test("N2 验收通知带 --wish-id 且该行是待验收：回写「验收通知时间」= 发送时刻", () => {
  const fx = makeFakeLark("待验收");
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      ["send", "--user-id", "ou_x", "--markdown", "您提的『测试需求』已经做完，请验收：OK", "--wish-id", "WW-ABCD0001"],
      cap.deps,
    );
    strictEqual(code, 0);
    const printed = JSON.parse(cap.out.join("\n")) as { ok: boolean; acceptanceNotified: { written: boolean } };
    strictEqual(printed.ok, true);
    strictEqual(printed.acceptanceNotified.written, true, "验收通知发出后必须回写这一列");
    const payload = existsSync(fx.payloadPath) ? readFileSync(fx.payloadPath, "utf8") : "";
    strictEqual(payload.indexOf("验收通知时间") !== -1, true, "写回载荷必须带「验收通知时间」列");
    strictEqual(payload.indexOf(NOW) !== -1, true, "写进去的是发送时刻（调用方时钟），不是墙上时钟");
    const runs = readFileSync(join(fx.dir, "runs.jsonl"), "utf8");
    strictEqual(runs.indexOf("notifiedat.done") !== -1, true, "台账要留痕");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("N3 正文里恰好一个 WW-… 也能触发（漏传 --wish-id 的兜底）", () => {
  const fx = makeFakeLark("待验收");
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    strictEqual(main(["send", "--user-id", "ou_x", "--markdown", "您提的『测试需求』已经做完，请验收（WW-ABCD0001）"], cap.deps), 0);
    const printed = JSON.parse(cap.out.join("\n")) as { acceptanceNotified: { written: boolean; wishId: string } };
    strictEqual(printed.acceptanceNotified.written, true);
    strictEqual(printed.acceptanceNotified.wishId, "WW-ABCD0001");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("N4 回执（行还是已排期、正文不是验收通知）：绝不写这一列", () => {
  const fx = makeFakeLark("已排期");
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    strictEqual(main(["send", "--user-id", "ou_x", "--markdown", "已收到，已排期：测试需求（WW-ABCD0001）", "--wish-id", "WW-ABCD0001"], cap.deps), 0);
    const printed = JSON.parse(cap.out.join("\n")) as { acceptanceNotified: { written: boolean; reason?: string } };
    strictEqual(printed.acceptanceNotified.written, false, "回执不是验收通知，不许写「验收通知时间」");
    const payload = existsSync(fx.payloadPath) ? readFileSync(fx.payloadPath, "utf8") : "";
    strictEqual(payload.indexOf("验收通知时间") === -1, true, "载荷里不许出现该列");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("N5 写表失败：消息算发出去了（返回 0），但要明说这一列没写上", () => {
  const fx = makeFakeLark("待验收", true);
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(["send", "--user-id", "ou_x", "--markdown", "请验收（WW-ABCD0001）", "--wish-id", "WW-ABCD0001"], cap.deps);
    strictEqual(code, 0, "消息已经发出去了，不该因为写表失败报失败");
    const printed = JSON.parse(cap.out.join("\n")) as { acceptanceNotified: { written: boolean; error?: string } };
    strictEqual(printed.acceptanceNotified.written, false);
    strictEqual(printed.acceptanceNotified.error !== undefined, true);
    strictEqual(cap.err.join("\n").indexOf("验收通知时间") !== -1, true, "必须把这件事说出来，不许静默");
    const runs = readFileSync(join(fx.dir, "runs.jsonl"), "utf8");
    strictEqual(runs.indexOf("notifiedat.error") !== -1, true);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("N6 交互路径 update --state 待验收（列还空着）：补回写「验收通知时间」= 调用方时刻（WW-AE839759）", () => {
  const fx = makeFakeLark("进行中");
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      ["update", "--wish-id", "WW-ABCD0001", "--state", "待验收", "--reply", "已完成：交付物已发群里"],
      cap.deps,
    );
    strictEqual(code, 0);
    const printed = JSON.parse(cap.out.join("\n")) as { updated: string[] };
    strictEqual(printed.updated.indexOf("验收通知时间") !== -1, true, "update 落待验收必须回写这一列");
    const payload = existsSync(fx.payloadPath) ? readFileSync(fx.payloadPath, "utf8") : "";
    strictEqual(payload.indexOf("验收通知时间") !== -1, true, "写回载荷必须带「验收通知时间」列");
    strictEqual(payload.indexOf(NOW) !== -1, true, "写进去的是调用方时刻，不是墙上时钟");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("N7 已交付复核命中（reply 是交付说明）：不补「验收通知时间」，那条路径压根没发验收通知", () => {
  const fx = makeFakeLark("进行中");
  try {
    writeConfig(fx.dir, fx);
    const cap = makeDeps(fx.dir);
    const code = main(
      ["update", "--wish-id", "WW-ABCD0001", "--state", "待验收", "--reply", "群内已交付：已在「测试群」2026-12-24 10:00 交付（file，message om_x）：<file name=\"x\"/>\n"],
      cap.deps,
    );
    strictEqual(code, 0);
    const printed = JSON.parse(cap.out.join("\n")) as { updated: string[] };
    strictEqual(printed.updated.indexOf("验收通知时间") === -1, true, "已交付命中不许伪造验收通知时间");
    const payload = existsSync(fx.payloadPath) ? readFileSync(fx.payloadPath, "utf8") : "";
    strictEqual(payload.indexOf("验收通知时间") === -1, true, "载荷里不许出现该列");
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
