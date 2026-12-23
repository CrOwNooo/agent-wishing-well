# Agent Wishing Well · 许愿池

> 有人在飞书里说一句「帮我做 X」，它记下来、排期、开工、交付，72 小时没人验收就自动收口。

模型只判断一件事：**这句话是不是要我干的活**。去重、落表、超时、状态迁移、通知全是代码。

## 现在只实现了飞书场景

**接任务的入口只有飞书。** 需求池是飞书多维表格，通知走飞书单聊，聊天扫描走 `lark-cli`。

其它宿主（OpenClaw / Hermes / DSH）只做了「装定时任务」的适配层，没有第二种入口；
GitHub、Slack、邮件之类的来源都还没做。DSH 甚至没有全局 cron，那一路只落地了看板意图构造。

## 一轮怎么做

| 环节 | 做什么 |
| --- | --- |
| 人在飞书说一句 | 单聊、群聊、回复某条消息都算 |
| 判断 | 只有「用户在要求 agent 干一件具体的事」才入池；拿不准一律判否 |
| 入池 | 一行一个需求，落「已排期」就是派发 |
| 干活 | 取一条开工，干完写回复 + 结果枚举，通知需求方本人验收 |
| 收口 | 进入「待验收」超 72 小时且零反馈 → 自动改「已完成」并告知一次 |

四条定时任务（Asia/Shanghai）：

| 任务 | 节奏 | 做什么 |
| --- | --- | --- |
| `intake` | 每 5 分钟 | 扫聊天，把要干的活记进池子 |
| `worker` | 每 5 分钟 | 取一条开工，干完报结果与证据 |
| `remind` | 每天 12:00 | 待验收超 72 小时自动收口 |
| `rsi` | 每天 00:00 | 算账、找重复失败，每天落地经验与技能（更新已有 / 总结新的） |

## 快速开始

需要 Node ≥ 24 与 `lark-cli`（并有一个能读写多维表格、发单聊的飞书自建应用）。

1. 建一张飞书多维表格，列结构见 `docs/concepts.md`
2. `npm install && npm run build && npm link`
3. `wishing-well init` —— 建数据目录、写默认配置
4. 在 `~/.wishing-well/config.json` 填 `feishu.baseToken`、`feishu.tableId`、`feishu.selfOpenId`、`persona.ownerOpenId`
5. `wishing-well install` —— 装技能文件 + 上面四条定时任务
6. `wishing-well status` 看一眼；之后不用管它

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `init` | 建数据目录、写默认配置（不装任务） |
| `install [--dry-run]` | 装技能与定时任务 |
| `status` | 数据目录、配置、最近 10 条动作 |
| `collect` | 扫一轮聊天，只输出候选，不写表 |
| `admit` | 把一条消息录进需求池（自动核对「是不是已经交付过」） |
| `update` | 改一行的状态 / 回复 |
| `report` | 报一条需求的执行结果（progress/waiting/ready/blocked/failed/dropped） |
| `pool [--pick]` | 列出还没收口的条目；`--pick` 只给本轮该做的那条 |
| `tick` | 跑一轮超期收口 |
| `reflect` | 确定性度量报告（零 LLM） |

## 状态

```
待判断 → 已排期 → 进行中 → 待验收 → 已完成
任意状态 → 已关闭
```

非法跳转会被拒绝；`已完成`、`已关闭` 是终态。**催收只发一次**，过了验收期直接收口。

## 数据

需求只活在飞书那张表里（人也能直接改）。`~/.wishing-well/` 只记我们做过什么：

```
config.json · runs.jsonl · outbound.jsonl · claims/ · rsi/ · bin/
```

只追加、可删可重建 —— 丢了只影响可观测性，不影响正确性。没有数据库文件。

## 更多

`docs/concepts.md`（判定口径、状态机、数据分家、非目标）· `templates/wishing-well/SKILL.md`（宿主 agent 读的技能文件）

MIT
