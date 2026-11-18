// 装配层：把配置、飞书渠道、运行台账与引擎接起来
// 本文件只负责「接线」：拉取、推送、通知、留痕全部委托给下层模块，不在这里实现业务规则

import type { FeishuConfig, WellConfig } from "./config.ts";
import type { Wish } from "./types.ts";
import type { LarkContext } from "./channels/feishu/client.ts";
import { notifyRequester } from "./channels/feishu/notify.ts";
import { pullWishes } from "./channels/feishu/pull.ts";
import { pushWishes } from "./channels/feishu/push.ts";
import { runTick } from "./domain/engine.ts";
import type { PulledWish, PushOutcome, TickDeps, TickReport } from "./domain/engine.ts";
import { appendRun } from "./log.ts";

// 飞书渠道上下文：CLI 可执行文件、CLI 家目录、工作目录，未配置的项在这里补默认值
export function larkContextOf(feishu: FeishuConfig): LarkContext {
  return {
    bin: feishu.cliBin ?? "lark-cli",
    home: feishu.cliHome ?? "",
    workdir: feishu.cliWorkdir ?? "",
  };
}

// 装配引擎依赖：pull 直接交出已经拉好的数据；push 只认本轮拉取结果里带 recordId 的需求，没有就拒发
// notify 在 dryRun 下直接返回 true（返回 false 会让引擎记一笔假错误），绝不发请求
export function makeFeishuDeps(
  ctx: LarkContext,
  baseToken: string,
  tableId: string,
  nowIso: string,
  pulled: PulledWish[],
  dryRun: boolean,
): TickDeps {
  const recordIdByWishId = new Map<string, string>();
  for (const row of pulled) {
    recordIdByWishId.set(row.wish.id, row.recordId);
  }
  return {
    nowIso,
    pull: () => ({ ok: true, rows: pulled }),
    push: (wish: Wish): PushOutcome => {
      const recordId = recordIdByWishId.get(wish.id);
      if (recordId === undefined) {
        return { ok: false, error: "本轮拉取结果里没有这条需求的 recordId：" + wish.id };
      }
      const result = pushWishes(ctx, baseToken, tableId, [{ recordId, wish }], dryRun);
      const outcome: PushOutcome = { ok: result.ok };
      if (result.error !== undefined) {
        outcome.error = result.error;
      }
      return outcome;
    },
    notify: (target: string, markdown: string): boolean => {
      if (dryRun) {
        return true;
      }
      return notifyRequester(ctx, target, markdown).ok;
    },
  };
}

// 一次巡检的装配结果：失败时带 error，成功时带引擎报告
export interface PipelineResult {
  ok: boolean;
  report?: TickReport;
  error?: string;
}

// 装配并跑一轮：先拉需求，再用飞书渠道装出引擎依赖，最后交给 runTick
export function runPipeline(cfg: WellConfig, nowIso: string, dryRun: boolean): PipelineResult {
  if (cfg.feishu === undefined) {
    return { ok: false, error: "未配置飞书渠道" };
  }
  const feishu = cfg.feishu;
  const ctx = larkContextOf(feishu);
  const pulled = pullWishes(ctx, feishu.baseToken, feishu.tableId, nowIso, 100);
  if (!pulled.ok) {
    // 拉取失败也要留痕：这一轮为什么一步都没动，全在这句错误原文里
    const message = pulled.error ?? "拉取需求失败";
    appendRun(cfg.dataDir, { ts: nowIso, event: "tick.error", wishId: null, detail: message });
    return { ok: false, error: message };
  }
  const deps = makeFeishuDeps(ctx, feishu.baseToken, feishu.tableId, nowIso, pulled.rows, dryRun);
  const report = runTick(deps);
  // 台账的全部意义在于分清「看过一眼」与「真动过手」：dryRun 单独占一个事件名，不与真跑的成功混在一起
  // report.ok 单独不够用：engine 把它写死成 true，写回失败这类真失败只落在 errors 里，
  // 所以要 ok 与 errors 同时干净才算「真动过手且成功」，其余一律记 tick.failed
  let event = "tick.failed";
  if (dryRun) {
    event = "tick.dryrun";
  } else if (report.ok && report.errors.length === 0) {
    event = "tick.done";
  }
  // 关闭那条按条数列出 id；一条都没关就写「无」，不留空档
  const closed = report.closed.length === 0 ? "无" : report.closed.join(",");
  const detail = "拉取 " + report.pulled + " 条；关闭 " + closed + "；待判断 " + report.judgment.length;
  appendRun(cfg.dataDir, { ts: nowIso, event: event, wishId: null, detail: detail });
  return { ok: report.ok, report: report };
}
