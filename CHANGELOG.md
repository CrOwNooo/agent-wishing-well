# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号用 [语义化版本](https://semver.org/lang/zh-CN/)。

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
