# Agent Wishing Well

> **许愿池** — 装上它，任何人就能用一张表单提出需求，由一个 agent 按点巡检、把每条推进到底，再用飞书把结果回给提出的人。

大多数 agent 都有看板。看板解决的是「活怎么排」，而这条链路解决的是另外三件事：

| | 谁负责 |
| --- | --- |
| **需求从哪来、谁提的** | 表单 / Agent 直写 / API，三路进同一张表 |
| **什么算做完了、谁来验收** | 明确写下来的验收标准，加一条 72 小时超时兜底 |
| **结果回到提出的人手里** | 飞书单聊通知，本人可直接回复验收 |

**它不做的事**：不替宿主做任务调度。真正干活的永远是**宿主 agent 自己**，由宿主的定时任务唤起。
看板卡只是状态的可视化副本，**巡检流程从不通过看板派发任务** —— 否则同一份需求会被派发两次。

![架构：一句话进池，四个节拍走完，落进一张人能改的表](docs/architecture.png)

三站主线：**人在聊天里说一句** → **四个无人值守的节拍把它推到底** → **落进一张人能直接改的表**。
模型只判断「这句话是不是要我干的活」，去重、落表、超时、状态迁移、通知全是代码 —— 这条边界是这个项目的全部设计。

---

## 一轮巡检做什么

宿主每半小时叫醒 agent 一次，跑一圈：

1. **拉** —— 从飞书表里读出全部需求，跟本地数据对上。
2. **判** —— 纯函数算出这一轮该做什么：谁超时待验收、谁停滞太久、谁该轮到执行。
3. **做** —— 机械动作直接落地（比如超时验收自动关单）；需要判断的动作交给 agent 自己。
4. **回** —— 写回飞书表，并给提出需求的人发一条单聊通知。

每轮有硬上限：实际执行 **1** 条、自愈 **1** 条、关单 **5** 条。宁可慢一轮，也不要一口气把看板搅乱。

---

## 快速开始：飞书场景

### 0. 前置

| 需要什么 | 用途 |
| --- | --- |
| Node >= 24 | 跑 CLI 与测试（测试用 `node --experimental-strip-types --test`，无需编译步骤） |
| `lark-cli` | 读写飞书多维表格、发单聊通知 |
| 一个飞书自建应用 | 建表、建表单、发消息的权限 |

### 1. 建一张多维表格

新建多维表格，在**默认表**上建出下面 20 列。列名必须逐字一致（**注意 `Agent 回复` 中间有一个空格**）：

| 列名 | 类型 | 选项 |
| --- | --- | --- |
| 优先级 | 单选 | 低 / 普通 / 高 / 紧急 |
| 需求ID | 文本 | — |
| 最近回复时间 | 文本 | — |
| Agent 回复 | 文本 | — |
| 需求来源 | 文本 | — |
| 标签 | 多选 | 成本表 / 看板 / 调度 / 配置 / 待决策 / 模型 |
| 期望完成时间 | 文本 | — |
| 验收通知时间 | 文本 | — |
| 需求方 | 文本 | — |
| 验收意见 | 文本 | — |
| 验收时间 | 文本 | — |
| 提交方式 | 单选 | 表单 / Agent直写 / API |
| 说明 | 文本 | — |
| 验收标准 | 文本 | — |
| 提出时间 | 文本 | — |
| 状态 | 单选 | 待判断 / 待评估 / 待排期 / 已排期 / 就绪 / 进行中 / 待验收 / 受阻 / 已完成 / 已关闭 |
| 看板卡ID | 文本 | — |
| 需求标题 | 文本 | — |
| 需求方类型 | 单选 | 人类 / Agent |
| 需求方open_id | 文本 | — |

> 5 个选择列的选项值也必须逐字一致；`标签` 是**多选**，其余四列是单选。

### 2. 建一张表单

在同一张表上新建表单，至少放开这几列给填写者：

```
需求标题（必填）、说明、验收标准、期望完成时间、需求方、优先级、标签
```

记下表单的分享链接。填表人不需要飞书账号能编辑 Base，只要能打开表单即可。

### 3. 安装

从 tarball 装（分享场景）：

```bash
npm install -g ./agent-wishing-well-0.1.0.tgz
```

或者发布到 registry 之后：

```bash
npm install -g agent-wishing-well
```

> **拿到的是 tgz 的话，先确认它没带着别人的身份。** 这份包已经把身份参数化了，
> 但装完仍请跑一次 `wishing-well install --dry-run`，确认它打印的技能路径与任务名都是你自己的。
> `install` 会硬性检查 `persona.ownerOpenId`：没填就装不上，不会让你装出一台「通知发给别人」的机器。

### 4. 写配置

配置放在**数据目录**里（不是代码目录），默认 `~/.wishing-well/config.json`：

```json
{
  "version": "1.0.0",
  "dataDir": "~/.wishing-well",
  "persona": {
    "name": "小助手",
    "ownerName": "老板",
    "ownerOpenId": "ou_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "summonKeywords": ["小助手", "许愿池"],
    "larkCliHome": "~/.openclaw",
    "larkCliWorkdir": "~/.openclaw/workspace"
  },
  "feishu": {
    "baseToken": "REPLACE_ME",
    "tableId": "REPLACE_ME",
    "formToken": "REPLACE_ME",
    "cliBin": "lark-cli",
    "cliHome": "~/.openclaw",
    "cliWorkdir": "~/.openclaw/workspace",
    "selfOpenId": "REPLACE_ME",
    "selfAppId": "REPLACE_ME"
  },
  "hosts": ["openclaw"],
  "boardMode": "display",
  "schedule": {
    "dayCron": "",
    "nightCron": "",
    "remindCron": "0 12 * * *",
    "rsiCron": "0 0 * * *",
    "intakeCron": "*/5 * * * *"
  },
  "hostOptions": {
    "openclaw": {
      "agentId": "main",
      "session": "isolated",
      "channel": "REPLACE_ME",
      "skillsDir": "~/.openclaw/workspace/skills",
      "bin": "openclaw"
    },
    "hermes": {
      "home": "~/.hermes",
      "bin": "hermes",
      "skillsDir": "~/.hermes/skills"
    }
  }
}
```

**`persona` 是最该先改的一段**：装到宿主的 prompt 与技能文件里会写入这些值，
写错了不会报错，只会让通知发给别人、或者让 agent 认错自己是谁。

| 字段 | 怎么填 |
| --- | --- |
| `persona.name` | agent 的显示名（如「小助手」）。召唤词、判据、问句都会用到它；不写 `summonKeywords` 时用它 + 「许愿池」派生 |
| `persona.ownerName` | 老板的称呼（如「老板」），prompt 里「发给 owner」指的就是这个人 |
| `persona.ownerOpenId` | **必填**。owner 的 `ou_…`：4b 内部通知的收件人，也是「owner 本人提的需求不回执」的判据。留空时 `install` 会直接失败 |
| `persona.summonKeywords` | 可选。owner 在别人单聊里点名召唤的词表，留空则取 `[name, "许愿池"]`（改名后记得让这个词表跟着变，否则喊了名字 agent 不认） |
| `persona.larkCliHome` | 可选。发消息时 `OPENCLAW_HOME` 指向这里；留空则用 `feishu.cliHome` |
| `persona.larkCliWorkdir` | 可选。`lark-cli` 的工作目录 |

| 字段 | 怎么填 |
| --- | --- |
| `baseToken` | 多维表格 URL 里 `/base/` 后面那一段 |
| `tableId` | 表格 URL 里 `table=` 后面那一段（`tbl` 开头） |
| `formToken` | 表单分享链接里最后那一段 |
| `cliHome` | `lark-cli` 的安装根目录，它需要 `OPENCLAW_HOME` 指向这里 |
| `cliWorkdir` | 必须在 `lark-cli` 的工作目录里运行 |
| `selfOpenId` | 你自己的 `ou_…`。捞消息时用它排除自己发的；`senderIsOwner` 与 `admit` 的 owner 闸门都靠它。`persona.ownerOpenId` 没填时也用它兜底 |
| `selfAppId` | 我们自己的应用 id（`cli_…`，见 `lark-cli auth status`）。**交付核对靠它区分「我们发的」与「别的机器人发的」** —— 系统推送、别的 agent 的播报同样是 `sender_type=app`，只看类型会造出假命中。留空时现场问一次 `lark-cli auth status`，问不到才退化成「任意 app 都算」 |
| `channel` | 用哪条通道把结果发回给提出的人。这是**通道名**（OpenClaw 的通道，例如 `feishu`），不是聊天目标 —— 发给谁由需求本身决定。**配了 `feishu` 段时可以留空**（通知走 lark-cli）；两者都空才会让 `install` 失败 |
| `deliveryTarget` | 可选，形如 `chat:oc_…`。超期收口任务每日的结论摘要投到这里；留空则该任务不广播（`delivery: none`）。监控与干活两条永远不广播 |
| `agentId` / `session` | 定时任务唤起的 agent 与跑在哪种会话里 |
| `skillsDir` | 宿主的技能根目录，技能文件会被拷到它下面的 `wishing-well/` 里 |
| `bin` | 宿主的可执行文件路径，默认 `openclaw` / `hermes`（从 PATH 里找）。宿主的命令不在 PATH 上时填绝对路径 |

> **环境变量的坑**：`lark-cli` **需要** `OPENCLAW_HOME` 指向 `cliHome`；而 `openclaw` 自己的命令必须在**去掉** `OPENCLAW_HOME` 的环境里跑。两者不能共用同一个 shell。本项目内部已分别处理，你手敲命令时要注意。

### 5. 初始化

```bash
wishing-well init
```

它会建好数据目录、写入默认配置。重复执行是安全的 —— 已存在的配置不会被覆盖。

> `init` **只写配置、不装任何定时任务** —— 装完不接着做第 6 步，agent 永远不会被叫醒。

```bash
wishing-well status
```

### 6. 装上技能与定时任务

```bash
wishing-well install --dry-run   # 先看一眼它打算做什么：只打印，不写任何东西
wishing-well install
```

`install` 做四件事：把技能文件拷进宿主的技能目录、落一个**与 node 版本无关的启动器**、按 `schedule` 装定时任务、把技能文件的**绝对路径**写进任务载荷（这一点必须如此：只靠宿主配置不生效，路径要写死在载荷里）。

**`install` 是定时任务的唯一真相。** 它靠 `cron add --declaration-key` 的 upsert 语义落地（实测：同一个声明键第二次调用返回 `created:false` 并就地更新 `schedule` / `payload.message` / `delivery`，不会建出第二条），因此重复执行幂等；同时它会**删除带 `wishing-well:` 前缀、但本次未声明的旧任务**（`prune`）。

为什么这条是硬约束：历史上线上 cron 的 prompt 被手工 `cron edit` 改过（多了认领闸门、第 3.5 步等防护），而源码里没有 —— 任何人跑一次 `install` 都会把这些手工改动冲掉；反过来，不跑 `install` 就永远无法把源码里的修复推上线。**改了 prompt 就改源码、再跑 `install`，不要手工改 cron。**

启动器落在 `<dataDir>/bin/wishing-well`，内容只有「运行时查 node → exec cli.js」，不含任何业务逻辑。这样 node 从 v24.18 升到 v24.22 也不会让定时任务静默失效（真实事故：旧任务把 node 绝对路径写死成 `.../v24.18.0/bin/node`，升级后每次执行都失败且无人知晓）。

投递（`delivery`）也由 `install` 显式决定，缺省一律 `none`：
- **监控 / 干活**：`none`。它们的通知由载体自己用 `lark-cli` 发给需求方本人，宿主再转发一遍只会报 `blocked`，甚至把内部收尾文本漏到别的会话。
- **超期收口**：配了 `hostOptions.openclaw.deliveryTarget`（形如 `chat:oc_…`）就 `announce` 到那里，否则同样 `none`。它是唯一「自己已经通知过需求方、还值得再播一条团队摘要」的任务。

`schedule` 里**留空串 = 这条不装**。默认装三条：`intakeCron` 的 5 分钟聊天口**监控**、
`workerCron` 的 5 分钟**干活**载体、`remindCron` 的每日**超期收口**（只跑 `wishing-well tick`，
把过了验收期的行改成「已完成」，不催办）；
`dayCron` / `nightCron` 那两条**整表巡检默认是空的** ——
它们会把表里每一行都往飞书推一遍，和「只在确认是新需求时才发消息」是两条相反的路线。
要整表推进（待排期自动开工、停滞自愈）就把 cron 表达式填回去，它立刻会被装成独立任务。

- 它按 `hosts` 逐个装。**任何一份没装成，退出码就是 1 并点名失败的任务** —— 别忽略这个退出码。
- `openclaw` 的 `channel` 为空会直接失败：装上的任务跑完也找不到人。
- `hosts` 里写了 `dsh` 会如实告诉你该宿主没有全局定时任务接口，跳过并且计入退出码。
- 装出来的任务是**两条 cron 表达式的原文**，不在本项目里执行：`intakeCron` 那条载荷就是
  `wishing-well loop-prompt` 打印的那段（人工 `/loop 5m …` 时粘同一段）。

### 7. 验证

```bash
wishing-well tick --dry-run
```

`--dry-run` 会完整跑一轮「拉取 → 判断 → 计算」，但**不写飞书、不发通知**，只在报告里告诉你它本来打算做什么。确认无误再去掉它。

---

## 命令

| 命令 | 作用 |
| --- | --- |
| `wishing-well init` | 建数据目录、写默认配置。**只写配置，不装定时任务**。幂等，已有配置不会被覆盖 |
| `wishing-well install [--dry-run]` | 把技能文件拷到各宿主技能目录并装上定时任务（默认 = **5 分钟聊天口监控** + **5 分钟干活** + 每日**超期收口**；整表巡检留空不装）。任一宿主失败则退出码非零 |
| `wishing-well status` | 打印数据目录、配置文件与最近 10 条动作（只读本地台账，不联网、不改表） |
| `wishing-well tick [--dry-run]` | 跑一轮巡检 |
| `wishing-well pool [--state 待判断,待评估,待排期,就绪,已排期,进行中,受阻]` | 列出池子里**所有还没收口**的条目（第一列是需求ID `WW-…` 或表单直出的 `rec…`，两种都能直接喂给 `update`），排序：进行中优先 → 优先级 → 最近更新的在前。**巡检每轮开工前先看它**；默认含「待判断」，表单提交的行才不会永远看不见 |
| `wishing-well loop-prompt` | 打印**监控**载体的 prompt 原文（人工 `/loop 5m …` 时直接粘这段；`install` 装出来的定时任务用的也是这段） |
| `wishing-well worker-prompt` | 打印**干活**载体的 prompt 原文（装第二个定时任务用） |
| `wishing-well upgrade` | 兼容旧版保留：本地已无 schema，跑它只打印一句说明 |

---

## 状态机

一条需求在这 10 个状态之间流转，非法跳转会被拒绝：

```
待判断 → 待评估 → 待排期 → 已排期 → 就绪 → 进行中 → 待验收 → 已完成
                                  ↘                ↓
                                   → 进行中        受阻

任意状态 → 已关闭
```

`已完成` 和 `已关闭` 是终态。`就绪` 只是打标记的中间态：`已排期` 可以直接开工，不必逐条先落一次 `就绪` —— 线上「开工」走的就是这条边，只允许绕 `就绪` 的话正常开工会被全部拒掉。

**验收催收只发一次**：干活载体做完时发给需求方那条「已经做完，请验收」就是唯一一次催收，
之后不再追问。**过了验收期就直接收口**：进入 `待验收` 超过 72 小时、且需求方零反馈
（「验收意见」与「验收时间」都为空）的行，自动改成 `已完成`，验收时间写
「`<时刻> 超期未验收·自动关闭`」，并在回复里追加一句留痕，同时单聊告知需求方一次。
计时起点取「验收通知时间」与「最近回复时间」里更晚的那个 —— 返工后重新进入 `待验收` 会重新计时。

---

## 数据与本地账本

**代码和数据是分开的。** 账本默认放在 `~/.wishing-well`，在代码目录之外，升级代码不会碰它。

但它**不是业务真相源**：需求只活在飞书那张表里（人也能直接改它）。本地记的是另外三件事 —— 我们做过什么、谁在干、这一轮进展到哪：

```
~/.wishing-well/
├── config.json         你的配置（唯一需要手写的东西）
├── runs.jsonl          台账：每轮做了什么（只追加）
├── outbound.jsonl      发件台账：我们发出去的消息 id，用来认「这条是不是我们发的」
├── claims/             认领：谁在干这条，防同一件事做两遍
├── rsi/                观察账、经验文件、变异回滚指针
└── bin/wishing-well    启动器（与 node 版本无关，install 每次重写）
```

它们全是**只追加、可删可重建**：丢了只影响可观测性（过几天看不出发生过什么），不影响正确性 —— 状态在表里，跑一轮就回来了。
`config.json` 在第一次运行时自动创建，`init` 不会覆盖已存在的配置；用 `WISHING_WELL_DATA_DIR` 可以改数据目录位置。

本地没有数据库文件：`*.sqlite`、`state/`、`backups/` 都在 `.gitignore` 里，也不参与运行。

---

## 支持的宿主

本项目的流程逻辑与宿主无关，只有「怎么装定时任务、怎么发通知、有没有看板」这三件事需要适配：

| 宿主 | 定时任务 | 通知 | 看板 | 状态 |
| --- | --- | --- | --- | --- |
| OpenClaw | `cron` | `message send` | `workboard`（仅展示） | 已实现 |
| Hermes | `cron` | `send` | `kanban`（仅展示） | 接口就位，未真实跑通 |
| DSH | **没有全局 cron** —— 它的排程挂在单张卡上 | 无命令面，只能在会话内发 | `task_board_*`（仅展示） | 接口就位，未真实跑通 |

> **三家的形状并不一样，这是本项目最需要你知道的一件事。**
> OpenClaw 和 Hermes 都是「一条全局 cron 定时唤起 agent」，也正是线上许愿池现在的跑法；
> 而 DSH 没有全局 cron —— 它的排程是挂在**单张卡**上的（`task_board_schedule` 需要 `taskId`），
> 也没有命令行看板入口。所以 DSH 这一侧目前只落地了「看板意图构造」这一步，
> 「三个具名全局定时任务」在 DSH 上**没有对应物**，没有假装实现。
>
> Hermes 侧也有两处已知损耗：`cron list` 的输出里根本没有消息内容，
> 所以读回来的定时任务 `message` 恒为空串；`kanban` 也没有标签字段。

`boardMode` 默认 `display`。设成 `dispatch` 才会让看板参与派发，**除非你清楚后果，否则不要改。**

## 聊天口提需求（collect / admit）与 /loop 巡检

除了表单，还有第二个入口：**用户直接在飞书聊天里说需求，agent 当场把它变成需求池里的一行。**
聊天口是**新增入口，不是替代** —— 见下面「表单入口还在」。两条入口进的是同一张表。

### 五个新命令

| 命令 | 作用 |
| --- | --- |
| `wishing-well collect [--since ISO8601] [--until ISO8601]` | 以用户身份扫一轮聊天，**只打印 JSON，不写飞书**（不建单、不发消息、不改任何行） |
| `wishing-well admit --message-id <om_…> --title <标题> …` | 把一条聊天消息录进需求池：新建一行，**默认落「已排期」**；核对到「这件事已经做完了」时直接落「待验收」并落认领 |
| `wishing-well update --wish-id <WW-…> [--state …] [--reply …]` | 改一行需求的部分列：开工、待验收、撤回全靠它 |
| `wishing-well ask --chat-id <oc_…>` | 记一次「已向该会话发出意图询问」：**只在本地台账写一行，不联网、不碰表**，供下一轮 `collect` 打 `askedRecently` 标记 |
| `wishing-well reject --message-id <om_…> [--note <理由>]` | 记一次「这条判过了、不是需求」：**只在本地台账写一行，不联网、不发消息**，让下一轮 `collect` 不再端出这条消息（否决缓存） |
| `wishing-well delivered --message-id <om_…> [--requester-open-id <ou_…>]` | 只读核对：这条消息之后我们是不是已经在**某个会话**里交付过了（跨会话；回执不算交付）。不写表、不发表、不落认领 |

`collect` 的输出字段逐字如下：`window`（含 `startIso` / `endIso`）、`count`、`skipped`、`skippedRejected`、
`scannedChats`、`totalChats`、`failedChats`、`sweepMinutes`、`messages`。
`skipped` 是池里已经有的、`skippedRejected` 是判过否的 —— 两类 collect 都已经滤掉，`messages` 里就是现在要判的。
每条消息除 `wishId` / `quote` 等字段外还带 `askedRecently`（布尔）与 `askedAt`：为 true 表示这个会话
最近 24 小时内已被意图询问过一次 —— 既是不许重复问的闸门，也是判定第 ⑤ 条 (c) 的证据。
`messages` 里每一条的**第一个字段是 `wishId`** —— `WW-` 加 `message_id` 的 sha256 前 8 位大写。
它由机械层派生：同一条消息永远算出同一个 id，重复扫到就是同一条需求。

`admit` 的完整签名：

```bash
wishing-well admit --message-id <om_…> --title <标题> [--detail <说明>] \
  [--requester <姓名>] [--requester-open-id <ou_…>] [--priority 低|普通|高|紧急] [--dry-run]
```

查重按那个派生需求 ID：同一条消息重复跑，返回 `created: false`、`reason: already-admitted`，
不会建出第二行 —— 所以这个命令**可以放心重跑**。`--priority` 只认低 / 普通 / 高 / 紧急，缺省普通；
`--dry-run` 只打印、不写表。

### 已交付闸门：`admit` 自己回答「这件事是不是已经做完了」

入池与交付经常有先后差，而且**交付可能发生在另一个会话**：2026-12-02 同事D 11:45 在单聊问
「P00001 单价 99.90 vs 成本表 88.80」，我们 11:50 / 11:54 已经在「项目协作群」**群**里
把核查和 O 列归因都交付了，11:52 监控还是给她私聊发了「已收到，已排期」，池里也多了一行「已排期」——
活都做完了还在说排期，干活载体下一跳还会重做一遍。

所以 `admit` 默认先跑一次核对（`--skip-delivery-probe` 可显式跳过）。判定全是机械的四条：

1. **晚于提问**（同一分钟用会话内 `message_position` 比先后 —— 「问完 20 秒就交付」很常见）；
2. **是我们发的**（`sender_type = app` 且 app id 等于 `selfAppId` —— 系统推送和别的 agent 的播报也是 `app`，只看类型会造出假命中）；
3. **有实质内容**：附件/图片直接算；文字要么带链接、要么够长；**「已收到，已排期」这类回执一律不算**；
4. **需求方看得见**：会话要么是提问那个，要么需求方本人也在里面。

检索靠源消息里的关键词（编码优先，如 `P00001` / `P00002`）跨会话搜我们自己之后发的消息，取**最早**一条。

命中时 `admit` 直接落「待验收」、写好 Agent 回复、把认领账本落成 `DONE`，输出带 `"delivered": true`；
监控读这个字段就**一条消息都不发**。核对没做成（读消息失败、原消息没有关键词、没给 `--requester-open-id`
只能看提问会话、部分接口失败）时输出 `deliveryCheckError`，仍然建单，由监控在内部通知里提示。

`admit` 还会把源消息 id 钉进「说明」（`message_id:om_…`），干活载体开工前可以拿它再核一次 ——
入池时没命中不代表开工时还没做完。

`update` 只写这次真正要改的列，别的列一个字节都不碰：

```bash
wishing-well update --wish-id <WW-…> [--state <十态之一>] [--reply <文本>] [--acceptance-note <文本>] [--dry-run]
```

开工 → `--state 进行中`；完事 → `--state 待验收 --reply "<做了什么、怎么验收>"`；
误判撤回 → `--state 已关闭`。`--wish-id` 是派生需求 ID（不是飞书的 `recc…`），
行由它反查，所以调用方永远不必知道飞书内部 id。

### 判断「这是不是需求」在 agent 一侧

wishing-well 保持**确定性账本**：捞取、去重、落表、通知。语义判断 —— 这条消息到底是需求还是闲聊 ——
由**宿主 agent（LLM）**做。这条边界是刻意的：账本里没有“猜”，也就不会因为猜错而脏表。

**但「谁在说话」不是语义判断，是账本的活。** `collect` 每条候选必须带三个身份字段，
缺一个判断层就只能靠正文猜，而猜必错（两次真实误判都出在这，详见 [docs/concepts.md](docs/concepts.md#-判需求之前先核谁在说话)）：

| 字段 | 含义 | 判法 |
| --- | --- | --- |
| `chatMode` | `p2p` 单聊 / `group` 群聊 | 单聊里出现第三方名字 → 这话在说别人 → 判否 |
| `chatPeerOpenId` | 单聊对端的 open_id（群聊为空） | 「到底是谁在跟我说话」的唯一权威答案 |
| `senderIsOwner` | 说话人是不是 owner 本人 | **为 true 一律不建单** |

最后一条是硬闸门，不靠 agent 自觉：`admit` 会拒收 `--requester-open-id` 等于 `selfOpenId` 的建单
（退出码 2，台账记 `admit.rejected`）。owner 不会用许愿池给自己派活 —— 他的话要么是验收意见，
要么是让**别人**去做。

判定只有一条口径 —— **这条消息是「用户要求 agent 干的活」吗** —— 五条同时满足才算：说话的是人、
内容是要 agent 做的一件具体的事、语气是要我们做、方向是对方要你做、**必须是在要求 agent 干活**。
第五条是五条里唯一要求**正面证据**的：要么点名叫了 agent（agent 的名字、「许愿池」/ @agent），
要么正在跟 agent 对话（这条回复/承接的就是 agent 发出去的东西：交付通知、验收请托、数据结果），
要么**刚被问过**（`collect` 给这个会话的消息打了 `askedRecently: true`，而他这句正是在回答我们问的那件事）。
**找不到证据就是否。** 普通聊天、转发公告、寒暄、第三方转述、纯探讨性提问一律不算；
**「我给你做」「我打算帮你搞」这类方向相反的话、「在想…」「以后要不要…」这类意愿和疑问、
点的是别的 agent（@木木虾）的任务、以及同事之间在谈他们自己业务与发布的对话，也一律不算 ——
哪怕里面出现「需求」「发布版本」「帮我看看」这样的词。**
**拿不准就判否 —— 宁可漏，不许灌**：漏一条对方还会再提，灌一条要有人去关掉它。
所以「消息进了窗口」不等于「消息该进池」。

### 两个载体：监控只收，干活只做

`/loop` 是 openclaw 原生的 **owner-only 命令**：`/loop 5m <prompt>` 建一个**绑当前会话**的定时 agentTurn
（最小 30s），`/loop status` 与 `/loop stop` 管理它。非交互安装（没人手敲 `/loop`）用等价形态 —— **两条，各一份 prompt**：

```bash
openclaw cron add --every 5m --agent main --light-context \
  --name '许愿池·聊天口监控（5分钟）' --message "$(cat loop-prompt.txt)"
openclaw cron add --every 5m --agent main --light-context \
  --name '许愿池·干活（5分钟）' --message "$(cat worker-prompt.txt)"
```

它们**取代原来两条 cron**，成为这条链路的载体。分工是硬的：

| | 聊天口监控 | 干活 |
| --- | --- | --- |
| 一轮做 | 扫 → 判（判否的记一笔否决缓存）→ 入池 → 发回执与内部通知；单聊判不准时问一句意图 | 看池子 → 选 1 条 → 干 → 回写进展 / 转「待验收」 |
| 只调 | `collect` / `admit` / `ask` / `reject` | `pool` / `delivered` / `update` |
| 通知 | 新入池：**回执一条 → 需求方本人** + 内部通知一条 → owner；意图询问：单聊 24 小时一次 | 做完 / 受阻各一条 → **需求方本人**（池子里那一行的「需求方open_id」） |
| 一轮耗时 | 1~2 分钟 | 可以很久 |

需求池那张表就是派发通道：**监控把新行落「已排期」= 派发，干活下一跳把它取走 = 接单。**

**为什么必须拆**：openclaw 的 cron 没有并发开关 —— 同一个任务还在跑时，它的下一跳会被直接跳过。
共用一个任务，一条真实需求（做个看板 20 分钟）就会让监控整个停摆几十分钟：
`WW-DCD52C78` 实测就是这样，16:09 开工之后到 16:40 只跳了两次，两次都还在这条活上。
拆开后监控永远只做「收」，干活慢也只慢自己（被跳过的只是它自己的下一跳）。

**5 分钟一轮**。这个数字与 `WATCH_DEFAULTS.sliceMinutes` 是同一件事：
冷会话按分钟分片轮扫，一轮只扫当前这一片，**步长必须等于间隔**，否则一轮跳过整片会话，
而被跳过的会话要等一整轮才再被访问 —— 窗口 90 分钟 vs 一轮 50 分钟（60 会话/片 × 5 分钟转完 578 个会话），
余量就是「不丢消息」。热会话（搜索命中的）每轮重扫，延迟就是一个周期。
窗口之所以留到 90 而不是刚好 60：定时器发出 ≠ 一轮立刻结束，一跳的 agent turn 实测 4~8 分钟，
忙时后面几跳会被跳过 —— 只要窗口罩得住（分片数 × 一轮真实耗时 < 窗口），被跳过只是延迟，不是丢消息。

**干活载体「扫到就做」**：先 `pool` 看池子 —— 有「进行中」就接着做那条（上一轮没做完的），
没有才挑优先级最高、提出最早的那条「已排期」，先 `--state 进行中` 再动手。
做不完把进展写进 `--reply`、保持「进行中」，下一轮接着做（不重新评估、不重复建单）；
做完了立刻 `--state 待验收` 并发一条完成通知。一轮只碰一条。

**引用回复是常态上下文**：`collect` 每条消息都带 `replyTo` / `quote` ——
对方「回复上一条消息时提的需求」，被回复的那条（往往是「某个看板已做好」）就是这件事的对象。
`quote` 要跟着 `--detail` 一路传进池子，干活的人才知道该给哪个东西加模块。
巡检不能被一件大活占住 —— 占住了监控就停了。

**想看某一轮到底干了什么**：`openclaw cron runs <jobId>` 会列出每一轮的结局摘要
（判定了几条、有没有入池、有没有发通知、这轮开了哪条）。它和 `~/.wishing-well/runs.jsonl`
是两套视角：前者是 agent 的自述，后者是命令行的确定性留痕。

**监控侧的通知只有三个触发点，一轮最多三条**：①`admit` 返回 `created: true` → 给**需求方本人**发「已收到，已排期」回执，
同时给 owner 发一条内部通知（需求方就是 owner 本人时只发内部通知）；②单聊里对方点名 agent而判不准 → 问一句意图（`ask` 记账，同一会话 24 小时一次）；
③这两件事都没发生 → 一条都不发。**需求方的验收通知不归监控管**：干活做完会直接发给他。

**但 `created: true` 且 `delivered: true` 时，①②都不发。** 活已经做完了（可能就在群里、就在另一个会话里），
再发「已收到，已排期」就是自相矛盾，而且会让需求方以为又要等一轮。这一条由 `admit` 的输出决定，不靠 agent 自觉。

**loop prompt 里只允许调 `wishing-well collect`、`wishing-well admit`、`wishing-well ask`、`wishing-well delivered`、`wishing-well update`，
绝不允许调 `wishing-well tick`。** tick 会把表里每一行都推一遍，
放进每 5 分钟的循环里等于每 5 分钟推全表一遍。

### 误判怎么收回来

入池通知里带**撤销口令**；**撤回 = 把该行状态改成「已关闭」**。只处理新消息，**不回灌历史**。

### 表单入口还在

`src/channels/feishu/provision.ts` 里的 `+form-create` **只在显式传 `createForm` 时才生成**
（默认不建表单），已有表单实例继续可用。

### 排障：lark-cli 的 `--json` 有两种含义

`lark-cli` 1.0.93 起，**写类命令**的 `--json` 只认 `@文件` 形式：给内联 JSON 会以 `rc=2` 报
`cannot open JSON file`；而**读类命令**的 `--json` 是**无值的输出开关**。一个要值，一个不要值，
两者不是一回事。`src/channels/feishu/client.ts` 的 `runLarkWithJson` 已经处理了这个差异
（写类命令执行前把内联值换成 `@临时文件`，执行完即删），手敲 lark-cli 时才会踩到。

---

## 夜间 RSI（自我改进）

每天本地 00:00 跑一轮「度量 → 归类失败码 → 写提案 →（周末才）落地」。它与中午的超期收口是**两条独立任务**：
收口会给需求方发消息（深夜发即打扰），RSI 只产出给 owner 看的提案。配置项 `schedule.rsiCron`，默认 `0 0 * * *`。

三个命令都是确定性的，判断只发生在夜里那一次 LLM 回合里：

| 命令 | 作用 |
| --- | --- |
| `wishing-well report --wish-id <id> --outcome <progress\|waiting\|ready\|blocked\|failed\|dropped> [--evidence …] [--needs person\|data\|ci] [--reply …]` | 报一条需求的执行结果：写表 + 追加 `rsi/observations.jsonl`。同一个 outcome 重复报会返回 `recorded:false, noProgress:true` |
| `wishing-well reflect [--window-hours 24]` | 打印可复算的度量：轮次 p50/p95/max、判否比、退避清单、待验收清单。**零 LLM** |
| `wishing-well playbook --class a\|b\|c\|d [--show \| --text … --evidence … \| --rollback <备份>]` | 某类任务的经验文件：只追加、写前自动备份、6KB 上限、可回滚 |

护栏（缺一条，RSI 就退化成自我欺骗）：

- **不学单例**：同一个失败码出现 ≥2 次才允许改经验，1 次只记录。
- **只追加**：经验文件不许重写、不许删除；`d` 类（判断/咨询）永远不许改，它没有验证信号。
- **变异要在没活的时候落地**：夜里若还有「进行中 / 待验收」，本轮只分析不落地（输出 `mutation.deferred`）。
- **指标不可自述**：`--outcome ready` 不带 `--evidence` 会被标 `unverified`，不进效果指标。
- **一次最多一个变异**，7 天没往期望方向动就回滚。

同一批还修了两处空转：

- 「进行中」超过 2 小时没有真进展的行，`pool` 会标 `[BACKOFF]`，`pool --pick` 直接跳过它 —— 用来终止「每 5 分钟重写同一条」。
- 停滞判定不再看「最近回复时间」，改看「最近进展时刻」；否则写一句没有进展的回复就能把停滞永久压住。

## 许可证

MIT，见 [LICENSE](./LICENSE)。
