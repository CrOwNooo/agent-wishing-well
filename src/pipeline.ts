// 装配层：把配置、飞书渠道、本地库与引擎接起来
// 本文件只负责「接线」：拉取、落盘、推送、通知全部委托给下层模块，不在这里实现业务规则

import type { FeishuConfig, WellConfig } from "./config.ts";
import type { Wish } from "./types.ts";
import type { LarkContext } from "./channels/feishu/client.ts";
import { notifyRequester } from "./channels/feishu/notify.ts";
import { pullWishes } from "./channels/feishu/pull.ts";
import { pushWishes } from "./channels/feishu/push.ts";
import { runTick } from "./domain/engine.ts";
import type { PulledWish, PushOutcome, TickDeps, TickReport } from "./domain/engine.ts";

// 飞书渠道上下文：CLI 可执行文件、CLI 家目录、工作目录，未配置的项在这里补默认值
export function larkContextOf(feishu: FeishuConfig): LarkContext {
  return {
    bin: feishu.cliBin ?? "lark-cli",
    home: feishu.cliHome ?? "",
    workdir: feishu.cliWorkdir ?? "",
  };
}

// 装配引擎依赖：pull 直接交出已经拉好的数据；push 只认本地有 recordId 的需求，没有就拒发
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
        return { ok: false, error: "本地没有这条需求的 recordId：" + wish.id };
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
    return { ok: false, error: pulled.error ?? "拉取需求失败" };
  }
  const deps = makeFeishuDeps(ctx, feishu.baseToken, feishu.tableId, nowIso, pulled.rows, dryRun);
  const report = runTick(deps);
  return { ok: report.ok, report: report };
}
