#!/usr/bin/env node
// src/cli.ts —— 命令行入口（薄壳）：解析参数、拼装依赖、转调已有模块
import { copyFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfig, loadConfig, saveConfig } from "./config.ts";
import { configPath, ensureDataDir, resolveDataDir } from "./store/paths.ts";
import { appendRun, readRuns, recentAskChats, rejectedMessageIds } from "./log.ts";
import { ASK_COOLDOWN_HOURS } from "./domain/rules.ts";
import { larkContextOf, runPipeline } from "./pipeline.ts";
import { collectCandidates, dropKnown, sweepMinutes, WATCH_DEFAULTS, windowOf, wishIdOfMessage } from "./channels/feishu/watch.ts";
import { pullWishes } from "./channels/feishu/pull.ts";
import { createWishes, updateColumns } from "./channels/feishu/push.ts";
import { FEISHU_FIELDS } from "./channels/feishu/field-map.ts";
import type { Priority, Wish, WishState } from "./types.ts";
import type { WatchWindow } from "./channels/feishu/watch.ts";
import { bindHosts } from "./hosts/registry.ts";
import { installSchedules, loopPrompt, scheduleSpecs, workerPrompt } from "./install.ts";

export interface ParsedCommand {
  name: "help" | "init" | "install" | "status" | "tick" | "collect" | "admit" | "ask" | "reject" | "update" | "pool" | "loop-prompt" | "worker-prompt" | "upgrade";
  dryRun: boolean;
  // 聊天入口的可选时间窗：缺省按 now 往前推一个窗口，给了就以给的为准
  since?: string;
  until?: string;
  // admit 的入参：messageId 与 title 必填，其余可选
  messageId?: string;
  title?: string;
  detail?: string;
  requester?: string;
  requesterOpenId?: string;
  priority?: string;
  // ask 的入参：问的是哪个会话（oc_…）
  chatId?: string;
  // reject 的可选理由：只写进台账 detail，方便回看当初为什么判否
  note?: string;
  // update 的入参：wishId 必填，其余至少给一个
  wishId?: string;
  state?: string;
  reply?: string;
  acceptanceNote?: string;
  // 首参是个不认识的裸词时记下它。
  // 为什么要单独记：cron 载荷里把 tick 写成 tik，若照样回落到 help 并返回 0，
  // 这条定时任务会永远静默成功、什么都不做，且没有任何迹象。
  unknown?: string;
}

// 解析 argv：首参恰为已知子命令才算命中。
// 「无参数」「- 开头的 flag」「help」都算明确要看帮助，正常退出；
// 只有不认识的裸词才记进 unknown，由 main 用非零码退出。
// 优先级只认这四个值：表里是单选列，写别的值会被飞书拒掉，所以在本地先卡住
const PRIORITY_VALUES: Priority[] = ["低", "普通", "高", "紧急"];

// 状态只认这十个值（与领域类型同一份清单）：表里是单选列，写别的值会被飞书拒掉
const STATE_VALUES: WishState[] = ["待判断", "待评估", "待排期", "已排期", "就绪", "进行中", "待验收", "受阻", "已完成", "已关闭"];

function pickState(raw: string): WishState | undefined {
  for (const value of STATE_VALUES) {
    if (value === raw) return value;
  }
  return undefined;
}

function pickPriority(raw: string): Priority | undefined {
  for (const value of PRIORITY_VALUES) {
    if (value === raw) return value;
  }
  return undefined;
}

// 取 --flag 后面那个值：缺席、或后面紧跟另一个 flag 时返回 undefined，绝不把 flag 本身当值。
function flagValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) return undefined;
  return value;
}

export function parseArgv(argv: string[]): ParsedCommand {
  const first = argv[0];
  const dryRun = argv.indexOf("--dry-run") >= 0;
  const extra: {
    since?: string;
    until?: string;
    messageId?: string;
    title?: string;
    detail?: string;
    requester?: string;
    requesterOpenId?: string;
    priority?: string;
    chatId?: string;
    note?: string;
    wishId?: string;
    state?: string;
    reply?: string;
    acceptanceNote?: string;
  } = {};
  const since = flagValue(argv, "--since");
  if (since !== undefined) extra.since = since;
  const until = flagValue(argv, "--until");
  if (until !== undefined) extra.until = until;
  const messageId = flagValue(argv, "--message-id");
  if (messageId !== undefined) extra.messageId = messageId;
  const title = flagValue(argv, "--title");
  if (title !== undefined) extra.title = title;
  const detail = flagValue(argv, "--detail");
  if (detail !== undefined) extra.detail = detail;
  const requester = flagValue(argv, "--requester");
  if (requester !== undefined) extra.requester = requester;
  const requesterOpenId = flagValue(argv, "--requester-open-id");
  if (requesterOpenId !== undefined) extra.requesterOpenId = requesterOpenId;
  const priority = flagValue(argv, "--priority");
  if (priority !== undefined) extra.priority = priority;
  const chatId = flagValue(argv, "--chat-id");
  if (chatId !== undefined) extra.chatId = chatId;
  const note = flagValue(argv, "--note");
  if (note !== undefined) extra.note = note;
  const wishId = flagValue(argv, "--wish-id");
  if (wishId !== undefined) extra.wishId = wishId;
  const state = flagValue(argv, "--state");
  if (state !== undefined) extra.state = state;
  const reply = flagValue(argv, "--reply");
  if (reply !== undefined) extra.reply = reply;
  const acceptanceNote = flagValue(argv, "--acceptance-note");
  if (acceptanceNote !== undefined) extra.acceptanceNote = acceptanceNote;
  if (first === "init" || first === "install" || first === "status" || first === "tick" || first === "collect" || first === "admit" || first === "ask" || first === "reject" || first === "update" || first === "pool" || first === "loop-prompt" || first === "worker-prompt" || first === "upgrade") {
    return { name: first, dryRun: dryRun, ...extra };
  }
  if (first === undefined || first.startsWith("-") || first === "help") {
    return { name: "help", dryRun: dryRun, ...extra };
  }
  return { name: "help", dryRun: dryRun, ...extra, unknown: first };
}

export interface CliDeps {
  out(line: string): void;
  err(line: string): void;
  now(): string;
  dataDir: string;
}

export function main(argv: string[], deps: CliDeps): number {
  const parsed = parseArgv(argv);

  // help：打印用法。打错了的裸词要用非零码退出，别让拼错的 cron 载荷静默成功。
  if (parsed.name === "help") {
    if (parsed.unknown !== undefined) {
      deps.err("未知子命令：" + parsed.unknown);
    }
    deps.out("用法：wishing-well <子命令> [--dry-run]");
    deps.out("");
    deps.out("子命令：");
    deps.out("  init     初始化数据目录，并写入默认配置（已存在则保持不变）");
    deps.out("  install  安装技能文件与定时任务（装到各宿主的技能目录）");
    deps.out("  status   查看数据目录、配置文件与最近的 agent 动作");
    deps.out("  tick     执行一次巡检");
    deps.out("  collect  以用户身份捞一轮聊天消息，只输出候选（不写表、不建单）");
    deps.out("  admit    把一条聊天消息录入需求池（新建一行，直接落「已排期」，按派生需求 ID 查重）");
    deps.out("  ask      记录一次「已向该会话发出意图询问」，供 collect 打冷却标记（不联网）");
    deps.out("  reject   记一条「这条判过了、不是需求」，供 collect 打否决缓存（不联网、不发消息）");
    deps.out("  update   改一行需求的部分列（开工改「进行中」、完事写回复改「待验收」、撤回改「已关闭」）");
    deps.out("  pool         列出池子里还能动的条目（默认 进行中/已排期/受阻），巡检开工前先看它");
    deps.out("  loop-prompt  打印聊天口监控的 prompt 原文（人工 /loop 时直接粘这段）");
    deps.out("  worker-prompt 打印干活载体的 prompt 原文（装第二个定时任务用）");
    deps.out("  upgrade  兼容旧版保留；本地已无 schema，跑它只打印一句说明");
    deps.out("");
    deps.out("选项：");
    deps.out("  --dry-run  仅巡检不写回（对 tick 生效）；install 下只打印计划、不写任何东西");
    deps.out("  --since <ISO8601>  collect 的窗口左端，缺省 = 右端往前一个窗口");
    deps.out("  --until <ISO8601>  collect 的窗口右端，缺省 = 当前时刻");
    deps.out("  --chat-id <oc_…>  ask 必填：问的是哪个会话");
    deps.out("  --note <一句话理由>  reject 可选：只写进台账，方便回看当初为什么判否");
    deps.out("  --message-id <om_…>  admit 必填：需求 ID 由它派生，重跑同一条不会重复建单");
    deps.out("  --title <标题>       admit 必填：写进「需求标题」");
    deps.out("  --detail <说明>      admit 可选：写进「说明」，建议带上会话与原始消息");
    deps.out("  --requester / --requester-open-id  admit 可选：需求方姓名与 open_id");
    deps.out("  --priority <低|普通|高|紧急>  admit 可选，缺省「普通」");
    deps.out("  --wish-id <WW-…>     update 必填：按「需求ID」列反查行，agent 不需要知道飞书 recordId");
    deps.out("  --state <状态>       update 可选：只能填十态之一");
    deps.out("  --reply <文本>       update 可选：写「Agent 回复」并顺带刷新「最近回复时间」");
    deps.out("  --acceptance-note <文本>  update 可选：写「验收意见」");
    deps.out("  --help     显示本帮助");
    return parsed.unknown === undefined ? 0 : 2;
  }

  // collect：以用户身份跨会话捞一轮消息，只输出候选，不写表也不建单。
  // 为什么独立成动词而不是塞进 tick：判断「这条是不是需求」是 agent 的活，
  // 机械层只负责把窗口内的消息干净地端上来；两件事混在一轮里，就无法单独重跑其中一半。
  if (parsed.name === "collect") {
    const cfg = loadConfig(deps.dataDir);
    if (cfg.feishu === undefined) {
      deps.err("未配置飞书渠道：请先在 config.json 里填 feishu.baseToken 与 feishu.tableId");
      return 1;
    }
    const now = deps.now();
    let window: WatchWindow;
    try {
      window = windowOf(parsed.until ?? now, WATCH_DEFAULTS);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.err("时间窗无法计算：" + message);
      return 2;
    }
    if (parsed.since !== undefined) {
      window = { startIso: parsed.since, endIso: window.endIso };
    }
    const result = collectCandidates(larkContextOf(cfg.feishu), window, cfg.feishu.selfOpenId ?? "", WATCH_DEFAULTS, Date.parse(now));
    if (!result.ok) {
      appendRun(cfg.dataDir, { ts: now, event: "collect.error", wishId: null, detail: result.error ?? "拉取聊天消息失败" });
      deps.err("拉取聊天消息失败：" + (result.error ?? "未知错误"));
      return 1;
    }
    // 去重必须先读表：本地不存状态，判断「这条是不是已经入池」的唯一依据就是 Base 里已有的需求 id。
    // 读不到表就宁可本轮不输出候选 —— 在不确定的时候默默输出一遍，等于让 agent 重复建单。
    const pulled = pullWishes(larkContextOf(cfg.feishu), cfg.feishu.baseToken, cfg.feishu.tableId, now, 100);
    if (!pulled.ok) {
      const message = pulled.error ?? "拉取需求失败";
      appendRun(cfg.dataDir, { ts: now, event: "collect.error", wishId: null, detail: message });
      deps.err("拉取已有需求失败，本轮不去重、也不输出候选：" + message);
      return 1;
    }
    // 查重键是「需求ID」列，不是 recordId：pull 出来的 wish.id 是飞书记录 id（rec…），
    // 拿它跟 WW- 前缀的派生 id 比永远不会命中，去重会静默失效。
    const knownWishIds: string[] = [];
    for (const row of pulled.rows) {
      const demandId = row.fields[FEISHU_FIELDS.demandId];
      if (demandId !== undefined && demandId !== "") knownWishIds.push(demandId);
    }
    const fresh = dropKnown(result.messages, knownWishIds);
    // 判过「否」的也不能再端出来：否则同一批消息每 5 分钟重判一遍，一轮会越跑越慢。
    // 缓存只读本地台账，不看表 —— 它回答的是「这条我判过了吗」，不是「这条需求进了吗」。
    const rejected = rejectedMessageIds(cfg.dataDir);
    const notRejected = fresh.filter((m) => !rejected.has(m.messageId));
    // 冷却标记的依据：台账里这个会话在冷却期内有没有问过。整轮只读一次台账，下面每条候选共用这一份。
    const askedChats = recentAskChats(cfg.dataDir, now, ASK_COOLDOWN_HOURS);
    // 需求 id 在机械层就派生好：每条候选自带落表要用的 id，判断层不必自己算，也保证重扫不会换 id
    const messages = notRejected.map((m) => ({
      wishId: wishIdOfMessage(m.messageId),
      ...m,
      askedRecently: askedChats.has(m.chatId),
      askedAt: askedChats.get(m.chatId) ?? null,
    }));
    appendRun(cfg.dataDir, {
      ts: now,
      event: "collect.done",
      wishId: null,
      detail:
        "窗口 " + window.startIso + " ~ " + window.endIso +
        "，扫 " + String(result.scannedChats) + "/" + String(result.totalChats) + " 个会话（失败 " + String(result.failedChats) + "）" +
        "，候选 " + String(messages.length) + " 条，已入池跳过 " + String(result.messages.length - fresh.length) +
        " 条，已判否跳过 " + String(fresh.length - notRejected.length) + " 条",
    });
    deps.out(JSON.stringify({
      window: window,
      count: messages.length,
      skipped: result.messages.length - fresh.length,
      // 判过否、被否决缓存挡掉的那部分单独计数：它和「池里已有」是两回事，混在一起就看不出缓存有没有生效
      skippedRejected: fresh.length - notRejected.length,
      scannedChats: result.scannedChats,
      totalChats: result.totalChats,
      failedChats: result.failedChats,
      sweepMinutes: sweepMinutes(result.totalChats, WATCH_DEFAULTS),
      messages: messages,
    }, null, 2));
    return 0;
  }

  // ask：记一次「已向该会话发出意图询问」。它是纯本地记账动作：不联网、不调飞书、不动表 ——
  // collect 靠这一行给会话打冷却标记，判断同一个会话是不是刚刚已经问过。
  if (parsed.name === "ask") {
    const chatId = parsed.chatId;
    if (chatId === undefined || !chatId.startsWith("oc_")) {
      deps.err("ask 需要 --chat-id <oc_…>");
      return 2;
    }
    const cfg = loadConfig(deps.dataDir);
    const ts = deps.now();
    // dry-run 只演练这条路径的形状，一个字节都不写进台账。
    if (!parsed.dryRun) {
      appendRun(cfg.dataDir, { ts: ts, event: "ask.sent", wishId: null, detail: "chatId=" + chatId });
    }
    deps.out(JSON.stringify({ ok: true, chatId: chatId, askedAt: ts, dryRun: parsed.dryRun }, null, 2));
    return 0;
  }

  // reject：把「这条判过了、不是需求」记进台账。它不是拒收、不是删消息、更不碰飞书 ——
  // 它唯一的作用是让下一轮 collect 不再把同一条消息端出来重判一遍（否决缓存）。
  if (parsed.name === "reject") {
    const messageId = parsed.messageId;
    if (messageId === undefined || messageId === "") {
      deps.err("reject 需要 --message-id <om_…>");
      return 2;
    }
    const cfg = loadConfig(deps.dataDir);
    const ts = deps.now();
    const note = parsed.note;
    const detail = "messageId=" + messageId + (note === undefined || note === "" ? "" : "｜" + note);
    // dry-run 只演练形状，一个字节都不写进台账。
    if (!parsed.dryRun) {
      appendRun(cfg.dataDir, { ts: ts, event: "judge.no", wishId: wishIdOfMessage(messageId), detail: detail });
    }
    deps.out(JSON.stringify({ ok: true, messageId: messageId, wishId: wishIdOfMessage(messageId), rejectedAt: ts, dryRun: parsed.dryRun }, null, 2));
    return 0;
  }

  // admit：把一条聊天消息正式录入需求池，新建一行并直接落「已排期」。
  // 为什么独立成动词：判断「这是不是需求」是 agent 的活，但「录入」必须确定性 ——
  // 需求 ID 由 message_id 派生、落表前查重、失败留痕，这三件事不该每次靠 agent 现场拼命令行。
  if (parsed.name === "admit") {
    const cfg = loadConfig(deps.dataDir);
    if (cfg.feishu === undefined) {
      deps.err("未配置飞书渠道：请先在 config.json 里填 feishu.baseToken 与 feishu.tableId");
      return 1;
    }
    if (parsed.messageId === undefined || parsed.messageId === "") {
      deps.err("admit 缺少 --message-id：需求 ID 由它派生，不能省");
      return 2;
    }
    if (parsed.title === undefined || parsed.title.trim() === "") {
      deps.err("admit 缺少 --title：需求池里的「需求标题」不能空");
      return 2;
    }
    const now = deps.now();
    const wishId = wishIdOfMessage(parsed.messageId);
    const ctx = larkContextOf(cfg.feishu);
    const pulled = pullWishes(ctx, cfg.feishu.baseToken, cfg.feishu.tableId, now, 100);
    if (!pulled.ok) {
      const message = pulled.error ?? "拉取需求失败";
      appendRun(cfg.dataDir, { ts: now, event: "admit.error", wishId: wishId, detail: message });
      deps.err("落表前查重失败，本轮不建单：" + message);
      return 1;
    }
    const known = new Set<string>();
    for (const row of pulled.rows) {
      const demandId = row.fields[FEISHU_FIELDS.demandId];
      if (demandId !== undefined && demandId !== "") known.add(demandId);
    }
    if (known.has(wishId)) {
      appendRun(cfg.dataDir, { ts: now, event: "admit.duplicate", wishId: wishId, detail: "需求池里已有这条，跳过" });
      deps.out(JSON.stringify({ wishId: wishId, created: false, reason: "already-admitted" }, null, 2));
      return 0;
    }
    let priority: Priority = "普通";
    if (parsed.priority !== undefined) {
      const picked = pickPriority(parsed.priority);
      if (picked === undefined) {
        deps.err("admit 的 --priority 只能是 " + PRIORITY_VALUES.join("/") + "，收到：" + parsed.priority);
        return 2;
      }
      priority = picked;
    }
    const wish: Wish = {
      id: wishId,
      title: parsed.title,
      state: "已排期",
      requesterKind: "人类",
      priority: priority,
      tags: [],
      submitVia: "Agent直写",
      createdAt: now,
      updatedAt: now,
    };
    if (parsed.detail !== undefined) wish.detail = parsed.detail;
    if (parsed.requester !== undefined) wish.requesterName = parsed.requester;
    if (parsed.requesterOpenId !== undefined) wish.requester = parsed.requesterOpenId;
    const created = createWishes(ctx, cfg.feishu.baseToken, cfg.feishu.tableId, [wish], parsed.dryRun);
    if (!created.ok) {
      appendRun(cfg.dataDir, { ts: now, event: "admit.failed", wishId: wishId, detail: created.error ?? "新建记录失败" });
      deps.err("新建需求失败：" + (created.error ?? "未知错误"));
      return 1;
    }
    appendRun(cfg.dataDir, {
      ts: now,
      event: created.dryRun ? "admit.dryrun" : "admit.done",
      wishId: wishId,
      detail: parsed.title,
    });
    deps.out(JSON.stringify({ wishId: wishId, created: true, dryRun: created.dryRun }, null, 2));
    return 0;
  }

  // update：改一行需求的部分列。开工/验收/撤回都走这里，所以只写这次真正要改的列。
  // 为什么按需求 ID 而不是飞书 recordId：loop 里的 agent 手里只有 WW- 派生 id，
  // 行由本地按「需求ID」列反查，agent 不必知道也不需要传飞书内部 id。
  if (parsed.name === "update") {
    const cfg = loadConfig(deps.dataDir);
    if (cfg.feishu === undefined) {
      deps.err("未配置飞书渠道：请先在 config.json 里填 feishu.baseToken 与 feishu.tableId");
      return 1;
    }
    const rawWishId = parsed.wishId;
    if (rawWishId === undefined || rawWishId === "") {
      deps.err("update 缺少 --wish-id");
      return 2;
    }
    const wishId = rawWishId;
    let state: WishState | undefined;
    if (parsed.state !== undefined) {
      state = pickState(parsed.state);
      if (state === undefined) {
        deps.err("update 的 --state 只能是 " + STATE_VALUES.join("/") + "，收到：" + parsed.state);
        return 2;
      }
    }
    if (state === undefined && parsed.reply === undefined && parsed.acceptanceNote === undefined) {
      deps.err("update 至少要给 --state / --reply / --acceptance-note 之一");
      return 2;
    }
    const now = deps.now();
    const ctx = larkContextOf(cfg.feishu);
    const pulled = pullWishes(ctx, cfg.feishu.baseToken, cfg.feishu.tableId, now, 100);
    if (!pulled.ok) {
      const message = pulled.error ?? "拉取需求失败";
      appendRun(cfg.dataDir, { ts: now, event: "update.error", wishId: wishId, detail: message });
      deps.err("改表前拉取失败，本轮不写：" + message);
      return 1;
    }
    let recordId = "";
    for (const row of pulled.rows) {
      const demandId = row.fields[FEISHU_FIELDS.demandId];
      if (demandId === wishId) {
        recordId = row.recordId;
        break;
      }
    }
    if (recordId === "") {
      deps.err("需求池里没有 " + wishId + "：可能还没入池，先跑 admit");
      return 1;
    }
    const columns: Record<string, string> = {};
    if (state !== undefined) columns[FEISHU_FIELDS.state] = state;
    if (parsed.reply !== undefined) {
      columns[FEISHU_FIELDS.agentReply] = parsed.reply;
      columns[FEISHU_FIELDS.lastReplyAt] = now;
    }
    if (parsed.acceptanceNote !== undefined) columns[FEISHU_FIELDS.acceptanceNote] = parsed.acceptanceNote;
    const written = updateColumns(ctx, cfg.feishu.baseToken, cfg.feishu.tableId, recordId, columns, parsed.dryRun);
    if (!written.ok) {
      const message = written.error ?? "未知错误";
      appendRun(cfg.dataDir, { ts: now, event: "update.failed", wishId: wishId, detail: message });
      deps.err("更新需求失败：" + message);
      return 1;
    }
    const updated = Object.keys(columns);
    appendRun(cfg.dataDir, {
      ts: now,
      event: written.dryRun ? "update.dryrun" : "update.done",
      wishId: wishId,
      detail: updated.join(","),
    });
    deps.out(JSON.stringify({ wishId: wishId, recordId: recordId, updated: updated, dryRun: written.dryRun }, null, 2));
    return 0;
  }

  // loop-prompt：打印装到宿主的那段 prompt 原文。人工 /loop 时粘的就是它，避免和 install 装出来的两份漂移。
  if (parsed.name === "loop-prompt") {
    const cfg = loadConfig(deps.dataDir);
    const skillPath = join(cfg.hostOptions.openclaw.skillsDir, "wishing-well", "SKILL.md");
    deps.out(loopPrompt(skillPath));
    return 0;
  }

  // worker-prompt：干活载体那一份。和 loop-prompt 一样是同一份原文，install 装的也是它。
  if (parsed.name === "worker-prompt") {
    const cfg = loadConfig(deps.dataDir);
    const skillPath = join(cfg.hostOptions.openclaw.skillsDir, "wishing-well", "SKILL.md");
    deps.out(workerPrompt(skillPath));
    return 0;
  }

  // init：已有配置文件则一个字节都不改
  if (parsed.name === "init") {
    ensureDataDir(deps.dataDir);
    const cfgPath = configPath(deps.dataDir);
    if (existsSync(cfgPath)) {
      deps.out("配置已存在，保持不变：" + cfgPath);
    } else {
      saveConfig(deps.dataDir, defaultConfig(deps.dataDir));
      deps.out("已写入默认配置：" + cfgPath);
    }
    deps.out("数据目录：" + deps.dataDir);
    deps.out("提示：还要跑 wishing-well install 才会真正装上定时任务");
    return 0;
  }

  // install：把技能文件拷到各宿主技能目录，并把三个定时任务真的装上。
  // 为什么是独立动词而不是塞进 init：init 只写配置、装零个任务，
  // 用户敲完 init 拿到的是一台永远不会被唤醒的 agent，这中间缺的就是本分支。
  if (parsed.name === "install") {
    const cfgPath = configPath(deps.dataDir);
    const cfgExists = existsSync(cfgPath);
    // 纯读：配置不存在时在内存里用默认配置，绝不写盘 ——
    // 校验与真装共用这一份 cfg：两条路径读到的必须是同一份配置，否则 dry-run 说的和真跑做的不是一回事。
    const cfg = cfgExists ? loadConfig(deps.dataDir) : defaultConfig(deps.dataDir);

    // 前置校验一律硬失败：装不上的东西宁可现在报错，也不要装完再静默地什么都不做。
    if (cfg.hosts.length === 0) {
      deps.err("安装失败：配置里 hosts 为空，没有可以安装定时任务的宿主");
      deps.err("请先在 config.json 里填入 hosts（可用值：openclaw / hermes / dsh）");
      return 1;
    }
    // 通知目标为空也是硬失败：一个通知不出去的许愿池等于没装 ——
    // 宁可现在报错，也不要装好三个任务然后每一轮都静默地回复给空气。
    if (cfg.hosts.includes("openclaw") && cfg.hostOptions.openclaw.channel === "") {
      deps.err("安装失败：openclaw 的 hostOptions.openclaw.channel 还是空的");
      deps.err("没有通知目标，装上的定时任务跑完也找不到人 —— 请先填上飞书会话目标");
      deps.err("配置文件：" + cfgPath);
      return 1;
    }

    const home = homedir();
    // 技能模板源路径用本文件的真实路径反推：开发态是 src/cli.ts、装机后是 dist/cli.js，
    // 往上找都落到 <包>/templates/；不能用 process.cwd()（取决于用户在哪敲命令）。
    const skillSrc = join(dirname(fileURLToPath(import.meta.url)), "..", "templates", "wishing-well", "SKILL.md");
    // 技能模板缺失同样是纯读：真跑会失败，所以 dry-run 也必须在这里失败。
    if (!existsSync(skillSrc)) {
      deps.err("安装失败：找不到技能模板 " + skillSrc);
      return 1;
    }

    const bindings = bindHosts(cfg, home);

    // dry-run：所有校验都过了才走到这里，只打印、零写操作。
    if (parsed.dryRun) {
      deps.out("[dry-run] 校验通过，真装会照下面进行（本次不写入任何文件、不安装任何定时任务）");
      if (!cfgExists) {
        deps.out("[dry-run] 配置还不存在，真装时会先写入默认配置：" + cfgPath);
      }
      deps.out("数据目录：" + deps.dataDir);
      for (const binding of bindings) {
        if (binding.unsupportedReason !== undefined) {
          deps.out("[dry-run] 跳过 " + binding.host + "：" + binding.unsupportedReason);
        }
        if (binding.skillFile === undefined) {
          deps.out("[dry-run] 宿主 " + binding.host + " 没有技能目录，技能文件不会安装");
        } else {
          deps.out("[dry-run] 宿主 " + binding.host + " 技能将安装到 " + binding.skillFile);
        }
        // 跳过的宿主不会装任何任务，就不再列任务 id —— 列了是假话。
        if (binding.unsupportedReason !== undefined) {
          continue;
        }
        const ids: string[] = [];
        for (const spec of scheduleSpecs(cfg.schedule, skillSrc)) {
          ids.push(spec.id);
        }
        deps.out("[dry-run] 宿主 " + binding.host + " 将安装的任务：" + ids.join(","));
      }
      return 0;
    }

    // 真装：dry-run 已经提前返回，走到这里就一定真的写盘。cfg 沿用前面校验过的那一份，不再重新读。
    ensureDataDir(deps.dataDir);
    if (!cfgExists) {
      saveConfig(deps.dataDir, cfg);
      deps.out("已写入默认配置：" + cfgPath);
    }

    // 真装：先让技能文件落地，再把它的绝对路径传给 scheduleSpecs ——
    // 绝对路径必须写死在定时任务的 message 原文里，只靠宿主配置不生效（线上实测）。
    let failedTotal = 0;
    for (const binding of bindings) {
      if (binding.unsupportedReason !== undefined) {
        deps.out("跳过 " + binding.host + "：" + binding.unsupportedReason);
        // 该宿主什么都没装，必须反映在退出码上。
        failedTotal = failedTotal + 1;
        continue;
      }
      if (binding.adapters === undefined || binding.skillFile === undefined) {
        deps.err("宿主 " + binding.host + " 缺少适配器或技能路径，跳过");
        failedTotal = failedTotal + 1;
        continue;
      }
      mkdirSync(dirname(binding.skillFile), { recursive: true });
      copyFileSync(skillSrc, binding.skillFile);
      deps.out("已安装技能：" + binding.skillFile);
      const report = installSchedules(binding.adapters, scheduleSpecs(cfg.schedule, binding.skillFile));
      deps.out("宿主 " + report.host + " 已装任务：" + (report.ensured.length === 0 ? "无" : report.ensured.join(",")));
      if (report.failed.length > 0) {
        deps.err("宿主 " + report.host + " 安装失败的任务：" + report.failed.join(","));
        deps.err("多半是宿主命令行不可用（没装、不在 PATH、或报错）—— 这些任务现在不会跑");
        failedTotal = failedTotal + report.failed.length;
      }
    }
    // 一条都不静默吞掉：装了 0 个任务也算失败。
    return failedTotal === 0 ? 0 : 1;
  }

  // status：打印数据目录、配置文件与最近的运行台账（最多 10 条）
  if (parsed.name === "status") {
    deps.out("数据目录：" + deps.dataDir);
    deps.out("配置文件：" + configPath(deps.dataDir));
    deps.out("最近动作（最多 10 条）：");
    const runs = readRuns(deps.dataDir, 10);
    // 台账一条都没有时也要占一行，不留一个空标题。
    if (runs.length === 0) {
      deps.out("  （无记录）");
    }
    for (const run of runs) {
      // wishId 为 null 表示这条动作不挂在具体某条需求上，用 - 占位；
      // detail 缺席时整段不输出，免得留一段多余的尾随空白。
      const wishId = run.wishId === null ? "-" : run.wishId;
      const detail = run.detail === undefined ? "" : "  " + run.detail;
      deps.out("  " + run.ts + "  " + run.event + "  " + wishId + detail);
    }
    return 0;
  }

  // pool：把池子里「还能动」的条目按 进行中 → 优先级 → 提出时间 打印出来。
  // 巡检每轮靠它决定接着做哪条：池子在飞书表里，agent 不该自己去读二维行。
  if (parsed.name === "pool") {
    const cfg = loadConfig(deps.dataDir);
    const feishu = cfg.feishu;
    if (feishu === undefined) {
      deps.err("配置里没有 feishu 段，读不到需求池：" + configPath(deps.dataDir));
      return 1;
    }
    const pulled = pullWishes(larkContextOf(feishu), feishu.baseToken, feishu.tableId, deps.now(), 100);
    if (!pulled.ok) {
      deps.err("读取需求池失败：" + pulled.error);
      return 1;
    }
    // 默认只看三个「还能动」的状态；--state 可以换成任意逗号分隔的状态集合
    const wanted = (parsed.state === undefined ? "进行中,已排期,受阻" : parsed.state).split(",").map((s) => s.trim()).filter((s) => s !== "");
    const priorityOrder = ["紧急", "高", "普通", "低"];
    const items: { line: string; live: number; rank: number; createdAt: string; updatedAt: string }[] = [];
    for (const row of pulled.rows) {
      const wish = row.wish;
      if (wanted.indexOf(wish.state) < 0) continue;
      const rankAt = priorityOrder.indexOf(wish.priority);
      const requester = wish.requesterName === undefined ? (wish.requester === undefined ? "" : wish.requester) : wish.requesterName;
      // 打需求ID（update 按这一列反查），不是飞书 recordId —— 两者长得像，弄混就会 update 到不存在的行
      const demandId = row.fields[FEISHU_FIELDS.demandId];
      const printedId = demandId === undefined || demandId === "" ? row.recordId : demandId;
      // 需求方 open_id 一起打出来：干活载体做完要直接通知需求方本人，不能每次都落到王冠身上
      const openId = row.fields[FEISHU_FIELDS.requesterOpenId];
      items.push({
        // 进行中排最前：那是上一轮没做完的，接着做，不要重新开工
        live: wish.state === "进行中" ? 0 : 1,
        rank: rankAt < 0 ? priorityOrder.length : rankAt,
        createdAt: wish.createdAt,
        updatedAt: wish.updatedAt,
        line: [printedId, wish.state, wish.priority, wish.createdAt, wish.updatedAt, requester, openId === undefined ? "" : openId, wish.title].join(" | "),
      });
    }
    // 排序：进行中优先 → 优先级 → 最近更新的在前（刚做过的那条自然排第一，不会被两周前的陈年进行中挡住）→ 提出早的在前
    items.sort((a, b) => {
      if (a.live !== b.live) return a.live - b.live;
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
      return a.createdAt < b.createdAt ? -1 : 1;
    });
    if (items.length === 0) {
      deps.out("池子里没有「" + wanted.join("/") + "」的条目");
      return 0;
    }
    for (const item of items) deps.out(item.line);
    return 0;
  }

  // tick：跑一次巡检；报告缺失或失败都算失败
  if (parsed.name === "tick") {
    const cfg = loadConfig(deps.dataDir);
    const result = runPipeline(cfg, deps.now(), parsed.dryRun);
    if (!result.ok) {
      deps.err("巡检失败：" + (result.error ?? "未知错误"));
      return 1;
    }
    const report = result.report;
    if (report === undefined) {
      deps.err("巡检失败：没有拿到报告");
      return 1;
    }
    deps.out("拉取：" + report.pulled);
    deps.out("关闭：" + (report.closed.length === 0 ? "无" : report.closed.join(",")));
    deps.out("待判断：" + report.judgment.length);
    for (const note of report.notes) {
      deps.out("说明：" + note);
    }
    for (const message of report.errors) {
      deps.err("错误：" + message);
    }
    return report.ok ? 0 : 1;
  }

  // upgrade：本地不再有 schema，没有迁移可跑；数据目录照旧保持存在。
  ensureDataDir(deps.dataDir);
  deps.out("本地无 schema，无迁移可跑（需求数据在飞书表里）");
  return 0;
}

// 直接执行守卫：仅在以本文件为入口时运行 main。
// npm 装出来的 .bin/wishing-well 是符号链接，argv[1] 拿到的是链接路径而 import.meta.url 是已解析的真实路径，
// 所以必须比 realpath——直接比字符串会让命令行静默地什么都不做（实测：装完敲 status 无输出且返回 0）。
const entry = process.argv[1];
if (entry !== undefined && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2), { out: (l: string): void => { console.log(l); }, err: (l: string): void => { console.error(l); }, now: (): string => new Date().toISOString(), dataDir: resolveDataDir() }));
}
