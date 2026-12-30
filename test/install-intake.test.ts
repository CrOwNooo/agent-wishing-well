import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SCHEDULE } from "../src/config.ts";
import { INSTALL_DECLARATION_PREFIX, loopPrompt, scheduleSpecs, workerPrompt } from "../src/install.ts";
import type { PromptContext } from "../src/install.ts";

// 测试用上下文：刻意用一个「跟原作者完全无关」的身份，
// 这样任何一处没被参数化（还写死原作者名字/open_id/本机脚本路径）都会被断言抓到。
const CTX: PromptContext = {
  personaName: "阿甲",
  ownerName: "张三",
  ownerOpenId: "ou_testowner",
  claimCommand: "/opt/ww/bin/wishing-well claim",
  larkSend: "timeout 120 lark-cli im +messages-send",
};

test("scheduleSpecs：默认装监控 + 干活 + 收口 + 夜间 RSI，整表巡检默认关", () => {
  const specs = scheduleSpecs(DEFAULT_SCHEDULE, "/x/SKILL.md");
  assert.deepEqual(specs.map((s) => s.id), [
    INSTALL_DECLARATION_PREFIX + "remind",
    INSTALL_DECLARATION_PREFIX + "rsi",
    INSTALL_DECLARATION_PREFIX + "intake",
    INSTALL_DECLARATION_PREFIX + "worker",
  ]);
  const rsi = specs[1];
  assert.ok(rsi !== undefined);
  // RSI 必须在本地 00:00，且与收口（12:00）分开：收口会单聊需求方，深夜发即打扰
  assert.equal(rsi.cron, "0 0 * * *");
  assert.equal(rsi.timeZone, "Asia/Shanghai");
  assert.ok(rsi.message.indexOf("RSI 夜间整合") !== -1);
  // 变异闸门必须写进载荷：有在飞任务时只分析不落地
  assert.ok(rsi.message.indexOf("mutation.deferred") !== -1);
  const intake = specs[2];
  const worker = specs[3];
  assert.ok(intake);
  assert.ok(worker);
  // 两个载体都是 5 分钟一跳，但 message 必须是两份：一份只收需求，一份只干活
  assert.equal(intake.cron, "*/5 * * * *");
  assert.equal(worker.cron, "*/5 * * * *");
  assert.ok(intake.message.indexOf("聊天口监控") !== -1);
  assert.ok(worker.message.indexOf("许愿池 · 干活") !== -1);
  assert.ok(intake.message.indexOf("/x/SKILL.md") !== -1);
  assert.ok(worker.message.indexOf("/x/SKILL.md") !== -1);
});

test("workerPrompt：只取池子里的活，不收需求、不调 collect/admit", () => {
  const prompt = workerPrompt("/x/SKILL.md", CTX);
  assert.ok(prompt.indexOf("wishing-well pool") !== -1);
  assert.ok(prompt.indexOf("wishing-well update") !== -1);
  assert.ok(prompt.indexOf("调 wishing-well collect / admit") !== -1);
  // 引用上下文必须传给干活的人：他在做的是「对某条既有消息的追加需求」
  assert.ok(prompt.indexOf("引用：") !== -1);
  // 进展不发消息，只有做完/受阻两种通知
  assert.ok(prompt.indexOf("这两件事都没发生，就一条消息都不许发") !== -1);
  // 开工前除了认领，还要再问一句「是不是已经做完了」（2026-12-02 李四那条）
  assert.ok(prompt.indexOf("wishing-well delivered") !== -1, "干活载体也要能自己复核交付");
  assert.ok(prompt.indexOf("message_id:") !== -1, "说明里必须钉着源消息 id，否则无从复核");
  // 已交付复核命中落表必须两步：已排期 → 待验收是非法迁移，直接跳必被状态机拒（WW-7AD24678）
  assert.ok(prompt.indexOf("没有「已排期 → 待验收」这条边") !== -1, "必须点明不能从已排期直接跳待验收");
  assert.ok(prompt.indexOf("--state 进行中 --reply '已交付复核命中") !== -1, "命中落表第一步先落进行中");
  const hitAt = prompt.indexOf("delivered\": true");
  const midAt = prompt.indexOf("--state 进行中 --reply '已交付复核命中");
  const acceptAt = prompt.indexOf("--state 待验收 --reply '<输出里的 reply 原文>'");
  assert.ok(hitAt !== -1 && midAt > hitAt && acceptAt > midAt, "两步顺序必须是 命中 → 进行中 → 待验收");
  // 认领闸门必须是包自带的命令（不是某台机器上的 workspace 脚本）
  assert.ok(prompt.indexOf("/opt/ww/bin/wishing-well claim") !== -1, "认领闸门必须来自 PromptContext");
  // 认领闸门必须是包自带命令，不许再引用宿主机器上的 shell 脚本
  assert.equal(/ww-claim\.sh/.test(prompt), false, "不许再引用宿主机器上的 shell 脚本");
  for (const leaked of ["{agent}", "{claim}", "{larkSend}"]) {
    assert.equal(prompt.indexOf(leaked), -1, "渲染后的 workerPrompt 不许出现未替换的占位符 " + leaked);
  }
  // 不许出现本机绝对路径，也不许出现上下文之外的 open_id
  assert.equal(/\/home\/|\/Users\//.test(prompt), false, "渲染后不许出现本机绝对路径");
  const openIds = prompt.match(/ou_[a-z0-9]+/g) ?? [];
  for (const id of openIds) {
    assert.equal(id, CTX.ownerOpenId, "出现上下文之外的 open_id：" + id);
  }
});

test("scheduleSpecs：填回 cron 表达式就把整表巡检装回来", () => {
  const specs = scheduleSpecs({ ...DEFAULT_SCHEDULE, dayCron: "*/30 9-21 * * *", nightCron: "0 22,1,4,7 * * *" }, "/x/SKILL.md");
  assert.deepEqual(specs.map((s) => s.id), [
    INSTALL_DECLARATION_PREFIX + "day",
    INSTALL_DECLARATION_PREFIX + "night",
    INSTALL_DECLARATION_PREFIX + "remind",
    INSTALL_DECLARATION_PREFIX + "rsi",
    INSTALL_DECLARATION_PREFIX + "intake",
    INSTALL_DECLARATION_PREFIX + "worker",
  ]);
});

test("RSI：技能更新每天做；只有「进行中」阻塞落地", () => {
  const specs = scheduleSpecs(DEFAULT_SCHEDULE, "/x/SKILL.md");
  const rsi = specs[1];
  assert.ok(rsi !== undefined);
  // 每天都能落地：周末限制必须去掉，否则天天 deferred 等于没回路
  assert.equal(rsi.message.indexOf("周末"), -1, "RSI 不再等周末才落地");
  assert.ok(rsi.message.indexOf("skill_workshop") !== -1, "每天要更新已有技能 / 总结新技能");
  assert.ok(rsi.message.indexOf("skill_workshop patch") !== -1, "已有技能走 patch");
  assert.ok(rsi.message.indexOf("skill_workshop create") !== -1, "没有覆盖的就新建");
  // 闸门收窄：待验收是「做完了等回话」，不该阻塞学习
  assert.ok(rsi.message.indexOf("只有「进行中」才阻塞") !== -1);
  assert.ok(rsi.message.indexOf("每天都可以落地") !== -1, "t2 经验也不再等周末");
  // 边界：只能改 learned skills，不许绕过 skill_workshop 手写文件
  assert.ok(rsi.message.indexOf("绕过 skill_workshop 手写") !== -1);
  assert.ok(rsi.message.indexOf("workspace 下的 skills/") !== -1);
});

test("workerPrompt：开工前读经验（写了没人读等于没写）", () => {
  const prompt = workerPrompt("/x/SKILL.md", CTX);
  assert.ok(prompt.indexOf("wishing-well playbook --show") !== -1, "干活载体必须读 playbook");
  const readAt = prompt.indexOf("wishing-well playbook --show");
  const workAt = prompt.indexOf("报进展一律用 wishing-well report");
  assert.ok(readAt < workAt, "先读经验再动手");
});

test("loopPrompt：三个动词都在，tick 明令禁止，没新入池不许发消息", () => {
  const prompt = loopPrompt("/x/SKILL.md", CTX);
  assert.ok(prompt.indexOf("wishing-well collect") !== -1);
  assert.ok(prompt.indexOf("wishing-well admit") !== -1);
  assert.ok(prompt.indexOf("wishing-well update") !== -1);
  assert.ok(prompt.indexOf("调 wishing-well tick") !== -1);
  assert.ok(prompt.indexOf("一条消息都不许发") !== -1);
  assert.ok(prompt.indexOf("拿不准就跳过") !== -1);
  // 判据收口成一句话：需求 = 用户要求<agent 名>干的活（agent 名必须来自上下文，不能写死）
  assert.ok(prompt.indexOf("用户要求阿甲干的活") !== -1, "agent 名必须按上下文渲染");
  // 第 ⑤ 条是唯一要求正面证据的条件（点的是别人 / 找不到任何线索都不算）
  assert.ok(prompt.indexOf("找不到正面证据就不算") !== -1);
  assert.ok(prompt.indexOf("点的是别人") !== -1);
  // 那条误判：与 agent 完全无关的同事对话，连 @ 谁都不用 —— 它必须写进 prompt 当反面用例
  assert.ok(prompt.indexOf("某同事") !== -1);
  assert.ok(prompt.indexOf("如果换一个同事收到它也完全成立") !== -1);
  // 身份必须全部来自上下文：渲染结果里不许残留原作者的名字/路径/open_id，也不许留未替换的占位符
  for (const leaked of ["{agent}", "{owner}", "{claim}", "{larkSend}"]) {
    assert.equal(prompt.indexOf(leaked), -1, "渲染后的 prompt 不许出现未替换的占位符 " + leaked);
  }
  assert.equal(/ww-claim\.sh/.test(prompt), false, "不许再引用宿主机器上的 shell 脚本");
  assert.equal(/\/home\/|\/Users\//.test(prompt), false, "渲染后不许出现本机绝对路径");
  const ids = prompt.match(/ou_[a-z0-9]+/g) ?? [];
  for (const id of ids) {
    assert.equal(id, CTX.ownerOpenId, "出现上下文之外的 open_id：" + id);
  }
  assert.ok(prompt.indexOf("阿甲") !== -1 && prompt.indexOf("张三") !== -1, "上下文里的名字必须真的进 prompt");
  assert.ok(prompt.indexOf("ou_testowner") !== -1, "4b 内部通知的收件人必须是配置里的 owner open_id");

  // 做完的通知必须落到需求方本人，不能每次都发给 owner
  assert.ok(workerPrompt("/x/SKILL.md", CTX).indexOf("发给**需求方本人**") !== -1);
  assert.ok(prompt.indexOf("④ 方向是") !== -1);
  // 监控载体不许自己开工：那是干活载体的活，监控被长活占住就等于监控停摆
  assert.ok(prompt.indexOf("自己开工干活") !== -1);
  // 引用回复的上下文要跟着需求一起进池子
  assert.ok(prompt.indexOf("quote") !== -1);
  // 入池回执必须发给需求方本人，张三只收内部通知
  assert.ok(prompt.indexOf("4a 需求方回执") !== -1);
  assert.ok(prompt.indexOf("已收到，已排期") !== -1);
  assert.ok(prompt.indexOf("绝不发需求方") !== -1);
  // 意图询问：只在单聊、点名测试助手、判不准；同一会话 24 小时一次；记账走 ask
  assert.ok(prompt.indexOf("第 5 步（意图询问") !== -1);
  assert.ok(prompt.indexOf("wishing-well ask --chat-id") !== -1);
  assert.ok(prompt.indexOf("24 小时内只问一次") !== -1);
  assert.ok(prompt.indexOf("群里一律不问") !== -1);
  assert.ok(prompt.indexOf("已询问意图，等回答") !== -1);
  // 否决缓存：判否必须留痕，免得同一批消息每 5 分钟重判一遍
  assert.ok(prompt.indexOf("每一条判为**否**的消息") !== -1);
  assert.ok(prompt.indexOf("wishing-well reject --message-id") !== -1);
  assert.ok(prompt.indexOf("skippedRejected") !== -1);
  assert.ok(prompt.indexOf("绝不许用 reject 把消息藏起来") !== -1);
  // 冷却标记既是闸门，也是第 ⑤ 条 (c) 的证据
  assert.ok(prompt.indexOf("askedRecently") !== -1);
  assert.ok(prompt.indexOf("(c) 我们刚在这个会话里问过他一句") !== -1);
});

test("loopPrompt：群内已交付的活只在一个地方回，不许再私聊说一遍排期", () => {
  const prompt = loopPrompt("/x/SKILL.md", CTX);
  // 2026-12-01 Nathan 事件：群里 18:47 已交付，18:51 又私聊发「已收到，已排期」
  assert.ok(prompt.indexOf("WW-DDB4A06B") !== -1, "Nathan 那次要留档");
  // 2026-12-02 同一个 bug 又出现：交付在另一个会话，只查提问会话必然查不到
  assert.ok(prompt.indexOf("WW-1BB4CBCE") !== -1, "李四那次（跨会话交付）必须留档，否则下次又只查同一个会话");
  assert.ok(prompt.indexOf("跨会话") !== -1, "必须写明交付可能发生在另一个会话");
  // 核对已经挪进 admit：prompt 要求读 delivered，而不是自己调 lark-cli 查历史
  assert.ok(prompt.indexOf("delivered\": true") !== -1 || prompt.indexOf("delivered: true") !== -1 || prompt.indexOf("`\"delivered\": true`") !== -1, "prompt 必须让 agent 读 admit 的 delivered");
  assert.ok(prompt.indexOf("deliveryCheckError") !== -1, "核对失败要有明确的兜底指引");
  assert.ok(prompt.indexOf("绝不自己去调 lark-cli 查历史") !== -1, "不许让 agent 重复实现一遍核对");
  // delivered:true → 4a/4b 都不发
  assert.ok(prompt.indexOf("4a、4b **都不发**") !== -1, "已交付不许再发回执");
  // 第 3.6 步必须在第 4 步之前出现（先定「发不发」，再执行发送）
  const gateAt = prompt.indexOf("第 3.6 步");
  const sendAt = prompt.indexOf("第 4 步（通知");
  assert.ok(gateAt !== -1, "必须有第 3.6 步");
  assert.ok(gateAt < sendAt, "去重闸门必须排在发送之前");
});

test("loopPrompt：判之前必须先核「谁在说话」，owner 一律不建单", () => {
  const prompt = loopPrompt("/x/SKILL.md", CTX);
  // 三个身份字段必须出现在 prompt 里，否则判断层根本不知道它们存在
  for (const field of ["chatMode", "chatPeerOpenId", "senderIsOwner"]) {
    assert.ok(prompt.indexOf(field) !== -1, "prompt 必须提到 " + field);
  }
  // 硬规则：owner 本人说的话不建单（2026-12-01 两次误判的共同根因）
  assert.ok(prompt.indexOf("senderIsOwner 为 true") !== -1, "必须有 owner 短路规则");
  assert.ok(prompt.indexOf("一律不建单") !== -1, "owner 说的话不许建单");
  // 单聊里出现第三方名字 → 判否
  assert.ok(prompt.indexOf("第三方名字") !== -1, "单聊里的第三方名字必须触发判否");
  // 先核身份、再看内容，顺序不能反
  const idAt = prompt.indexOf("先核身份");
  const textAt = prompt.indexOf("逐条读 messages[].text");
  assert.ok(idAt !== -1, "必须写明「先核身份」");
  assert.ok(idAt < textAt, "核身份必须排在读正文之前");
  // 两次真实误判都要留档
  assert.ok(prompt.indexOf("WW-6ADE72BC") !== -1, "王五那次要留档");
  assert.ok(prompt.indexOf("WW-E38141FE") !== -1, "张三点评被当成需求那次要留档");
});
