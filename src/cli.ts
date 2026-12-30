#!/usr/bin/env node
// src/cli.ts —— 命令行入口（薄壳）：解析参数、拼装依赖、转调已有模块
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfig, loadConfig, saveConfig } from "./config.ts";
import type { WellConfig } from "./config.ts";
import { configPath, ensureDataDir, resolveDataDir } from "./store/paths.ts";
import { appendOutbound, appendRun, readOutbound, readOutboundEntries, readRuns, recentAskChats, rejectedMessageIds } from "./log.ts";
import { ASK_COOLDOWN_HOURS } from "./domain/rules.ts";
import { changedColumns, larkContextOf, runPipeline } from "./pipeline.ts";
import { collectCandidates, dropKnown, sweepMinutes, WATCH_DEFAULTS, windowOf, wishIdOfMessage } from "./channels/feishu/watch.ts";
import { deliveryReply, probeDelivery } from "./channels/feishu/delivered.ts";
import { argsMessagesReply, argsMessagesSend, parseSendResult } from "./channels/feishu/notify.ts";
import { classifySendFailure, ownerAlertMarkdown } from "./channels/feishu/send-guard.ts";
import { runLark } from "./channels/feishu/client.ts";
import { extractWishId, recordAcceptanceNotified } from "./channels/feishu/acceptance-notified.ts";
import type { OurIdentity } from "./channels/feishu/identity.ts";
import { checkClaim, claimsDir, DEFAULT_PENDING_MINUTES, DEFAULT_STALE_MINUTES, markClaimDone, writeClaim } from "./store/claims.ts";
import { applyBackfill, clearPendingSince, markPendingSince, readPendingSince } from "./store/collect-backfill.ts";
import { pullWishes } from "./channels/feishu/pull.ts";
import { createWishes, updateColumns } from "./channels/feishu/push.ts";
import { FEISHU_FIELDS } from "./channels/feishu/field-map.ts";
import type { Priority, Wish, WishState } from "./types.ts";
import type { WatchWindow } from "./channels/feishu/watch.ts";
import { bindHosts } from "./hosts/registry.ts";
import { installSchedules, loopPrompt, renderPrompt, scheduleSpecs, workerPrompt } from "./install.ts";
import type { PromptContext } from "./install.ts";
import { planUpdate } from "./domain/update-plan.ts";
import { countsAsProgress, isOutcome, outcomeForState, stateForOutcome } from "./domain/outcome.ts";
import { authorityOf, classOf } from "./domain/task-class.ts";
import { LIMITS, hoursBetween, progressAnchorIso } from "./domain/rules.ts";
import { appendObservation, hydrateProgress, lastObservationOf, lastProgressAtOf, readObservations } from "./rsi/observations.ts";
import type { Observation } from "./rsi/observations.ts";
import { reflect } from "./rsi/metrics.ts";
import { appendRule, readPlaybook, recordMutation, rollbackPlaybook } from "./rsi/playbook.ts";

export interface ParsedCommand {
  name: "help" | "init" | "install" | "status" | "tick" | "collect" | "admit" | "ask" | "reject" | "update" | "pool" | "delivered" | "claim" | "send" | "loop-prompt" | "worker-prompt" | "upgrade" | "report" | "reflect" | "playbook";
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
  // ask 的入参：问的是哪个会话（oc_…）；admit 也用它记录「需求来自哪个会话」
  chatId?: string;
  // admit 的入参：来源会话类型（p2p / group）。决定回执发哪里 —— 群里的需求必须回群里，
  // 用 --as user 私聊发会在 owner 自己的会话里留下他没打过的字（2026-12-15 串台事故）。
  chatMode?: string;
  // claim 的入参：子动作（claim/check/done）+ 认领人 + 备注 + 凭证
  claimAction?: string;
  owner?: string;
  ref?: string;
  // reject 的可选理由：只写进台账 detail，方便回看当初为什么判否
  note?: string;
  // update 的入参：wishId 必填，其余至少给一个
  wishId?: string;
  state?: string;
  reply?: string;
  acceptanceNote?: string;
  // admit 的标签（逗号分隔）：任务类别 k:a/b/c/d 走这一列，不新增表列
  tags?: string;
  // admit 的「已交付核对」开关：默认开（这是 2026-12-02 那个 bug 的根治点），
  // 只有明确知道不要核对时才传 --skip-delivery-probe
  skipDeliveryProbe?: boolean;
  // send 的入参：发给谁（--user-id 或 --chat-id 二选一）+ 正文
  userId?: string;
  markdown?: string;
  // send 的入参：群内引用回复（飞书不传会 400 invalid open_message_id）
  replyTo?: string;
  // RSI：report 报一条需求的执行结果；playbook 改一条经验；reflect 的统计窗口
  outcome?: string;
  evidence?: string;
  needs?: string;
  taskClass?: string;
  text?: string;
  rollback?: string;
  tier?: string;
  kind?: string;
  baseline?: string;
  expected?: string;
  windowHours?: string;
  windowRuns?: string;
  show?: boolean;
  pick?: boolean;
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

// 写台账时把列值压成一小段：只记「列名」等于事后无法回答「什么时候进的待验收」，
// 只记全文又会让一行变成几千字节、扫不动。40 字符是扫读与留证之间的折中。
function shortValue(value: string | undefined): string {
  const text = (value === undefined ? "" : value).replace(/\n/g, " ").trim();
  return text.length > 40 ? text.slice(0, 40) + "…" : text;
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
    chatMode?: string;
    note?: string;
    wishId?: string;
    state?: string;
    reply?: string;
    acceptanceNote?: string;
    tags?: string;
    skipDeliveryProbe?: boolean;
    claimAction?: string;
    owner?: string;
    ref?: string;
    // send 的入参：收件人（--user-id 或 --chat-id 二选一）+ 正文
    userId?: string;
    markdown?: string;
    replyTo?: string;
    // RSI：report 报一条需求的执行结果；playbook 改一条经验；reflect 的统计窗口
    outcome?: string;
    evidence?: string;
    needs?: string;
    taskClass?: string;
    text?: string;
    rollback?: string;
    tier?: string;
    kind?: string;
    baseline?: string;
    expected?: string;
    windowHours?: string;
    windowRuns?: string;
    show?: boolean;
    pick?: boolean;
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
  const chatMode = flagValue(argv, "--chat-mode");
  if (chatMode !== undefined) extra.chatMode = chatMode;
  const note = flagValue(argv, "--note");
  if (note !== undefined) extra.note = note;
  const owner = flagValue(argv, "--owner");
  if (owner !== undefined) extra.owner = owner;
  const ref = flagValue(argv, "--ref");
  if (ref !== undefined) extra.ref = ref;
  const wishId = flagValue(argv, "--wish-id");
  if (wishId !== undefined) extra.wishId = wishId;
  const state = flagValue(argv, "--state");
  if (state !== undefined) extra.state = state;
  const reply = flagValue(argv, "--reply");
  if (reply !== undefined) extra.reply = reply;
  const tags = flagValue(argv, "--tags");
  if (tags !== undefined) extra.tags = tags;
  const acceptanceNote = flagValue(argv, "--acceptance-note");
  if (acceptanceNote !== undefined) extra.acceptanceNote = acceptanceNote;
  const userId = flagValue(argv, "--user-id");
  if (userId !== undefined) extra.userId = userId;
  const markdown = flagValue(argv, "--markdown");
  const replyTo = flagValue(argv, "--reply-to");
  if (markdown !== undefined) extra.markdown = markdown;
  if (replyTo !== undefined) extra.replyTo = replyTo;
  const outcome = flagValue(argv, "--outcome");
  if (outcome !== undefined) extra.outcome = outcome;
  const evidence = flagValue(argv, "--evidence");
  if (evidence !== undefined) extra.evidence = evidence;
  const needs = flagValue(argv, "--needs");
  if (needs !== undefined) extra.needs = needs;
  const taskClass = flagValue(argv, "--class");
  if (taskClass !== undefined) extra.taskClass = taskClass;
  const ruleText = flagValue(argv, "--text");
  if (ruleText !== undefined) extra.text = ruleText;
  const rollback = flagValue(argv, "--rollback");
  if (rollback !== undefined) extra.rollback = rollback;
  const tier = flagValue(argv, "--tier");
  if (tier !== undefined) extra.tier = tier;
  const kind = flagValue(argv, "--kind");
  if (kind !== undefined) extra.kind = kind;
  const baseline = flagValue(argv, "--baseline");
  if (baseline !== undefined) extra.baseline = baseline;
  const expected = flagValue(argv, "--expected");
  if (expected !== undefined) extra.expected = expected;
  const windowHours = flagValue(argv, "--window-hours");
  if (windowHours !== undefined) extra.windowHours = windowHours;
  const windowRuns = flagValue(argv, "--window-runs");
  if (windowRuns !== undefined) extra.windowRuns = windowRuns;
  if (argv.indexOf("--show") >= 0) extra.show = true;
  if (argv.indexOf("--pick") >= 0) extra.pick = true;
  const skipDeliveryProbe = argv.indexOf("--skip-delivery-probe") >= 0;
  if (skipDeliveryProbe) extra.skipDeliveryProbe = true;
  if (first === "claim") {
    // 用法：wishing-well claim <claim|check|done|list> <wishId> [--owner x] [--note y] [--ref z]
    // 动作是第一个非 flag 参数；wishId 是第二个。它们不是 --flag 形式，所以在解析 argv 时单独取。
    const positional = argv.filter((a, i) => i > 0 && !a.startsWith("-") && argv[i - 1] !== "--owner" && argv[i - 1] !== "--note" && argv[i - 1] !== "--ref");
    extra.claimAction = positional[0];
    if (positional[1] !== undefined && extra.wishId === undefined) extra.wishId = positional[1];
    return { name: "claim", dryRun: dryRun, ...extra };
  }
  if (first === "init" || first === "install" || first === "status" || first === "tick" || first === "collect" || first === "admit" || first === "ask" || first === "reject" || first === "update" || first === "pool" || first === "delivered" || first === "claim" || first === "send" || first === "loop-prompt" || first === "worker-prompt" || first === "upgrade" || first === "report" || first === "reflect" || first === "playbook") {
    return { name: first, dryRun: dryRun, ...extra };
  }
  if (first === undefined || first.startsWith("-") || first === "help") {
    return { name: "help", dryRun: dryRun, ...extra };
  }
  return { name: "help", dryRun: dryRun, ...extra, unknown: first };
}


// 「我们是谁」—— 配置里的两个 id 合成一份判据入参。留空的语义由 identity.ts 解释：
// selfAppId 空 = 旧配置放行任意 app；selfOpenId 空 = 只能靠台账认 user 身份的消息。
export function ourIdentityOf(cfg: WellConfig): OurIdentity {
  return { selfAppId: cfg.feishu?.selfAppId ?? "", selfOpenId: cfg.feishu?.selfOpenId ?? "" };
}

// 从配置构造 prompt 上下文：身份、owner open_id、认领命令、发消息命令。
// 这里是「本机专属值」唯一的注入点 —— prompt 正文只写占位符，真实值全从这个函数来。
export function promptContextOf(cfg: WellConfig, dataDir: string): PromptContext {
  const launcher = join(dataDir, "bin", "wishing-well");
  // 发送命令一律指向启动器自己的 send 子命令，**不再**直接给 lark-cli 命令行：
  // --as user 发出去的消息在飞书里与 owner 亲手打的字完全无法区分，唯一能认出来的是发件台账，
  // 而只有 wishing-well send 会写台账。prompt 里若还留着 lark-cli im +messages-send，
  // agent 照着敲就会绕开台账 —— 三次「把自己的通知当成别人提的需求」的事故都是这条路。
  const sendPrefix = launcher + " send";
  return {
    personaName: cfg.persona.name,
    ownerName: cfg.persona.ownerName,
    ownerOpenId: cfg.persona.ownerOpenId ?? "<owner-open-id>",
    claimCommand: launcher + " claim",
    larkSend: sendPrefix,
  };
}

// reflect 需要一批 Wish，但不该把类型名重复写进分支里：从拉取结果推导即可。
type PulledWishList = Awaited<ReturnType<typeof pullWishes>>["rows"][number]["wish"][];

export interface CliDeps {
  out(line: string): void;
  err(line: string): void;
  now(): string;
  dataDir: string;
}

// 许愿池启动器：一个与 node 版本无关的 sh 脚本。
//
// 为什么需要它（2026-12-01 线上事故）：cron 里曾经直接写死 `node 的绝对路径 + cli.js`，
// 机器从 v24.18.0 升到 v24.22.2 之后，那条任务每次执行都找不到 node —— 静默失败，没人知道。
// 启动器把「用哪个 node」变成运行时查：$WW_NODE 优先，其次 PATH 上的 node，最后退回 nvm current。
// 它只负责 exec 真正的 cli.js，不含任何业务逻辑；install 每次重写一次，内容完全确定。
export function launcherScript(cliPath: string): string {
  // 单引号包裹路径：路径里出现空格/特殊字符也不会被 shell 拆开；单引号内的单引号用 '"'"' 转义。
  const quoted = cliPath.replace(/'/g, "'\"'\"'");
  return [
    "#!/bin/sh",
    "# 许愿池启动器（由 install 生成，勿手改）——与 node 版本无关。",
    "set -eu",
    'CLI=\'' + quoted + '\'',
    'NODE="${WW_NODE:-}"',
    'if [ -z "$NODE" ]; then NODE="$(command -v node || true)"; fi',
    'if [ -z "$NODE" ] && [ -s "$HOME/.nvm/nvm.sh" ]; then',
    '  . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1 || true',
    '  NODE="$(command -v node || true)"',
    'fi',
    'if [ -z "$NODE" ]; then',
    '  echo "wishing-well: 找不到 node（WW_NODE 未设，PATH 与 nvm 里都没有）" >&2',
    '  exit 127',
    'fi',
    'exec "$NODE" "$CLI" "$@"',
    "",
  ].join("\n");
}

// 把启动器写到 dataDir/bin/wishing-well 并给执行位。目录不存在就现建。
export function writeLauncher(launcherPath: string, cliPath: string): void {
  mkdirSync(dirname(launcherPath), { recursive: true });
  writeFileSync(launcherPath, launcherScript(cliPath), { encoding: "utf8", mode: 0o755 });
  chmodSync(launcherPath, 0o755);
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
    deps.out("  admit    把一条聊天消息录入需求池（自动核对是否已交付：已交付则落「待验收」并落认领，不落「已排期」）");
    deps.out("  ask      记录一次「已向该会话发出意图询问」，供 collect 打冷却标记（不联网）");
    deps.out("  report   报一条需求的执行结果（progress/waiting/ready/blocked/failed/dropped），夜间复盘只认这本账");
    deps.out("  reflect  打印确定性度量报告（零 LLM）：轮次 p50/p95/max、判否比、退避与待验收清单");
    deps.out("  playbook 查看 / 追加 / 回滚某类任务的经验（--class a|b|c|d；--show 不带 --class 看全部四类；只追加，写前自动备份）");
    deps.out("           pool --pick 只输出本轮该做的那一条（自动跳过 2 小时无进展的退避行）");
    deps.out("  reject   记一条「这条判过了、不是需求」，供 collect 打否决缓存（不联网、不发消息）");
    deps.out("  update   改一行需求的部分列（开工改「进行中」、完事写回复改「待验收」、撤回改「已关闭」）");
    deps.out("  pool         列出池子里还能动的条目（默认 进行中/已排期/受阻），巡检开工前先看它");
    deps.out("  claim        认领闸门：claim check|claim|done|list <wishId>（防同一件事做两遍；check 退出码 3 = 别人在干）");
    deps.out("  delivered    只读核对：这条消息之后我们是不是已经在某个会话里交付过了（跨会话，含同一人所在的其他会话）");
    deps.out("  send         以 owner 身份发一条飞书单聊/群消息，并登记发件台账（agent 发消息一律走它，别直接调 lark-cli）");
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
    deps.out("  --requester-open-id <ou_…>  update 可选：补写「需求方open_id」（表单行没有它，验收通知就发不出去）；delivered 用作「需求方所在会话」的检索依据");
    deps.out("  --tags <k:a|k:b|k:c|k:d>  admit 可选：任务类别，决定夜间 RSI 能不能自动改这类任务的经验");
    deps.out("  --outcome <六态>      report 必填：progress/waiting/ready/blocked/failed/dropped");
    deps.out("  --evidence <证据>     report/playbook：文件路径、链接或查询 id；ready 不带它会被记为 unverified");
    deps.out("  --needs <person|data|ci>  report 可选：在等谁");
    deps.out("  --skip-delivery-probe  admit 跳过「是否已交付」核对（默认必查；只在你确知不要核对时用）");
    deps.out("  --chat-id <oc_…>     admit：需求来自哪个会话。给了它才会读在场标记判断要不要掐回执");
    deps.out("  --chat-mode <p2p|group>  admit：来源会话类型。group 的回执必须发回群里（--chat-id + --reply-to），");
    deps.out("                       绝不许 --user-id 私聊发 —— 那会在 owner 与需求方的两人单聊里凭空留字");
    deps.out("  --reply-to <om_…>    send 可选：群内引用回复（内部改走 lark-cli im +messages-reply --message-id；+messages-send 没有 --reply-to 这个 flag）");
    deps.out("  --wish-id <WW-…>     send 可选：验收通知带上它，发送成功后回写该行「验收通知时间」（正文里恰好一个 WW-… 时可省）");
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
    } else {
      // 上一轮（或上几轮）会话目录拉失败时，窗口左端会被这一轮的「现在往前 90 分钟」甩掉。
      // 把左端拉回失败那一刻，恢复后的第一轮就把缺口补上（WW-E53CAAED）。
      const pending = readPendingSince(cfg.dataDir);
      const backfilled = applyBackfill(window.startIso, pending, window.endIso);
      if (backfilled !== window.startIso) {
        window = { startIso: backfilled, endIso: window.endIso };
      }
    }
    const result = collectCandidates(
      larkContextOf(cfg.feishu),
      window,
      // 身份与发件台账成对传入：判断「是不是我们发的」只需要这两样，规则在 identity.ts 里只有一套。
      // 台账缺了会退化成「只认 app 身份 + 固定话术」，那是漏判的来源，所以必须真读一遍。
      ourIdentityOf(cfg),
      readOutbound(cfg.dataDir),
      WATCH_DEFAULTS,
      Date.parse(now),
      cfg.persona.summonKeywords,
      // 发件台账的完整记录：判断层要回答「这个会话里我们上一条消息是几分钟前发的」，
      // 只给 id 集合答不了这个问题（2026-12-14 WW-AA947FDE 漏判的直接原因）。
      readOutboundEntries(cfg.dataDir).map((e) => ({ chatId: e.chatId, ts: e.ts, messageId: e.messageId })),
    );
    if (!result.ok) {
      // 记下「从这一刻起还没补上」：本轮扫不到任何会话，下一轮要把左端拉回到这里。
      markPendingSince(cfg.dataDir, window.startIso);
      appendRun(cfg.dataDir, { ts: now, event: "collect.error", wishId: null, detail: result.error ?? "拉取聊天消息失败" });
      deps.err("拉取聊天消息失败：" + (result.error ?? "未知错误"));
      return 1;
    }
    // 去重必须先读表：本地不存状态，判断「这条是不是已经入池」的唯一依据就是 Base 里已有的需求 id。
    // 读不到表就宁可本轮不输出候选 —— 在不确定的时候默默输出一遍，等于让 agent 重复建单。
    const pulled = pullWishes(larkContextOf(cfg.feishu), cfg.feishu.baseToken, cfg.feishu.tableId, now, 100);
    if (!pulled.ok) {
      const message = pulled.error ?? "拉取需求失败";
      markPendingSince(cfg.dataDir, window.startIso);
      appendRun(cfg.dataDir, { ts: now, event: "collect.error", wishId: null, detail: message });
      deps.err("拉取已有需求失败，本轮不去重、也不输出候选：" + message);
      return 1;
    }
    // 半张表比「失败」更危险：失败会被看见，半张表不会 —— 去重半盲会让同一条消息重复建单。
    if (pulled.truncated === true) {
      const message = "需求表超过分页上限，只读回前一部分：去重会半盲，本轮不输出候选";
      markPendingSince(cfg.dataDir, window.startIso);
      appendRun(cfg.dataDir, { ts: now, event: "collect.error", wishId: null, detail: message });
      deps.err(message);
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
    // position 只是 delivered 核对内部用的序号，不进候选输出：判断层的字段契约（顺序）已经被测试钉死，
    // 往里塞字段会让下游解析静默错位，而判断层也根本不需要它。
    const messages = notRejected.map(({ position, ...rest }) => ({
      wishId: wishIdOfMessage(rest.messageId),
      ...rest,
      askedRecently: askedChats.has(rest.chatId),
      askedAt: askedChats.get(rest.chatId) ?? null,
    }));
    // 这一轮真扫到了（会话目录拉到了、表也读到了）：上一轮的缺口就算补上了，清掉待补标记。
    const backfillPending = readPendingSince(cfg.dataDir);
    if (backfillPending !== undefined) clearPendingSince(cfg.dataDir);
    appendRun(cfg.dataDir, {
      ts: now,
      event: "collect.done",
      wishId: null,
      detail:
        "窗口 " + window.startIso + " ~ " + window.endIso +
        "，扫 " + String(result.scannedChats) + "/" + String(result.totalChats) + " 个会话（失败 " + String(result.failedChats) + "）" +
        "，会话目录尝试 " + String(result.chatListAttempts) + " 次" +
        (backfillPending !== undefined ? "（回补 " + backfillPending + "）" : "") +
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
    if (pulled.truncated === true) {
      const message = "需求表超过分页上限，只读回前一部分：查重会半盲，本轮不建单";
      appendRun(cfg.dataDir, { ts: now, event: "admit.error", wishId: wishId, detail: message });
      deps.err(message);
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
    // 硬闸门：需求方不能是 owner 本人。
    // owner 不会用许愿池给自己派活 —— 他的消息要么是验收意见、要么是让**别人**去做。
    // 判错的代价是建出一行没人认领的假需求，所以这里宁可拒收，也不让它在池子里躺着。
    // 空 open_id 不拦（老行/表单行可能没有），只拦「明确等于 selfOpenId」的。
    const selfOpenId = cfg.feishu?.selfOpenId ?? "";
    if (selfOpenId !== "" && parsed.requesterOpenId === selfOpenId) {
      deps.err(
        "拒绝入池：--requester-open-id 就是 owner 本人（" + selfOpenId + "）。" +
          cfg.persona.ownerName + "不会给自己派活，请回头核对 senderIsOwner / chatMode 再判。",
      );
      appendRun(cfg.dataDir, {
        ts: now,
        event: "admit.rejected",
        wishId: wishId,
        detail: "requester 是 owner 本人，拒绝建单",
      });
      return 2;
    }
    // 任务类别（k:a/b/c/d）在入池时就定下来：分类决定「能不能自动改经验」，
    // 若等到夜里才猜，就等于让模型自己给自己发许可。
    const parsedTags: string[] = [];
    if (parsed.tags !== undefined) {
      for (const piece of parsed.tags.split(",")) {
        const trimmed = piece.trim();
        if (trimmed !== "") parsedTags.push(trimmed);
      }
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
      tags: parsedTags,
      submitVia: "Agent直写",
      createdAt: now,
      updatedAt: now,
    };
    if (parsed.detail !== undefined) wish.detail = parsed.detail;
    // 把源消息 id 钉进「说明」：干活载体之后可以拿它再跑一次 delivered 核对（它拿不到别的地方的 message_id）。
    // 这不是可选装饰 —— 没有它，「已排期」之后才发生的交付就永远对不上号。
    const sourceTag = "message_id:" + parsed.messageId;
    // 把来源会话钉进「说明」：回执/交付必须回到那个会话，不能靠模型记。
    // 2026-12-15 事故：群里的需求（oc_…）回执被按 open_id 私聊发出，
    // 落到 owner 与需求方的两人单聊里 —— owner 眼里就是「凭空多了一条我没打过的字」。
    const originTag = "origin:" + (parsed.chatMode ?? "?") + ":" + (parsed.chatId ?? "?");
    if (wish.detail === undefined) {
      wish.detail = sourceTag;
    } else if (wish.detail.indexOf(sourceTag) < 0) {
      wish.detail = wish.detail + "｜" + sourceTag;
    }
    if (wish.detail.indexOf(originTag) < 0) {
      wish.detail = wish.detail + "｜" + originTag;
    }
    if (parsed.requester !== undefined) wish.requesterName = parsed.requester;
    if (parsed.requesterOpenId !== undefined) wish.requester = parsed.requesterOpenId;

    // ── 在场闸门：回执要不要发（2026-12-15 串台事故） ──
    // 群里 @ 我们的需求，交互会话往往**当场就已经在做了**。这时再发「已收到，已排期」，
    // 就是同一件事说两遍 —— 而且回执还常发错地方（群里的事私聊回，落进 owner 与需求方
    // 的两人单聊，owner 眼里就是「凭空多出一条我没打过的字」）。
    // 建单本身要照做（看板得有这条），只掐掉回执：输出 suppressReceipt，调用方据此不发 4a。
    // 判据不靠模型记 —— ww-presence hook 在消息一到就落了 pending 标记，这里读它。
    let suppressReceipt: { reason: string } | undefined;
    if (parsed.chatId !== undefined && parsed.chatId !== "") {
      const verdict = checkClaim(deps.dataDir, wishId, {
        staleMinutes: DEFAULT_STALE_MINUTES,
        pendingMinutes: DEFAULT_PENDING_MINUTES,
        nowSeconds: Math.floor(Date.parse(now) / 1000),
      });
      if (verdict.state === "BUSY" && verdict.detail.indexOf("交互会话在场") >= 0) {
        suppressReceipt = {
          reason: "交互会话已在该会话开工（在场标记新鲜），回执与内部通知都不发，避免同一件事说两遍",
        };
      }
    }

    // ── 已交付闸门（同一类错被第三次指出后加的硬闸门） ──
    // 需求方在单聊/群里提的事，我们可能已经在**另一个会话**里做完了。这时如果还落「已排期」，
    // 两件事同时发生：给他发一条「已收到，已排期」（活都做完了还在说排期，自相矛盾），
    // 干活载体下一跳又把同一件事重做一遍。
    // 之前把这个判断写在 prompt 里（第 3.5 步），只查「提问那个会话」—— 跨会话交付必然查不到。
    // 所以判定改成代码：按关键词跨会话找我们自己在他之后发的实质交付，命中就落「待验收」并落认领。
    // 核对读失败不拦建单（admit 的职责是记账，不是替人判断），但要在输出与台账里说清楚。
    let deliveryNote: { reply: string; claimPath: string } | undefined;
    let deliveryError: string | undefined;
    if (parsed.skipDeliveryProbe !== true) {
      const probe = probeDelivery(
        ctx,
        parsed.messageId,
        parsed.requesterOpenId ?? "",
        now,
        undefined,
        ourIdentityOf(cfg),
        readOutbound(cfg.dataDir),
      );
      if (!probe.ok) {
        deliveryError = probe.error ?? "交付核对失败";
      } else if (probe.hit !== undefined) {
        const hit = probe.hit;
        wish.state = "待验收";
        wish.agentReply = deliveryReply(hit);
        // dry-run 不落任何本地状态（与「不写表、不发通知」同一条规矩）
        if (parsed.dryRun) {
          deliveryNote = { reply: wish.agentReply, claimPath: "(dry-run 未写)" };
        } else {
          const path = writeClaim(deps.dataDir, {
            wishId: wishId,
            owner: "交互会话(已交付)",
            note: "DONE 已交付（" + (hit.chatName === "" ? hit.chatId : hit.chatName) + " " + hit.createTime + "），勿重复",
            ref: hit.messageId,
            ts: Math.floor(Date.parse(now) / 1000),
          });
          deliveryNote = { reply: wish.agentReply, claimPath: path };
        }
        if (!parsed.dryRun) {
          appendRun(deps.dataDir, {
            ts: now,
            event: "admit.delivered",
            wishId: wishId,
            detail: "命中已交付（" + hit.via + "）：" + hit.chatId + " " + hit.createTime + " " + hit.messageId,
          });
        }
      } else if (probe.tokens.length === 0) {
        // 抽不出关键词 ≠ 一定没交付：兜底扫描可能已经看到「之后我们发过东西」。
        // 但那只是线索（同会话里别的需求的交付长得一样），不能自动判「已交付」——
        // 所以仍然报「未核对成」，同时把线索摊出来让人一眼看到。
        deliveryError = "原消息里没有可检索的关键词，未能机械核对是否已交付";
        if (probe.hints !== undefined && probe.hints.length > 0) {
          const first = probe.hints[0];
          if (first !== undefined) {
            const where = first.chatName === "" ? first.chatId : first.chatName;
            deliveryError += "；但之后我们在「" + where + "」" + first.createTime + " 等 " +
              String(probe.hints.length) + " 处发过消息，可能是同一件事，入池前请人工确认";
          }
        }
      } else if (probe.scope === "same-chat-only") {
        // 没给需求方 open_id 就只能看提问那个会话 —— 跨会话交付会漏。不能当成「核对过了」
        deliveryError = "没给 --requester-open-id，只能核对提问会话，跨会话交付会漏（建议补上需求方 open_id 再跑一次）";
      } else if (probe.partial === true) {
        deliveryError = "交付核对不完整（部分接口失败）：" + (probe.partialError ?? "未知错误");
      }
    }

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
    // 输出必须带 state 与 delivered：调用方据此决定发不发回执，而不是自己再猜一遍
    deps.out(JSON.stringify({
      wishId: wishId,
      created: true,
      state: wish.state,
      delivered: deliveryNote !== undefined,
      ...(deliveryNote === undefined ? {} : { deliveryReply: deliveryNote.reply, claim: deliveryNote.claimPath }),
      ...(deliveryError === undefined ? {} : { deliveryCheckError: deliveryError }),
      ...(suppressReceipt === undefined ? {} : { suppressReceipt: true, suppressReason: suppressReceipt.reason }),
      dryRun: created.dryRun,
    }, null, 2));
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
    if (
      state === undefined &&
      parsed.reply === undefined &&
      parsed.acceptanceNote === undefined &&
      parsed.requesterOpenId === undefined
    ) {
      deps.err("update 至少要给 --state / --reply / --acceptance-note / --requester-open-id 之一");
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
    // 两种 id 都认：需求ID（WW-…，聊天口入池的行）与飞书 recordId（rec…，表单直出的老行）。
    // 只认前一种时，表单行永远改不动 —— 它没有 WW- 号，update 一律报「池里没有」，
    // 于是那行只能停在「待判断」直到永远。这不是需求方的问题，是我们没给这条路。
    let recordId = "";
    let original: typeof pulled.rows[number]["wish"] | undefined;
    for (const row of pulled.rows) {
      const demandId = row.fields[FEISHU_FIELDS.demandId];
      if (demandId === wishId || row.recordId === wishId) {
        recordId = row.recordId;
        original = row.wish;
        break;
      }
    }
    if (recordId === "" || original === undefined) {
      deps.err("需求池里没有 " + wishId + "：可能还没入池，先跑 admit");
      return 1;
    }
    // 判定与写入分开：非法迁移（已关闭 → 进行中）与「待验收缺回复」在这里被拒，绝不下发。
    // 此前状态机只在超期收口那一处生效，这里是一行直写 —— README 那句「非法跳转会被拒绝」
    // 在所有真实写路径上其实都不成立，而「撤回」正靠它才不可逆。
    const planned = planUpdate(
      original,
      { state, reply: parsed.reply, acceptanceNote: parsed.acceptanceNote, requesterOpenId: parsed.requesterOpenId },
      now,
    );
    if (!planned.ok || planned.next === undefined) {
      const reason = planned.error ?? "更新被拒绝";
      appendRun(cfg.dataDir, { ts: now, event: "update.rejected", wishId: wishId, detail: reason });
      deps.err("拒绝更新：" + reason);
      return 2;
    }
    // 交互路径落「待验收」不走 wishing-well send --wish-id（群里当场交付后直接 update 落表），
    // 「验收通知时间」于是空着；进入待验收且该列为空时补此刻。
    // 已交付复核命中不补 —— 那条路径压根没发验收通知，补了就是把没发过的通知说成发了
    // （2026-12-29 RSI t3 WW-AE839759）。
    if (state === "待验收" && original.state !== "待验收" && planned.next.acceptanceNotifiedAt === undefined) {
      const reply = parsed.reply === undefined ? "" : parsed.reply;
      const deliveredHit = reply.indexOf("群内已交付") !== -1 || reply.indexOf("已交付复核命中") !== -1;
      if (!deliveredHit) {
        planned.next.acceptanceNotifiedAt = now;
      }
    }
    const columns = changedColumns(original, planned.next);
    if (Object.keys(columns).length === 0) {
      deps.out(JSON.stringify({ wishId: wishId, recordId: recordId, updated: [], noChange: true, dryRun: parsed.dryRun }, null, 2));
      return 0;
    }
    const written = updateColumns(ctx, cfg.feishu.baseToken, cfg.feishu.tableId, recordId, columns, parsed.dryRun);
    if (!written.ok) {
      const message = written.error ?? "未知错误";
      appendRun(cfg.dataDir, { ts: now, event: "update.failed", wishId: wishId, detail: message });
      deps.err("更新需求失败：" + message);
      return 1;
    }
    const updated = Object.keys(columns);
    // 台账记「列=值」：只记列名，事后就回答不了「它什么时候进的待验收」，
    // 而队列时长、验收时长、打回率全都要这一列才能算出来。
    const detail = updated.map((name) => name + "=" + shortValue(columns[name])).join(",");
    appendRun(cfg.dataDir, {
      ts: now,
      event: written.dryRun ? "update.dryrun" : "update.done",
      wishId: wishId,
      detail: detail,
    });
    // 状态一变就落一条进展：事实层不能依赖「记得调 report」。
    // 没有这一步，停滞判定与 pool 退避只能继续看 updatedAt，等于什么都没改。
    if (planned.progress) {
      const progressOutcome = outcomeForState(planned.next.state);
      if (progressOutcome !== undefined) {
        const observation: Observation = { ts: now, wishId: wishId, outcome: progressOutcome, state: planned.next.state };
        const taskClass = classOf(planned.next.tags);
        if (taskClass !== undefined) observation.class = taskClass;
        appendObservation(cfg.dataDir, observation);
      }
    }
    deps.out(JSON.stringify({ wishId: wishId, recordId: recordId, updated: updated, progress: planned.progress, dryRun: written.dryRun }, null, 2));
    return 0;
  }

  // claim：认领闸门（防「同一件事做两遍」）。
  // 分享出去时那个脚本不在包里 —— 闸门失效，重复做活立刻复发。所以搬进 CLI 自带。
  // 退出码与 shell 版一致：check 时 0=可干 3=别人在干（cron/agent 直接看码判断）。
  if (parsed.name === "claim") {
    const action = parsed.claimAction ?? "";
    const wishId = parsed.wishId ?? "";
    if (action === "list") {
      const dir = claimsDir(deps.dataDir);
      if (!existsSync(dir)) {
        deps.out("（还没有任何认领记录）");
        return 0;
      }
      for (const file of readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        const verdict = checkClaim(deps.dataDir, file.slice(0, -5), {
          staleMinutes: DEFAULT_STALE_MINUTES,
          pendingMinutes: DEFAULT_PENDING_MINUTES,
          nowSeconds: Math.floor(Date.parse(deps.now()) / 1000),
        });
        deps.out(verdict.detail);
      }
      return 0;
    }
    if (action !== "claim" && action !== "check" && action !== "done") {
      deps.err("claim 需要子动作：check | claim | done | list（用法：wishing-well claim check <wishId>）");
      return 2;
    }
    if (wishId === "") {
      deps.err("claim 需要 wishId（WW-… 或 rec…）");
      return 2;
    }
    const nowSeconds = Math.floor(Date.parse(deps.now()) / 1000);
    if (action === "check") {
      const verdict = checkClaim(deps.dataDir, wishId, {
        staleMinutes: DEFAULT_STALE_MINUTES,
        pendingMinutes: DEFAULT_PENDING_MINUTES,
        nowSeconds: nowSeconds,
      });
      deps.out(verdict.detail);
      // 3 = BUSY：调用方（agent/cron）看到它就跳过，不写表、不发消息。
      return verdict.state === "BUSY" ? 3 : 0;
    }
    const owner = parsed.owner ?? "unknown";
    const note = parsed.note ?? "";
    const ref = parsed.ref ?? "";
    if (parsed.dryRun) {
      deps.out("[dry-run] 会写认领：" + action + " " + wishId + " owner=" + owner);
      return 0;
    }
    const path = action === "done"
      ? markClaimDone(deps.dataDir, wishId, owner, note)
      : writeClaim(deps.dataDir, { wishId: wishId, owner: owner, note: note, ref: ref, ts: nowSeconds });
    deps.out("ok " + action + " " + wishId + " owner=" + owner + " -> " + path);
    return 0;
  }

  // loop-prompt：打印装到宿主的那段 prompt 原文。人工 /loop 时粘的就是它，避免和 install 装出来的两份漂移。
  if (parsed.name === "loop-prompt") {
    const cfg = loadConfig(deps.dataDir);
    const skillPath = join(cfg.hostOptions.openclaw.skillsDir, "wishing-well", "SKILL.md");
    deps.out(loopPrompt(skillPath, promptContextOf(cfg, deps.dataDir)));
    return 0;
  }

  // worker-prompt：干活载体那一份。和 loop-prompt 一样是同一份原文，install 装的也是它。
  if (parsed.name === "worker-prompt") {
    const cfg = loadConfig(deps.dataDir);
    const skillPath = join(cfg.hostOptions.openclaw.skillsDir, "wishing-well", "SKILL.md");
    deps.out(workerPrompt(skillPath, promptContextOf(cfg, deps.dataDir)));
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
    // 通知目标为空也是硬失败 —— 但只在「没有别的投递渠道」时才算。
    // 为什么加这个条件（2026-12-01）：配了 feishu 段的许愿池，通知全部由载体自己用
    // lark-cli 发给需求方本人（见 SKILL.md §4），宿主那条 openclaw message send 根本用不到。
    // 旧校验只认 hostOptions.openclaw.channel，于是线上这台明明有完整 feishu 配置、
    // 却因为 channel 空着而永远 install 不进去 —— 只能手工 cron edit，漂移就是这么来的。
    const hasFeishuChannel = cfg.feishu !== undefined;
    if (cfg.hosts.includes("openclaw") && cfg.hostOptions.openclaw.channel === "" && !hasFeishuChannel) {
      deps.err("安装失败：既没有 feishu 段，openclaw 的 hostOptions.openclaw.channel 也是空的");
      deps.err("没有通知目标，装上的定时任务跑完也找不到人 —— 请填 feishu.baseToken/tableId，或 hostOptions.openclaw.channel");
      deps.err("配置文件：" + cfgPath);
      return 1;
    }

    // owner 的 open_id 是 4b 内部通知的唯一收件人，也是「owner 本人提的需求不发自回执」的判据。
    // 缺了它，prompt 里会留下 <owner-open-id> 占位符：通知发不出去，且没有任何报错 ——
    // 分享给别人时这是最容易漏、也最难发现的一项，所以在这里硬失败。
    const ownerOpenId = cfg.persona.ownerOpenId ?? "";
    if (ownerOpenId === "" || ownerOpenId.indexOf("ou_") !== 0) {
      deps.err("安装失败：还没有配置 owner 的 open_id（persona.ownerOpenId）");
      deps.err("它是内部通知的收件人，也是「owner 本人提的需求不回执」的判据，缺了通知会静默发不出去");
      deps.err("请先在 config.json 里填 persona.ownerOpenId（形如 ou_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx）");
      deps.err("如果 owner 就是用 lark-cli 登录的这个账号，填成与 feishu.selfOpenId 相同即可");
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

    // 定时任务跑在 isolated 会话里，PATH 里不一定有 wishing-well（实测线上装的是 node <包>/dist/cli.js）。
    // 所以命令必须自带可执行路径。
    //
    // 为什么不能直接写 process.execPath（2026-12-01 的线上事故）：
    // 老任务把 node 的绝对路径钉死在某个具体版本目录下，而机器上的 node 早已升级 ——
    // 那条 cron 从此每次执行都失败，且没有人会收到告警。
    // 根治办法是写一个**与 node 版本无关**的启动器：脚本里用 `command -v node` 现查，
    // 再 exec 真正的 cli.js。node 升级、nvm 切换都不会让它失效。
    // 启动器落在数据目录（业务数据之外，升级替换代码不碰它），install 每次重写一次，幂等。
    const cliPath = fileURLToPath(import.meta.url);
    const launcherPath = join(deps.dataDir, "bin", "wishing-well");
    const cliCommand = launcherPath;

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
        for (const spec of scheduleSpecs(cfg.schedule, skillSrc, cliCommand, cfg.hostOptions.openclaw.deliveryTarget ?? "", promptContextOf(cfg, deps.dataDir))) {
          ids.push(spec.id);
        }
        deps.out("[dry-run] 宿主 " + binding.host + " 将安装的任务：" + ids.join(","));
      }
      return 0;
    }

    // 真装：dry-run 已经提前返回，走到这里就一定真的写盘。cfg 沿用前面校验过的那一份，不再重新读。
    ensureDataDir(deps.dataDir);
    // 落启动器：内容只依赖「cli.js 在哪」，不依赖 node 版本与当前 PATH。
    // 每次 install 重写一次（幂等），保证 cron 里的那一行永远指向一个能跑的东西。
    writeLauncher(launcherPath, cliPath);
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
      // 技能文件与 prompt 共用同一份上下文：SKILL.md 里的「{agent}/{owner}/{claim}」也必须
      // 换成装这套东西的人自己的值，否则读技能的 agent 会照着别人的名字/路径干活。
      writeFileSync(binding.skillFile, renderPrompt(readFileSync(skillSrc, "utf8"), promptContextOf(cfg, deps.dataDir)), "utf8");
      deps.out("已安装技能：" + binding.skillFile);
      // prune=true：连「带 wishing-well: 前缀、但本次没声明」的旧任务一起清掉。
      // 这是「install 是唯一真相」的最后一块：改过名、关掉、或历史上手工建的同前缀任务，
      // 不清就会继续按老 prompt 跑。只删自己的前缀，适配器 list 也只回自己的前缀。
      const report = installSchedules(binding.adapters, scheduleSpecs(cfg.schedule, binding.skillFile, cliCommand, cfg.hostOptions.openclaw.deliveryTarget ?? "", promptContextOf(cfg, deps.dataDir)), { prune: true });
      deps.out("宿主 " + report.host + " 已装任务：" + (report.ensured.length === 0 ? "无" : report.ensured.join(",")));
      if (report.pruned !== undefined && report.pruned.length > 0) {
        deps.out("宿主 " + report.host + " 已清理过期任务：" + report.pruned.join(","));
      }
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

  // delivered：只回答一个问题 ——「这条消息之后，我们是不是已经在某个会话里交付过了？」
  // 监控入池前、干活载体开工前都可以先问一句；它只读不写（不发表、不改表、不落认领）。
  // 输出 ok / hit / tokens；有 hit 就带 via（same-chat / cross-chat）与会话名，方便直接写回复。
  if (parsed.name === "delivered") {
    const cfg = loadConfig(deps.dataDir);
    if (cfg.feishu === undefined) {
      deps.err("配置里没有 feishu 段，读不到消息：" + configPath(deps.dataDir));
      return 1;
    }
    if (parsed.messageId === undefined || parsed.messageId === "") {
      deps.err("delivered 需要 --message-id <om_…>");
      return 2;
    }
    const probe = probeDelivery(
      larkContextOf(cfg.feishu),
      parsed.messageId,
      parsed.requesterOpenId ?? "",
      deps.now(),
      undefined,
      ourIdentityOf(cfg),
      readOutbound(cfg.dataDir),
    );
    if (!probe.ok) {
      appendRun(cfg.dataDir, { ts: deps.now(), event: "delivered.error", wishId: wishIdOfMessage(parsed.messageId), detail: probe.error ?? "核对失败" });
      deps.err("交付核对失败：" + (probe.error ?? "未知错误"));
      return 1;
    }
    appendRun(cfg.dataDir, {
      ts: deps.now(),
      event: "delivered.check",
      wishId: wishIdOfMessage(parsed.messageId),
      detail: probe.hit === undefined ? "未发现交付" : "命中 " + probe.hit.via + " " + probe.hit.chatId + " " + probe.hit.createTime,
    });
    deps.out(JSON.stringify({
      ok: true,
      messageId: parsed.messageId,
      tokens: probe.tokens,
      searchedChats: probe.searchedChats,
      scope: probe.scope,
      ...(probe.partial === true ? { partial: true, partialError: probe.partialError } : {}),
      delivered: probe.hit !== undefined,
      ...(probe.hit === undefined ? {} : { hit: probe.hit, reply: deliveryReply(probe.hit) }),
    }, null, 2));
    return 0;
  }

  // send：agent 发飞书消息的唯一入口 —— 发出去，同时登记发件台账。
  //
  // 为什么必须有这个子命令：agent 在 prompt 里被要求「用 lark-cli im +messages-send --as user 发单聊」，
  // 那条命令绕过了本程序，于是**发出去的消息没人记账**。而 --as user 的消息在飞书里与 owner
  // 亲手打的字完全无法区分，台账一缺，下一轮巡检就会把「我们自己发的验收通知」当成别人提的新需求，
  // 交付核对也会把我们自己发的交付文件判成「不是我们的」。三次事故都是这个形状。
  // 所以 prompt 里的发送命令改成 wishing-well send：发送即登记，绕不过去。
  if (parsed.name === "send") {
    const cfg = loadConfig(deps.dataDir);
    const userId = parsed.userId ?? "";
    const chatId = parsed.chatId ?? "";
    const markdown = parsed.markdown ?? "";
    if (userId === "" && chatId === "") {
      deps.err("send 需要 --user-id <ou_…> 或 --chat-id <oc_…>");
      return 2;
    }
    if (userId !== "" && chatId !== "") {
      deps.err("send 的 --user-id 与 --chat-id 只能给一个");
      return 2;
    }
    if (markdown === "") {
      deps.err("send 需要 --markdown <正文>");
      return 2;
    }
    if (cfg.feishu === undefined) {
      deps.err("配置里没有 feishu 段，发不了消息：" + configPath(deps.dataDir));
      return 1;
    }
    const ctx = larkContextOf(cfg.feishu);
    // 直接用 argsMessagesSend 的同一套参数：身份一律 user（bot 身份发单聊会报 230013）。
    // 群内引用回复走 +messages-reply：+messages-send 根本没有 --reply-to 这个 flag
    //（1.0.93 实测 unknown flag，群内回执必失败）；不引用时仍走 +messages-send。
    const replyTo = parsed.replyTo ?? "";
    const args = userId !== ""
      ? argsMessagesSend(userId, markdown)
      : replyTo !== ""
        ? argsMessagesReply(replyTo, markdown)
        : ["im", "+messages-send", "--as", "user", "--chat-id", chatId, "--markdown", markdown];
    const run = runLark(ctx, args);
    if (!run.ok) {
      const failure = classifySendFailure(run.error ?? "");
      appendRun(cfg.dataDir, { ts: deps.now(), event: "send.error", wishId: null, detail: run.error ?? "发送失败" });
      // WW-14D21888：外部群以 user 身份发消息必被拒（230027 authorization）。
      // 原样重试永远无效（12-25 04:06 连发两次同一个 230027），且需求方一条都收不到。
      // 所以授权类失败不再重试：改发一次 owner 私聊告警（带 wishId / 目标 / 原消息 id）并记账 send.blocked。
      const alertWishId = (parsed.wishId ?? "") !== "" ? (parsed.wishId ?? "") : (extractWishId(markdown) ?? "");
      if (failure.authorization) {
        const ownerOpenId = cfg.persona.ownerOpenId ?? cfg.feishu.selfOpenId ?? "";
        // 群消息（--chat-id）拿不到需求方是谁：告警里必须写清「谁没收到」，
        // 所以带 wishId 时回表查一次这一行的「需求方 / 需求方open_id」。
        // 查不到就写 (未知) —— 告警仍要发出去，不能因为少一个名字把告警吞了。
        let requesterName = "";
        let requesterOpenId = userId;
        if (alertWishId !== "" && cfg.feishu !== undefined) {
          const looked = pullWishes(ctx, cfg.feishu.baseToken, cfg.feishu.tableId, deps.now(), 100);
          if (looked.ok) {
            for (const row of looked.rows) {
              const demandId = row.fields[FEISHU_FIELDS.demandId];
              if (demandId === alertWishId || row.recordId === alertWishId) {
                requesterName = row.wish.requesterName ?? "";
                if (requesterOpenId === "") requesterOpenId = row.wish.requester ?? "";
                break;
              }
            }
          }
        }
        const alertText = ownerAlertMarkdown({
          wishId: alertWishId,
          requester: requesterName,
          requesterOpenId: requesterOpenId,
          chatId: chatId,
          replyTo: replyTo,
          ...(failure.code === undefined ? {} : { code: failure.code }),
          ...(failure.subtype === undefined ? {} : { reason: failure.subtype }),
          excerpt: markdown.length > 120 ? markdown.slice(0, 120) + "…" : markdown,
        });
        let alertSent = false;
        let alertMessageId = "";
        let alertError = "";
        if (ownerOpenId !== "") {
          const alertRun = runLark(ctx, argsMessagesSend(ownerOpenId, alertText));
          if (alertRun.ok) {
            alertSent = true;
            const parsedAlert = parseSendResult(alertRun.stdout);
            alertMessageId = parsedAlert.messageId;
            if (alertMessageId !== "") {
              appendOutbound(cfg.dataDir, {
                ts: deps.now(),
                messageId: alertMessageId,
                chatId: parsedAlert.chatId !== "" ? parsedAlert.chatId : ownerOpenId,
                kind: "notify",
              });
            }
          } else {
            alertError = alertRun.error ?? "告警发送失败";
          }
        } else {
          alertError = "未配置 persona.ownerOpenId，无法发 owner 告警";
        }
        appendRun(cfg.dataDir, {
          ts: deps.now(),
          event: "send.blocked",
          wishId: alertWishId === "" ? null : alertWishId,
          detail:
            "code=" + (failure.code === undefined ? "?" : String(failure.code)) +
            " 目标=" + (chatId !== "" ? chatId : userId) +
            (replyTo !== "" ? " 原消息=" + replyTo : "") +
            " owner告警=" + (alertSent ? "已发 " + (alertMessageId === "" ? "(未取到id)" : alertMessageId) : "失败:" + alertError),
        });
        deps.err("发送被拒（" + (failure.code === undefined ? "authorization" : String(failure.code)) + "）：外部群以 user 身份发消息不可达，已降级为 owner 私聊告警");
        deps.err("不要重试：230027 是授权/租户策略拒绝，重试永远无效；已按一次 owner 告警处理。");
        if (!alertSent) {
          deps.err("owner 告警也没发出去：" + alertError);
        }
        deps.out(JSON.stringify({
          ok: false,
          blocked: true,
          code: failure.code ?? null,
          alertSent: alertSent,
          alertMessageId: alertMessageId,
          wishId: alertWishId,
          retried: false,
          hint: "外部群不可达：不要再重试 send；如需让需求方看到，改发 owner 私聊或请 owner 人工转达",
        }));
        return 1;
      }
      deps.err("发送失败：" + (run.error ?? "未知错误"));
      return 1;
    }
    const sent = parseSendResult(run.stdout);
    // 记不上台账不报错（消息已经发出去了，回滚不了），但要把这件事说出来 —— 静默记账失败
    // 会让下一轮巡检把这条当成别人的消息，那才是真正难查的故障。
    let recorded = false;
    if (sent.messageId !== "") {
      recorded = appendOutbound(cfg.dataDir, {
        ts: deps.now(),
        messageId: sent.messageId,
        chatId: sent.chatId !== "" ? sent.chatId : (chatId !== "" ? chatId : userId),
        kind: "notify",
      });
    }
    appendRun(cfg.dataDir, {
      ts: deps.now(),
      event: "send.ok",
      wishId: null,
      detail: "messageId=" + (sent.messageId === "" ? "(未取到)" : sent.messageId) + " 台账=" + (recorded ? "已登记" : "未登记"),
    });
    if (!recorded) {
      deps.err("警告：消息已发出，但没登记发件台账（没取到 message_id）—— 下一轮巡检可能把它当成别人的消息");
    }
    // 「验收通知时间」列的唯一写入方（2026-12-24 RSI t3 提案 WW-DCE44FBC）。
    // 这一列此前只有读/写映射、没有任何赋值点，3 条待验收行通知已发而列为空。
    // 判据：带 --wish-id（或正文里恰好一个 WW-…）且该行此刻确实是「待验收」才写。
    // 写表失败不回滚已经发出的消息（回滚不了），只记账 + 在输出里说出来。
    const notifyWishId = (parsed.wishId ?? "") !== "" ? (parsed.wishId ?? "") : (extractWishId(markdown) ?? "");
    let acceptanceNotified: { written: boolean; wishId: string; reason?: string; error?: string } = {
      written: false,
      wishId: notifyWishId,
    };
    if (notifyWishId !== "") {
      const marked = recordAcceptanceNotified(
        ctx,
        cfg.feishu.baseToken,
        cfg.feishu.tableId,
        notifyWishId,
        deps.now(),
        parsed.dryRun,
        markdown,
      );
      acceptanceNotified = {
        written: marked.written,
        wishId: notifyWishId,
        ...(marked.reason === undefined ? {} : { reason: marked.reason }),
        ...(marked.error === undefined ? {} : { error: marked.error }),
      };
      appendRun(cfg.dataDir, {
        ts: deps.now(),
        event: marked.ok ? (marked.written ? "notifiedat.done" : "notifiedat.skipped") : "notifiedat.error",
        wishId: notifyWishId,
        detail: marked.error ?? marked.reason ?? "验收通知时间=" + deps.now(),
      });
      if (!marked.ok) {
        deps.err("警告：消息已发出，但「验收通知时间」没写上（" + (marked.error ?? "未知原因") + "）");
      }
    }
    deps.out(JSON.stringify({
      ok: true,
      messageId: sent.messageId,
      chatId: sent.chatId,
      recorded: recorded,
      acceptanceNotified: acceptanceNotified,
    }));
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
    // 默认列出所有「还没收口」的状态，而不是只看三个执行态。
    // 为什么必须含「待判断」：表单提交的行落表时「状态」是空的（飞书不会自动填默认值），
    // feishuToWish 把它归一成「待判断」；只查 进行中/已排期/受阻 的话，这类行永远不出现在池子里，
    // 干活载体也就永远看不见它 —— 2026-12-01 同事丙那条表单需求就是这么被静默搁置的。
    // --state 仍可换成任意逗号分隔的状态集合。
    const wanted = (parsed.state === undefined ? "待判断,待评估,待排期,就绪,已排期,进行中,受阻" : parsed.state).split(",").map((s) => s.trim()).filter((s) => s !== "");
    const priorityOrder = ["紧急", "高", "普通", "低"];
    // 把观察账里的「最近真进展」灌回本轮拉到的需求：停滞与退避都读这个字段，
    // 不灌的话它们只认 updatedAt，而 updatedAt 会被「写一句废话」推着走。
    const nowIso = deps.now();
    hydrateProgress(pulled.rows.map((row) => row.wish), (id) => lastProgressAtOf(deps.dataDir, id));
    const items: { line: string; live: number; rank: number; createdAt: string; updatedAt: string; wishId: string; backoff: boolean }[] = [];
    // 受理前的行（待判断/待评估/待排期）必须排在执行态前面：
    // 一轮只做一条，如果一条高优先级的「已排期」永远压在上面，表单新提的行就永远轮不到 ——
    // 那和「看不见它」是同一个结果。先判、再排、后执行，是新需求最短的落地路径。
    const BEFORE_ACCEPTED = ["待判断", "待评估", "待排期"];
    for (const row of pulled.rows) {
      const wish = row.wish;
      if (wanted.indexOf(wish.state) < 0) continue;
      const rankAt = priorityOrder.indexOf(wish.priority);
      const requester = wish.requesterName === undefined ? (wish.requester === undefined ? "" : wish.requester) : wish.requesterName;
      // 打需求ID（update 按这一列反查），不是飞书 recordId —— 两者长得像，弄混就会 update 到不存在的行
      const demandId = row.fields[FEISHU_FIELDS.demandId];
      // 没有需求ID 的行（表单直出的老行）打 recordId：update 现在两种 id 都认，
      // 所以这一行同样是「可操作的」，不再是一行只能看不能动的死数据。
      const printedId = demandId === undefined || demandId === "" ? row.recordId : demandId;
      // 需求方 open_id 一起打出来：干活载体做完要直接通知需求方本人，不能每次都落到 owner 身上
      const openId = row.fields[FEISHU_FIELDS.requesterOpenId];
      // 退避：进行中的行离上次真进展超过 poolBackoffHours 就不再让干活载体去碰。
      // 这不是限流装饰 —— 线上那条需求一天被写了 202 次、内容从没变过，就是这么来的。
      const idleHours = wish.state === "进行中" ? hoursBetween(progressAnchorIso(wish), nowIso) : Number.NaN;
      const backoff = Number.isFinite(idleHours) && idleHours > LIMITS.poolBackoffHours;
      const idleText = Number.isFinite(idleHours) ? String(Math.round(idleHours * 10) / 10) : "?";
      items.push({
        // 0 = 进行中（上一轮没做完的，接着做，不要重新开工）
        // 1 = 受理前（表单新提的、还没判的，必须抢在别人前面）
        // 2 = 其余可执行态
        live: wish.state === "进行中" ? 0 : BEFORE_ACCEPTED.indexOf(wish.state) >= 0 ? 1 : 2,
        rank: rankAt < 0 ? priorityOrder.length : rankAt,
        createdAt: wish.createdAt,
        updatedAt: wish.updatedAt,
        wishId: printedId,
        backoff: backoff,
        line: [printedId, wish.state, wish.priority, wish.createdAt, wish.updatedAt, requester, openId === undefined ? "" : openId, wish.title].join(" | ") +
          (backoff ? "  [BACKOFF " + idleText + "h 无进展]" : ""),
      });
    }
    // 排序：进行中优先 → 受理前其次 → 优先级 → 最近更新的在前 → 提出早的在前
    items.sort((a, b) => {
      // 退避中的行一律排到最后：它们已经很久没有真进展，排在前面只会让载体继续原地打转。
      if (a.backoff !== b.backoff) return a.backoff ? 1 : -1;
      if (a.live !== b.live) return a.live - b.live;
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
      return a.createdAt < b.createdAt ? -1 : 1;
    });
    // --pick：由代码选出本轮该做的那一条，跳过退避行。
    // 为什么不用 prompt 说「先看有没有 BACKOFF」：那等于把闸门交给 agent 自觉，
    // 而这类闸门历史上已经漏过一次（认领闸门靠 prompt 时被跳过了）。
    if (parsed.pick === true) {
      const first = items.find((item) => !item.backoff);
      deps.out(first === undefined ? "NONE" : first.wishId);
      return 0;
    }
    if (items.length === 0) {
      deps.out("池子里没有「" + wanted.join("/") + "」的条目");
      return 0;
    }
    for (const item of items) deps.out(item.line);
    return 0;
  }

  // report：报一条需求的执行结果（对应 superagent 的 Report）。RSI 的事实层入口。
  // 与 update 的分工：update 说「把这一行改成什么」，report 说「这一轮走到哪」；
  // 两者共用同一套 planUpdate 判定，所以非法迁移在两条路径上口径一致。
  if (parsed.name === "report") {
    const cfg = loadConfig(deps.dataDir);
    if (cfg.feishu === undefined) {
      deps.err("未配置飞书渠道：report 需要按需求ID反查行");
      return 1;
    }
    const wishId = parsed.wishId ?? "";
    if (wishId === "") {
      deps.err("report 缺少 --wish-id");
      return 2;
    }
    const rawOutcome = parsed.outcome ?? "";
    if (!isOutcome(rawOutcome)) {
      deps.err("report 的 --outcome 只能是 progress/waiting/ready/blocked/failed/dropped，收到：" + rawOutcome);
      return 2;
    }
    const now = deps.now();
    const ctx = larkContextOf(cfg.feishu);
    const pulled = pullWishes(ctx, cfg.feishu.baseToken, cfg.feishu.tableId, now, 100);
    if (!pulled.ok) {
      const message = pulled.error ?? "拉取需求失败";
      appendRun(cfg.dataDir, { ts: now, event: "report.error", wishId: wishId, detail: message });
      deps.err("报结果前拉取失败：" + message);
      return 1;
    }
    let recordId = "";
    let original: typeof pulled.rows[number]["wish"] | undefined;
    for (const row of pulled.rows) {
      const demandId = row.fields[FEISHU_FIELDS.demandId];
      if (demandId === wishId || row.recordId === wishId) {
        recordId = row.recordId;
        original = row.wish;
        break;
      }
    }
    if (recordId === "" || original === undefined) {
      deps.err("需求池里没有 " + wishId + "：可能还没入池，先跑 admit");
      return 1;
    }
    const planned = planUpdate(original, { state: stateForOutcome(rawOutcome), reply: parsed.reply }, now);
    if (!planned.ok || planned.next === undefined) {
      const reason = planned.error ?? "更新被拒绝";
      appendRun(cfg.dataDir, { ts: now, event: "report.rejected", wishId: wishId, detail: reason });
      deps.err("拒绝报结果：" + reason);
      return 2;
    }
    const columns = changedColumns(original, planned.next);
    const nothingToWrite = Object.keys(columns).length === 0;
    const last = lastObservationOf(cfg.dataDir, wishId);
    // 重复报同一个 outcome：既不写表，也不追加观察。
    // 这个返回值本身就是「这一轮没有进展」的信号 —— 载体据此退避，而不是继续每 5 分钟碰一次。
    if (nothingToWrite && last !== undefined && last.outcome === rawOutcome) {
      deps.out(JSON.stringify({
        wishId: wishId, recorded: false, reason: "no-change", outcome: rawOutcome,
        noProgress: !countsAsProgress(rawOutcome),
      }, null, 2));
      return 0;
    }
    if (!nothingToWrite) {
      const written = updateColumns(ctx, cfg.feishu.baseToken, cfg.feishu.tableId, recordId, columns, parsed.dryRun);
      if (!written.ok) {
        const message = written.error ?? "未知错误";
        appendRun(cfg.dataDir, { ts: now, event: "report.failed", wishId: wishId, detail: message });
        deps.err("报结果写表失败：" + message);
        return 1;
      }
    }
    const evidence: string[] = [];
    if (parsed.evidence !== undefined) {
      for (const piece of parsed.evidence.split(",")) {
        const trimmed = piece.trim();
        if (trimmed !== "") evidence.push(trimmed);
      }
    }
    const observation: Observation = { ts: now, wishId: wishId, outcome: rawOutcome, state: planned.next.state };
    const taskClass = classOf(planned.next.tags);
    if (taskClass !== undefined) observation.class = taskClass;
    if (evidence.length > 0) observation.evidence = evidence;
    if (parsed.needs !== undefined) observation.needs = parsed.needs;
    if (parsed.reply !== undefined) observation.note = shortValue(parsed.reply);
    if (!parsed.dryRun) appendObservation(cfg.dataDir, observation);
    appendRun(cfg.dataDir, {
      ts: now,
      event: parsed.dryRun ? "report.dryrun" : "report.done",
      wishId: wishId,
      detail: "outcome=" + rawOutcome + (evidence.length === 0 ? "" : " evidence=" + shortValue(evidence.join(";"))),
    });
    // unverified：ready 但没给证据 —— 它不进效果指标（agent 自述「做完了」不算交付）。
    deps.out(JSON.stringify({
      wishId: wishId,
      recorded: !parsed.dryRun,
      outcome: rawOutcome,
      state: planned.next.state,
      unverified: rawOutcome === "ready" && evidence.length === 0,
      authority: authorityOf(taskClass),
      noProgress: !countsAsProgress(rawOutcome),
      dryRun: parsed.dryRun,
    }, null, 2));
    return 0;
  }

  // reflect：确定性度量，零 LLM。给夜间整合提供可复算的数字，模型只负责「该改哪一段」。
  if (parsed.name === "reflect") {
    const cfg = loadConfig(deps.dataDir);
    const now = deps.now();
    const windowHours = parsed.windowHours === undefined ? 24 : Number(parsed.windowHours);
    if (!Number.isFinite(windowHours) || windowHours <= 0) {
      deps.err("--window-hours 必须是正数，收到：" + String(parsed.windowHours));
      return 2;
    }
    const runs = readRuns(cfg.dataDir);
    const observations = readObservations(cfg.dataDir);
    const wishes: PulledWishList = [];
    const extraNotes: string[] = [];
    if (cfg.feishu === undefined) {
      extraNotes.push("未配置飞书渠道：本轮只统计台账，不含池子里的在飞需求");
    } else {
      const pulled = pullWishes(larkContextOf(cfg.feishu), cfg.feishu.baseToken, cfg.feishu.tableId, now, 100);
      if (!pulled.ok) {
        extraNotes.push("读取需求池失败，指标缺在飞部分：" + (pulled.error ?? "未知错误"));
      } else {
        for (const row of pulled.rows) wishes.push(row.wish);
        hydrateProgress(wishes, (id) => lastProgressAtOf(cfg.dataDir, id));
      }
    }
    const report = reflect({ nowIso: now, windowHours: windowHours, runs: runs, observations: observations, wishes: wishes });
    for (const note of extraNotes) report.notes.push(note);
    deps.out(JSON.stringify(report, null, 2));
    return 0;
  }

  // playbook：改经验文件。只按类别追加，每次写都有备份与回滚指针。
  if (parsed.name === "playbook") {
    const cfg = loadConfig(deps.dataDir);
    const rawClass = parsed.taskClass ?? "";
    // --show 不给 --class = 一次看四类：干活载体开工前读经验走这条路，不用猜这条属于哪一类。
    if (parsed.show === true && rawClass === "") {
      const parts: string[] = [];
      for (const one of ["a", "b", "c", "d"] as const) {
        const body = readPlaybook(cfg.dataDir, one);
        if (body !== "") parts.push(body.trimEnd());
      }
      deps.out(parts.length === 0 ? "（四类都还没有经验）" : parts.join("\n\n"));
      return 0;
    }
    if (rawClass !== "a" && rawClass !== "b" && rawClass !== "c" && rawClass !== "d") {
      deps.err("playbook 的 --class 只能是 a/b/c/d（数值 / 视觉 / 操作 / 判断）");
      return 2;
    }
    const taskClass = rawClass;
    if (parsed.show === true) {
      const body = readPlaybook(cfg.dataDir, taskClass);
      deps.out(body === "" ? "（" + taskClass + " 类还没有经验）" : body);
      return 0;
    }
    const now = deps.now();
    if (parsed.rollback !== undefined) {
      const rolled = rollbackPlaybook(cfg.dataDir, taskClass, parsed.rollback);
      if (!rolled.ok) {
        deps.err("回滚失败：" + (rolled.error ?? "未知错误"));
        return 1;
      }
      recordMutation(cfg.dataDir, {
        id: "M-" + String(Date.parse(now)) + "-" + taskClass + "-rb",
        ts: now,
        taskClass: taskClass,
        tier: "t2",
        kind: "rollback",
        baseline: "",
        expected: "",
        rollback: parsed.rollback,
        windowRuns: 0,
        status: "rolled-back",
      });
      deps.out(JSON.stringify({ ok: true, taskClass: taskClass, rolledBackTo: parsed.rollback }, null, 2));
      return 0;
    }
    const authority = authorityOf(taskClass);
    if (authority === "observe") {
      deps.err("d 类（判断/咨询）只观察，不允许改经验：没有可用验证信号，学出来的只会是过拟合");
      return 2;
    }
    const text = parsed.text ?? "";
    const evidence = parsed.evidence ?? "";
    if (text === "" || evidence === "") {
      deps.err("追加经验需要 --text 与 --evidence：没有出处的经验就是猜测");
      return 2;
    }
    const appended = appendRule(cfg.dataDir, taskClass, { ts: now, text: text, evidence: evidence });
    if (!appended.ok) {
      deps.err("追加经验失败：" + (appended.error ?? "未知错误"));
      return 1;
    }
    const tier: "t1" | "t2" | "t3" | "t4" = parsed.tier === "t1" || parsed.tier === "t3" || parsed.tier === "t4" ? parsed.tier : "t2";
    const windowRuns = parsed.windowRuns !== undefined && Number.isFinite(Number(parsed.windowRuns)) ? Number(parsed.windowRuns) : 7;
    recordMutation(cfg.dataDir, {
      id: "M-" + String(Date.parse(now)) + "-" + taskClass,
      ts: now,
      taskClass: taskClass,
      tier: tier,
      kind: shortValue(text),
      baseline: parsed.baseline ?? "",
      expected: parsed.expected ?? "",
      rollback: appended.backup ?? "",
      windowRuns: windowRuns,
      status: "open",
    });
    deps.out(JSON.stringify({
      ok: true, taskClass: taskClass, authority: authority, tier: tier,
      path: appended.path ?? null, backup: appended.backup ?? null, windowRuns: windowRuns,
    }, null, 2));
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
    deps.out("收口：" + (report.closed.length === 0 ? "无" : report.closed.join(",")));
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
