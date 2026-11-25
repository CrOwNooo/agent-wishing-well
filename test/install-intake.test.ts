import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SCHEDULE } from "../src/config.ts";
import { INSTALL_DECLARATION_PREFIX, loopPrompt, scheduleSpecs, workerPrompt } from "../src/install.ts";

test("scheduleSpecs：默认装监控 + 干活 + 验收提醒，整表巡检默认关", () => {
  const specs = scheduleSpecs(DEFAULT_SCHEDULE, "/x/SKILL.md");
  assert.deepEqual(specs.map((s) => s.id), [
    INSTALL_DECLARATION_PREFIX + "remind",
    INSTALL_DECLARATION_PREFIX + "intake",
    INSTALL_DECLARATION_PREFIX + "worker",
  ]);
  const intake = specs[1];
  const worker = specs[2];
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
  const prompt = workerPrompt("/x/SKILL.md");
  assert.ok(prompt.indexOf("wishing-well pool") !== -1);
  assert.ok(prompt.indexOf("wishing-well update") !== -1);
  assert.ok(prompt.indexOf("调 wishing-well collect / admit") !== -1);
  // 引用上下文必须传给干活的人：他在做的是「对某条既有消息的追加需求」
  assert.ok(prompt.indexOf("引用：") !== -1);
  // 进展不发消息，只有做完/受阻两种通知
  assert.ok(prompt.indexOf("这两件事都没发生，就一条消息都不许发") !== -1);
});

test("scheduleSpecs：填回 cron 表达式就把整表巡检装回来", () => {
  const specs = scheduleSpecs({ ...DEFAULT_SCHEDULE, dayCron: "*/30 9-21 * * *", nightCron: "0 22,1,4,7 * * *" }, "/x/SKILL.md");
  assert.deepEqual(specs.map((s) => s.id), [
    INSTALL_DECLARATION_PREFIX + "day",
    INSTALL_DECLARATION_PREFIX + "night",
    INSTALL_DECLARATION_PREFIX + "remind",
    INSTALL_DECLARATION_PREFIX + "intake",
    INSTALL_DECLARATION_PREFIX + "worker",
  ]);
});

test("loopPrompt：三个动词都在，tick 明令禁止，没新入池不许发消息", () => {
  const prompt = loopPrompt("/x/SKILL.md");
  assert.ok(prompt.indexOf("wishing-well collect") !== -1);
  assert.ok(prompt.indexOf("wishing-well admit") !== -1);
  assert.ok(prompt.indexOf("wishing-well update") !== -1);
  assert.ok(prompt.indexOf("调 wishing-well tick") !== -1);
  assert.ok(prompt.indexOf("一条消息都不许发") !== -1);
  assert.ok(prompt.indexOf("拿不准就跳过") !== -1);
  // 判据收口成一句话：需求 = 用户要求小王虾干的活
  assert.ok(prompt.indexOf("用户要求小王虾干的活") !== -1);
  // 第 ⑤ 条是唯一要求正面证据的条件（点的是别人 / 找不到任何线索都不算）
  assert.ok(prompt.indexOf("找不到正面证据就不算") !== -1);
  assert.ok(prompt.indexOf("点的是别人") !== -1);
  // 许雪婷那条误判：与小王虾完全无关的同事对话，连 @ 谁都不用 —— 它必须写进 prompt 当反面用例
  assert.ok(prompt.indexOf("许雪婷") !== -1);
  assert.ok(prompt.indexOf("如果换一个同事收到它也完全成立") !== -1);
  // 做完的通知必须落到需求方本人，不能每次都发王冠
  assert.ok(workerPrompt("/x/SKILL.md").indexOf("发给**需求方本人**") !== -1);
  assert.ok(prompt.indexOf("④ 方向是") !== -1);
  // 监控载体不许自己开工：那是干活载体的活，监控被长活占住就等于监控停摆
  assert.ok(prompt.indexOf("自己开工干活") !== -1);
  // 引用回复的上下文要跟着需求一起进池子
  assert.ok(prompt.indexOf("quote") !== -1);
  // 入池回执必须发给需求方本人，王冠只收内部通知
  assert.ok(prompt.indexOf("4a 需求方回执") !== -1);
  assert.ok(prompt.indexOf("已收到，已排期") !== -1);
  assert.ok(prompt.indexOf("绝不发需求方") !== -1);
  // 意图询问：只在单聊、点名小王虾、判不准；同一会话 24 小时一次；记账走 ask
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
