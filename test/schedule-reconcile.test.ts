// 定时任务的「声明即真相」验收套件（2026-12-01 张三要求根治）。
// 病根：线上两条 cron 的 prompt 是手工 cron edit 改出来的，源码复现不出来；
// 谁跑一次 install 就把手工加的防护（认领闸门、第 3.5 步、单聊误判条款）全冲掉。
// 根治的三根柱子，本套件逐条钉住：
//   1) cron add --declaration-key 是 upsert（实测 created:false 并就地更新），所以 install 可以反复跑；
//   2) 每条 spec 的 delivery 必须显式落到命令行，缺省 announce 会让宿主多发一条/报 blocked；
//   3) prune 只删「带 wishing-well: 前缀、但本次没声明」的任务，不碰别人的任务。
import { deepStrictEqual, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { launcherScript, writeLauncher } from "../src/cli.ts";
import { cronAddArgs, parseCronList } from "../src/hosts/openclaw.ts";
import { DEFAULT_SCHEDULE } from "../src/config.ts";
import { INSTALL_DECLARATION_PREFIX, installSchedules, scheduleSpecs } from "../src/install.ts";
import type { HostAdapters, SchedulerAdapter, SchedulerSpec } from "../src/hosts/types.ts";

function spec(patch: Partial<SchedulerSpec>): SchedulerSpec {
  return {
    id: INSTALL_DECLARATION_PREFIX + "intake",
    cron: "*/5 * * * *",
    message: "m",
    timeZone: "Asia/Shanghai",
    ...patch,
  };
}

// ── 1. delivery 必须显式出现在命令行上 ──

test("D1 不声明 delivery：必须补 --no-deliver，绝不留给宿主一个 announce 默认值", () => {
  const args = cronAddArgs(spec({}), "main", "isolated");
  strictEqual(args.indexOf("--no-deliver") !== -1, true, "缺省必须是关掉宿主转发");
  strictEqual(args.indexOf("--announce"), -1, "不许出现 announce");
  // 幂等键必须在：这是 upsert 的全部依据
  const keyAt = args.indexOf("--declaration-key");
  strictEqual(keyAt !== -1, true, "必须带 --declaration-key");
  strictEqual(args[keyAt + 1], INSTALL_DECLARATION_PREFIX + "intake");
});

test("D2 声明 announce：带上 channel 与可选 to，且不出现 --no-deliver", () => {
  const args = cronAddArgs(
    spec({ delivery: { mode: "announce", channel: "feishu", to: "chat:oc_x" } }),
    "main",
    "isolated",
  );
  strictEqual(args.indexOf("--announce") !== -1, true);
  strictEqual(args[args.indexOf("--channel") + 1], "feishu");
  strictEqual(args[args.indexOf("--to") + 1], "chat:oc_x");
  strictEqual(args.indexOf("--no-deliver"), -1, "announce 与 no-deliver 互斥");
});

test("D3 四个默认任务全部走 none：载体自己发通知，宿主不许再转发一遍", () => {
  const specs = scheduleSpecs(DEFAULT_SCHEDULE, "/x/SKILL.md", "/abs/cli.js");
  strictEqual(specs.length, 4, "默认装四条：收口 + 夜间 RSI + 监控 + 干活");
  for (const one of specs) {
    const delivery = one.delivery;
    strictEqual(delivery !== undefined && delivery.mode === "none", true, one.id + " 必须是 none");
    const args = cronAddArgs(one, "main", "isolated");
    strictEqual(args.indexOf("--no-deliver") !== -1, true, one.id + " 的命令行必须带 --no-deliver");
  }
});

// ── 2. list 要把 delivery 读回来（对账靠它） ──

test("D4 parseCronList 读回 delivery：none / announce 两种都要认，缺字段不许瞎猜", () => {
  const stdout = JSON.stringify({
    jobs: [
      {
        declarationKey: "wishing-well:intake",
        schedule: { expr: "*/5 * * * *", tz: "Asia/Shanghai" },
        payload: { message: "a" },
        delivery: { mode: "none", channel: "last" },
      },
      {
        declarationKey: "wishing-well:worker",
        schedule: { expr: "*/5 * * * *", tz: "Asia/Shanghai" },
        payload: { message: "b" },
        delivery: { mode: "announce", channel: "feishu", to: "chat:oc_y" },
      },
      // 没有 delivery 字段：按「不转发」处理，不编造 announce
      {
        declarationKey: "wishing-well:remind",
        schedule: { expr: "0 12 * * *", tz: "Asia/Shanghai" },
        payload: { message: "c" },
      },
      // 别人的任务：前缀不对，必须被过滤掉
      {
        declarationKey: "other:thing",
        schedule: { expr: "0 1 * * *", tz: "Asia/Shanghai" },
        payload: { message: "d" },
      },
    ],
  });
  const specs = parseCronList(stdout);
  strictEqual(specs.length, 3, "只回带 wishing-well: 前缀的三条");
  const byId = new Map(specs.map((s) => [s.id, s]));
  const intake = byId.get("wishing-well:intake");
  const worker = byId.get("wishing-well:worker");
  const remind = byId.get("wishing-well:remind");
  strictEqual(intake !== undefined && intake.delivery !== undefined && intake.delivery.mode === "none", true);
  strictEqual(worker !== undefined && worker.delivery !== undefined && worker.delivery.mode === "announce", true);
  if (worker !== undefined && worker.delivery !== undefined && worker.delivery.mode === "announce") {
    strictEqual(worker.delivery.to, "chat:oc_y");
  }
  strictEqual(remind !== undefined && remind.delivery === undefined, true, "没有 delivery 字段就不设，交给调用方按不一致处理");
});

// ── 3. prune：只删自己的过期声明 ──

// 造一个记账型假调度器：ensure 全成功，list 回预置的线上任务，remove 记账。
function fakeScheduler(live: SchedulerSpec[]): {
  adapters: HostAdapters;
  removed: string[];
  ensured: string[];
} {
  const removed: string[] = [];
  const ensured: string[] = [];
  const scheduler: SchedulerAdapter = {
    host: "openclaw",
    ensure: (one: SchedulerSpec): boolean => {
      ensured.push(one.id);
      return true;
    },
    list: (): SchedulerSpec[] => live.slice(),
    remove: (id: string): boolean => {
      removed.push(id);
      return true;
    },
  };
  const adapters: HostAdapters = {
    id: "openclaw",
    scheduler: scheduler,
    board: {
      host: "openclaw",
      mode: "display",
      upsert: (): string => "",
      move: (): boolean => true,
      list: () => [],
    },
    notify: { host: "openclaw", notify: (): boolean => true },
  };
  return { adapters: adapters, removed: removed, ensured: ensured };
}

test("D5 不开 prune：只 ensure，一条都不删（旧行为逐字不变）", () => {
  const stale = spec({ id: INSTALL_DECLARATION_PREFIX + "day", cron: "*/30 9-21 * * *" });
  const fx = fakeScheduler([stale]);
  const wanted = [spec({ id: INSTALL_DECLARATION_PREFIX + "intake" })];
  const report = installSchedules(fx.adapters, wanted);
  deepStrictEqual(report.ensured, [INSTALL_DECLARATION_PREFIX + "intake"]);
  deepStrictEqual(fx.removed, [], "没开 prune 就不许删任何东西");
  strictEqual(report.pruned, undefined);
});

test("D6 开 prune：删掉「带前缀但本次未声明」的任务，声明中的一条都不删", () => {
  const intakeId = INSTALL_DECLARATION_PREFIX + "intake";
  const workerId = INSTALL_DECLARATION_PREFIX + "worker";
  const staleDay = spec({ id: INSTALL_DECLARATION_PREFIX + "day" });
  const staleNight = spec({ id: INSTALL_DECLARATION_PREFIX + "night" });
  const fx = fakeScheduler([spec({ id: intakeId }), spec({ id: workerId }), staleDay, staleNight]);
  const report = installSchedules(fx.adapters, [spec({ id: intakeId }), spec({ id: workerId })], { prune: true });
  deepStrictEqual(fx.removed.slice().sort(), [INSTALL_DECLARATION_PREFIX + "day", INSTALL_DECLARATION_PREFIX + "night"].sort(), "只删未声明的两条");
  deepStrictEqual(report.pruned !== undefined ? report.pruned.slice().sort() : [], fx.removed.slice().sort());
  deepStrictEqual(report.failed, [], "删除成功不进 failed");
});

test("D7 prune 的删除失败要记账，不许静默当成功", () => {
  const fx = fakeScheduler([spec({ id: INSTALL_DECLARATION_PREFIX + "day" })]);
  // 把 remove 换成永远失败
  fx.adapters.scheduler.remove = (): boolean => false;
  const report = installSchedules(fx.adapters, [], { prune: true });
  deepStrictEqual(report.failed, [INSTALL_DECLARATION_PREFIX + "day"], "删不掉必须进 failed");
});

// ── 4. 收口任务是唯一允许 announce 的一条 ──

test("D8 收口任务：给了 deliveryTarget 就 announce 到那里，没给就 none", () => {
  const withTarget = scheduleSpecs(DEFAULT_SCHEDULE, "/x/SKILL.md", "/abs/cli.js", "chat:oc_report");
  const remind = withTarget.filter((s) => s.id === INSTALL_DECLARATION_PREFIX + "remind")[0];
  strictEqual(remind !== undefined, true);
  const delivery = remind === undefined ? undefined : remind.delivery;
  strictEqual(delivery !== undefined && delivery.mode === "announce", true, "给了目标就播一条摘要");
  if (delivery !== undefined && delivery.mode === "announce") {
    strictEqual(delivery.to, "chat:oc_report");
    strictEqual(delivery.channel, "feishu");
  }
  const args = remind === undefined ? [] : cronAddArgs(remind, "main", "isolated");
  strictEqual(args.indexOf("--announce") !== -1, true);
  strictEqual(args.indexOf("--no-deliver"), -1, "announce 时不许再带 no-deliver");

  const noTarget = scheduleSpecs(DEFAULT_SCHEDULE, "/x/SKILL.md", "/abs/cli.js", "");
  const remind2 = noTarget.filter((s) => s.id === INSTALL_DECLARATION_PREFIX + "remind")[0];
  const d2 = remind2 === undefined ? undefined : remind2.delivery;
  strictEqual(d2 !== undefined && d2.mode === "none", true, "没给目标就一条都不转发");
});

test("D9 监控与干活永远 none，即使配了 deliveryTarget 也不许被广播", () => {
  const specs = scheduleSpecs(DEFAULT_SCHEDULE, "/x/SKILL.md", "/abs/cli.js", "chat:oc_report");
  for (const id of ["intake", "worker"]) {
    const one = specs.filter((s) => s.id === INSTALL_DECLARATION_PREFIX + id)[0];
    strictEqual(one !== undefined, true);
    const d = one === undefined ? undefined : one.delivery;
    strictEqual(d !== undefined && d.mode === "none", true, id + " 必须是 none：它的通知由载体自己发给需求方");
  }
});

// ── 5. 启动器与 node 版本解耦（线上事故：node 升级后 cron 静默失效） ──

test("D10 启动器不含写死的 node 路径，而是运行时查 node", () => {
  const body = launcherScript("/opt/ww/dist/cli.js");
  strictEqual(body.indexOf("/opt/ww/dist/cli.js") !== -1, true, "必须指向真正的 cli.js");
  strictEqual(/\/versions\/node\/v\d/.test(body), false, "不许出现任何 node 版本路径");
  strictEqual(body.indexOf("command -v node") !== -1, true, "必须运行时查 node");
  strictEqual(body.indexOf('WW_NODE') !== -1, true, "允许用 WW_NODE 覆盖");
  strictEqual(body.indexOf("exec ") !== -1, true, "必须 exec 而不是起子进程");
});

test("D11 启动器能真的跑起来：写盘 + 执行位 + 转发到 cli.js", () => {
  const dir = mkdtempSync(join(tmpdir(), "ww-launcher-"));
  try {
    // 造一个假的 cli.js：把收到的 argv 原样打印，证明启动器把参数透传了。
    const fakeCli = join(dir, "fake-cli.js");
    writeFileSync(fakeCli, "console.log('ARGV:' + process.argv.slice(2).join(','));\n");
    const launcher = join(dir, "bin", "wishing-well");
    writeLauncher(launcher, fakeCli);
    const stat = statSync(launcher);
    strictEqual((stat.mode & 0o111) !== 0, true, "启动器必须有执行位");
    const out = execFileSync(launcher, ["pool", "--state", "已排期"], { encoding: "utf8" });
    strictEqual(out.trim(), "ARGV:pool,--state,已排期", "参数必须原样透传给 cli.js");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("D12 启动器：node 不在 PATH 且没给 WW_NODE 时报 127，而不是静默成功", () => {
  const dir = mkdtempSync(join(tmpdir(), "ww-launcher-miss-"));
  try {
    const fakeCli = join(dir, "fake-cli.js");
    writeFileSync(fakeCli, "console.log('should-not-run');\n");
    const launcher = join(dir, "bin", "wishing-well");
    writeLauncher(launcher, fakeCli);
    let code = 0;
    let stderr = "";
    try {
      execFileSync(launcher, [], {
        encoding: "utf8",
        // 空 PATH + 空的 HOME（屏蔽 nvm）+ 不设 WW_NODE
        env: { PATH: "", HOME: dir },
      });
    } catch (err) {
      const e = err as { status?: number; stderr?: string };
      code = e.status === undefined ? -1 : e.status;
      stderr = e.stderr === undefined ? "" : e.stderr;
    }
    strictEqual(code, 127, "找不到 node 必须非零退出，绝不能静默当成功");
    strictEqual(stderr.indexOf("找不到 node") !== -1, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
