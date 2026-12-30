# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号用 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased] - 2026-12-24

### 修复

- **外部群 230027 降级为 owner 告警**（WW-14D21888）：外部群（`external=true`）以 user 身份发消息
  必被拒（`230027 authorization/user_unauthorized`），重试永远无效。`wishing-well send` 现在识别
  230027/authorization 类失败后不再原样重试，改发一次 owner 私聊告警（带 wishId / 需求方 / 目标群 /
  原消息 id / 失败码，写明「需人工转达」）并记账 `send.blocked`，输出 `blocked:true, retried:false`。
  新增 `src/channels/feishu/send-guard.ts`（classifySendFailure / ownerAlertMarkdown）与
  `test/send-blocked.test.ts`（S1-S5）。

- **collect 会话目录重试 + 窗口回补**（WW-E53CAAED）：`im +chat-list` 间歇回 2200（`retryable:true`）时，
  按指数退避重试 3 次（1.5s→3s）；仍失败则记 `collect.error` 并把本轮窗口左端写入
  `<dataDir>/collect-backfill.json`，下一轮自动把左端拉回该时刻补扫（上限 6 小时），成功后清除。
  非 retryable 的参数错误一次都不重试。

## [0.1.0] - 2026-12-07

首个可分享的版本。

### 新增

- **三路入池**：飞书表单 / agent 直写 / API，进同一张表。
- **一轮巡检**：拉取 → 判断（纯函数）→ 执行 → 回写 + 通知。每轮硬上限：执行 1 条、自愈 1 条、关单 5 条。
- **两个载体**：监控只收（判断新需求），干活只做（推进已排期的）。互不越界。
- **认领闸门**：`wishing-well claim check|claim|done|list`。
  三态判定（FREE / BUSY / STALE），120 分钟无更新自动失效，`DONE` 前缀永远放行。
- **交付核对**：`delivered check` 在入池和开工前各问一次「这件事是不是已经做完了」，
  按关键词跨会话搜我们自己之后发的消息，命中就不再重复做。
- **身份参数化**：`persona` 段（name / ownerName / ownerOpenId / summonKeywords / larkCli*）。
  prompt 与 SKILL.md 用占位符渲染，同一个包可以装给任何人。
- **多宿主**：OpenClaw / Hermes / dsh 三种适配器。
- **超期收口**：过了验收期 72 小时自动关单，不催办。

### 设计上的硬约束

- `install` 是定时任务的唯一真相：改 prompt 就改源码再 install，不许手工 `cron edit`。
- 启动器与 node 版本解耦：运行时用 `command -v node` 现查，node 升级不会让任务静默失效。
- 同一件事只做一遍：群聊里已交付的，绝不再私聊说「已收到 / 已排期」。

### 已知限制

- 交付核对是启发式的，可能漏判或误判。
- 不做权限控制，依赖飞书表自身的权限。
- 只支持飞书；其他 IM 需要自己写适配器。
