# 00 — 环境探索报告（Environment Discovery）

| 项目 | 内容 |
|---|---|
| 文档编号 | SPEC-AIM-00 |
| 状态 | **Draft 0.1**（阶段 A 只读探索产出，待用户确认） |
| 上游需求 | Agent-Issue-Manager-技术需求文档-v1.1.md §0 阶段 A、R16、§17.1 |
| 探索日期 | 2026-11-02（Asia/Shanghai） |
| 探索性质 | **只读**。未发送测试聊天、未建表、未启动业务任务、未安装/升级软件、未修改既有 Agent 配置、未启用定时器 |
| 证据等级 | `verified` = 本次实测命令输出；`inferred` = 由已验证事实合理推断但未直接验证；`unverified` = 未验证，禁止当作事实使用 |

> **读法约定**：本文所有"已验证"结论均附可复现命令。凡未亲自运行过的，一律标注 `unverified`，不得作为 specs 其他章节的设计前提。

---

## 1. 执行摘要

本机是 WSL2（Ubuntu 22.04.5，内核 6.18.54.1-microsoft-standard-WSL2），用户 `dp`（uid=1000，属 sudo 与 docker 组）。系统内**同时存在**两套 Agent 运行时，且都已在 systemd user 层常驻：

- **DeepSeek Harness（DSH）** 0.2.1-rc.5，源码 checkout 在 `$HOME/.openclaw/workspace/deepseek-harness`，profile 有三个：`web`、`finance`、`headless`。
- **OpenClaw** 2026.8.1 (ea80657)，Feishu 渠道已 `connected`，Gateway 常驻 18789。

关键正面发现（直接影响 specs 可实施性）：

1. **飞书多维表格能力已经存在且成熟**：`lark-cli` 1.0.93 提供 `base` 域完整命令面，含 `+record-batch-create`、`+record-update`、**`+record-upsert`**、`+field-list`、`+role-*`、`+advperm-*`。需求文档 §10.3 曾假定"原生创建幂等参数是否存在未经核实"——**现已核实：`+record-upsert` 存在**，需进一步验证其幂等语义（见 §7 未知项 U-04）。
2. **DSH 有真实非交互 CLI**：`dsh headless "<task>"` 可"answer one task, print the result, and exit"。需求文档 §9.3 严禁凭空发明 `dsh run`——本报告确认**不存在 `dsh run`**，真实入口是 `headless` app 与 `--resume <session>`。
3. **DSH 侧原线程主动投递已具备**：`@xmanrui/dsh-im` 5.3.0 的 `PROACTIVE_DELIVERY.md` 明确支持"没有用户新消息的情况下主动发消息"，调用凭据是稳定的 `{botId, targetId}`，且提供 HTTP POST / `ctx.dshIm.send()` / Connection RPC 三种入口。这直接满足 R09／§5.5 的"后台变化通过已验证的原 Agent 回复接口进入原线程"。
4. **OpenClaw 侧原线程投递需要受控包装**：`openclaw agent` 参数中 `--deliver` **默认 false**，且执行器调用明确禁止自动投递到聊天（§9.4）。因此 OpenClaw 侧的后台原线程反馈必须由 Reply Adapter 显式控制。
5. **调度载体已就位**：systemd --user **running**，已有 11 个 user 服务在跑，模式可直接复用（参见 §4）。`crontab` 亦存在且有 6 条既有任务。

关键风险发现：

- **旧扫描器/旧定时机制真实存在且正在运行**：OpenClaw automations 有 **13 个 job** 启用中，其中多条是"XX数据看板每日刷新"（cron 10:30/10:40/10:45/10:50 等）。这正是需求文档 R24 与 §14.3 第 5 条要求核对并切换所有权的对象。**切换前必须先盘点，否则必然双派。**
- **OpenClaw Feishu 渠道 `tools.bitable` 当前为 `false`**：即 OpenClaw 的 Agent 当前并未开启多维表格工具。B 实例若要用表，必须显式开启并做权限验证。
- **目标目录 `$HOME/agent_issue_manager` 为空且非 git 仓库**：属全新项目，无历史包袱，但也无既有 specs 规范可继承（需求文档 §0 阶段 B 允许"仓库已有 specs 规范则沿用"——此处没有，故采用本文档 §0 指定的 10 文件结构）。

---

## 2. 主机与运行环境

| 项 | 值 | 证据等级 | 证据 |
|---|---|---|---|
| 发行版 | Ubuntu 22.04.5 LTS | verified | `cat /etc/os-release` |
| 内核 | 6.18.54.1-microsoft-standard-WSL2 | verified | `uname -a` |
| 主机名 | SilverstoneRT | verified | `uname -a` |
| 架构 | x86_64 | verified | `uname -a` |
| 运行账户 | `dp`，uid=1000，gid=1000 | verified | `id` |
| 附加组 | adm, dialout, cdrom, floppy, sudo, audio, dip, video, plugdev, netdev, docker | verified | `id` |
| Node.js | v24.18.0 | verified | `node -v` |
| npm | 11.17.0 | verified | `npm -v` |
| pnpm | 11.28.5（另见 `$HOME/.local/share/pnpm/.tools/pnpm/11.28.5`） | verified | `ps aux`、`ls` |
| Python | 3.10.12 | verified | `python3 -V` |
| systemd | `systemctl is-system-running` → `running`；`--user` 亦 running | verified | `systemctl is-system-running` |
| cron | `/usr/bin/crontab` 存在，当前用户有 6 条任务 | verified | `crontab -l` |

**安全相关观察**：`dp` 用户属 `sudo` 与 `docker` 组。需求文档 §12.1 第 4 条要求"服务以必要的普通 WSL 用户运行，避免不必要的管理员身份"。规范：AIM 服务以 `dp` 普通身份运行，**不得**要求 sudo；`docker` 组身份属既有环境事实，不在本项目扩权范围内。

---

## 3. 两套 Agent 运行时

### 3.1 DeepSeek Harness（DSH）

| 项 | 值 | 证据等级 | 证据 |
|---|---|---|---|
| 版本 | 0.2.1-rc.5 | verified | `node .../@deepseek-ai/dsh/lib/bin.js --version` |
| 包位置 | `$HOME/.dsh/profiles/node_modules/@deepseek-ai/dsh` | verified | `find` |
| 入口 | `lib/bin.js`（bin 名 `dsh`） | verified | `package.json` |
| **CLI 不在 PATH** | `dsh: command not found`；`$HOME/.npm-global/bin` 只有 claude/pnpm/pnpx | verified | `which dsh` |
| 源码 checkout | `$HOME/.openclaw/workspace/deepseek-harness` | verified | runtime context |
| Web GUI | `http://127.0.0.1:3080` | verified | runtime context |

**DSH CLI 真实能力**（`--help` 原文）：

```
Usage: dsh [--profile] <name> [options] [app-args...]
       dsh plugin --profile <name> <pnpm-args...>

Options:
  --profile <name>               the profile under $DSH_HOME/profiles to boot
  --from-default-profile <name>  replace a custom profile with a fresh copy
  --patch <path>                 extra patch-list overlay (repeatable)
  --dump-config                  print the composed profile tree and exit
  --dump-config-schema           print JSON Schema for profile entries
  --dump-default-config          print the profile tree without user layer

Examples:
  dsh web                                   boot the web profile
  dsh headless "run the tests"              answer one task, print the result, and exit
  dsh tui --patch ./extra.yml               boot a custom profile with one extra overlay
  dsh tui --resume <session>                arguments after the launcher flags reach the app
  dsh plugin --profile tui add <package>    install a plugin into the tui profile
```

> **对 §9.3 的直接结论**：需求文档禁止发明 `dsh run`。**本机不存在 `dsh run`**。可用于执行的候选入口是：(a) `dsh headless "<task>"`（一次性任务、打印结果即退出）；(b) app 级 `--resume <session>`。候选 (b) 的完整参数面与"是否返回持久 task ID、是否可查询状态、是否可取消"**尚未验证**，见 U-01。

**profile 清单**（`ls ~/.dsh/profiles`）：`finance`、`headless`、`web`（另有 `node_modules` 共享目录）。

| profile | 组成（`dsh.profile.bundles`） | 用途 |
|---|---|---|
| `web` | @deepseek-ai/dsh-base, dsh-web-app, @dsh-external/dsh-super-injector, @xmanrui/dsh-im, @linxin666/dsh-web-all, @zseven-w/dsh-openpencil, @modusensus/dsh-mneme | 主 Web 实例，**含飞书 IM 桥** |
| `finance` | @deepseek-ai/dsh-base, dsh-web-app, finance-core, finance-lark, finance-console, @xmanrui/dsh-im, dsh-plugin-automations, @a9i5k4/dsh-auto-memory | Fi-LANCE 财务专用实例，端口 3180 |
| `headless` | @deepseek-ai/dsh-base, @deepseek-ai/dsh-headless | 无头执行，`patchReload: startup` |

**运行中的 DSH 进程**（`ps aux`）：

- pid 937890/937915：`pnpm dsh web`（主实例）
- pid 937897/937922：`pnpm dsh --profile finance --port 3180`（Fi-LANCE 实例）

> **重要**：`web` 与 `finance` 都已长期占用。AIM 的 DSH 执行器**必须使用独立执行 Session**（§9.3），不得复用或污染这两个既有的用户聊天 Session。

### 3.2 OpenClaw

| 项 | 值 | 证据等级 | 证据 |
|---|---|---|---|
| 版本 | 2026.8.1 (ea80657) | verified | `openclaw --version` |
| 二进制 | `$HOME/.nvm/versions/node/v24.18.0/bin/openclaw` | verified | `which openclaw` |
| 状态目录 | `~/.openclaw`（含 agents, credentials, cron, flows, gateway, logs, memory, openclaw.json 等） | verified | `ls ~/.openclaw` |
| Gateway | `ws://127.0.0.1:18789`，loopback，auth token，reachable 557ms | verified | `openclaw status` |
| Gateway 服务 | systemd user installed · enabled · running (pid 429) | verified | `openclaw status` |
| Agents | **2 个**，默认 `main`；sessions 85 | verified | `openclaw status` |
| 默认 Agent 模型 | `example/example-model` | verified | `openclaw agents list` |
| main Agent workspace | `~/.openclaw/workspace` | verified | `openclaw agents list` |
| 身份 | 🦞 小王虾 (Little Wang's Lobster)，源 `IDENTITY.md` | verified | `openclaw agents list` |
| 路由规则 | 0 条（默认路由） | verified | `openclaw agents list` |
| 第二 Agent | **存在但未在 `agents list` 展开**（status 报 "Agents 2"，list 只显式展示 main） | ⚠️ **待验证 U-02** | 两条输出不一致 |

**OpenClaw CLI 关键命令面**（`--help` 原文摘录），对适配器设计有直接影响：

- `agent *` — Run an agent turn via the Gateway (use `--local` for embedded)。参数含 `--agent <id>`、`--session-id`、`--session-key`、`--json`、`--message-file <path>`（max 4 MiB）、`--timeout <seconds>`（默认 600）、**`--deliver`（默认 false）**、`--model`、`--thinking <level>`。
- `cron * / automations *` — add/disable/edit/enable/get/list/rm/run/runs/scratch/show/status。**这是 R24 的旧扫描器候选**。
- `daemon *` — Manage the Gateway service (launchd/systemd/schtasks)。
- `backup *` — Create, verify, and restore backup archives and **SQLite snapshots**。
- `database *` — Inspect shared-state schema compatibility and **write ownership**（对 R24 所有权核对直接有用）。
- `audit` — Inspect activity records and **exact-run identity context**（对 §13 审计有参考价值）。
- `channels *` — add/list/login/logout/status/**dead-letters**（dead-letters 对 §10.8 乱序/失败事件处理有参考价值）。

> **对 §9.4 的直接结论**：OpenClaw 提供真实 Gateway 入口与 `--session-id`/`--session-key`。但"是否具备持久任务 ID、原生幂等、可靠取消"**没有得到任何证据**，`--deliver` 默认 false 亦符合规范要求（执行器调用不得自动投递到聊天）。禁止仅凭"能跑一次对话"就宣称具备这些保证。

### 3.3 飞书（Lark/Feishu）接入

#### 3.3.1 lark-cli（多维表格能力的真实载体）

| 项 | 值 | 证据等级 | 证据 |
|---|---|---|---|
| 版本 | 1.0.93 | verified | `lark-cli --version` |
| 路径 | `$HOME/.nvm/versions/node/v24.18.0/bin/lark-cli` → `lark-cli.real` | verified | `ls -la` |
| 风险分级 | 每个命令自报 `read \| write \| high-risk-write`；high-risk-write 需 `--yes` | verified | `lark-cli --help` |
| 干跑 | `--dry-run` 预览请求，不执行 | verified | `lark-cli --help` |
| 输出过滤 | `--jq <expr>` | verified | `lark-cli --help` |

`base` 域命令面（`lark-cli base --help`，与 AIM 直接相关的）：

| 命令 | 对 AIM 的用途 | 风险级 |
|---|---|---|
| `+record-batch-create` | 建正式工单（首版入表主路径） | write |
| `+record-update` / `+record-batch-update` | 系统字段回写 | write |
| **`+record-upsert`** | **Create or update a record** — §10.3 可靠创建的核心 | write |
| `+record-list` / `+record-search` / `+record-get` | 每日扫描、按键核对、找回远端 record ID | read |
| `+record-history-list` | 变更历史，对 §6.4 冲突协议与 A33 有用 | read |
| `+field-list` / `+field-get` / `+field-search-options` | 字段字典核对、写前确认可写字段、枚举校验 | read |
| `+field-create` / `+field-update` / `+field-delete` | 安装期建 Schema（§9.6 要求安装步骤，非运行期） | write |
| `+role-*` / `+advperm-*` | **字段权限保护**（§6.4 第 1 条、A34 的关键前提） | write |
| `+view-*` | 建议视图建设（§6.1） | write |
| `+table-create` | 安装期建表 | write |
| `+record-share-link-create` | 交付链接类结果 | write |
| `+record-upload-attachment` / `+record-download-attachment` | file 类交付物（R26） | write/read |
| `+dashboard-*` | 看板类交付 | write |

`+record-batch-create` 的官方 Tips（**已实测输出，直接决定契约设计**）：

- "Batch create supports **max 200 records per call**"。
- "Before writing, use `+field-list` to confirm real writable fields; **do not write system fields, formula, lookup, or attachment fields** as normal CellValue"。
- CellValue 形状：text → `"text"`；number → `12.5`；select → `["Todo"]`（multiple=false 时数组仅一项）；datetime → `"2026-03-24 10:00"`；checkbox → `true/false`；user/group/link → `[{"id":"ou_xxx"}]`。
- "Do not guess user/chat/linked-record IDs... resolve them first"。

> **对 §6.2 的直接结论**：字段字典中的"日期时间"裸字符串形状是 `"YYYY-MM-DD HH:mm"`（**不带时区**）。这与 §11.3 "所有持久时间统一 UTC 或带时区 RFC 3339"存在**真实张力**：本地库用 RFC 3339，表内用本地墙上时间。该差异必须在 03/04 显式定义转换边界，不能静默处理。

#### 3.3.2 DSH 侧飞书桥（dsh-im）

| 项 | 值 | 证据等级 | 证据 |
|---|---|---|---|
| 插件 | `@xmanrui/dsh-im` 5.3.0，MIT | verified | `package.json` |
| 支持渠道 | 微信/飞书/企微/钉钉/QQ/Telegram/WhatsApp/Slack/Discord/Matrix | verified | `package.json` description |
| **主动投递** | 9 个内置渠道全支持；无用户新消息也可发 | verified | `PROACTIVE_DELIVERY.md` |
| 调用凭据 | 稳定 `{botId, targetId}`；不需保存 sessionId/消息 ID/临时 Webhook | verified | `PROACTIVE_DELIVERY.md` |
| 入口 | HTTP POST / `ctx.dshIm.send()` / Connection RPC `message.send` | verified | `PROACTIVE_DELIVERY.md` |
| targetId 规则 | 1–128 字符，同 bot 内唯一，保存后不可修改 | verified | `PROACTIVE_DELIVERY.md` |
| 语义边界 | "测试成功表示平台发送接口已接受请求，**不代表消息已经被阅读**" | verified | `PROACTIVE_DELIVERY.md` |

**实例注册状态**（`~/.dsh/integrations/dsh-feishu/`）：

- `config.json` 内容为 `{"version": 2, "bots": []}` —— **web profile 的 dsh-feishu 集成当前未注册任何 bot**。
- 但 `bots/bot_26e9a062311849a79dc13172161a52a0/state.json` 存在且有会话映射，含 `sessions`（`p2p:ou_3598...`、`group:oc_4c44...`）与 `seenMessageIds`（5 条）。
- `config.json.bak-20260903-175404` 存在 → 配置曾被修改过。

> **解读与保留**：`bots: []` 与存在 bot state 目录**相互矛盾**。合理解释是该 state 属更早配置的残留，或配置在别处（如 profile 层 patch）注入。**此项未坐实，列为 U-03**。若 DSH 侧主动投递实际不可用，则 R09／§5.5 在 A 实例上无法闭环——这正是 §9.6 要求"必须在 specs 提出最小桥接扩展"的情形。

#### 3.3.3 OpenClaw 侧飞书渠道

| 项 | 值 | 证据等级 | 证据 |
|---|---|---|---|
| 状态 | enabled, configured, **running, connected** | verified | `openclaw channels status` |
| appId | `cli_a92fcc4d2338dbdb` | verified | `openclaw config get channels.feishu` |
| appSecret | `{"source":"file","provider":"filemain","id":"__OPENCLAW_REDACTED__"}` — **凭据引用，非明文** | verified | 同上 |
| domain | `feishu` | verified | 同上 |
| 连接模式 | **websocket** | verified | 同上 |
| DM 策略 | `open`，allowFrom 含 `ou_e13897ecda69a7c5dcec903e3dc30fd2` 与 `*` | verified | 同上 |
| 群策略 | `open`，groupAllowFrom 同上 | verified | 同上 |
| **`tools.bitable`** | **`false`** — 多维表格工具未开启 | verified | 同上 |
| requireMention | `true` | verified | 同上 |
| streaming.mode | `off` | verified | 同上 |
| webhookPath | `/feishu/events` | verified | 同上 |

> **对 §12.1 的直接结论**：凭据以**引用**形式存储（`source: file`），符合 §12.1 第 3 条"通过引用注入"。这是本环境已有的正确实践，specs 应沿用而非另造。
> **对 B 实例的直接结论**：`tools.bitable=false` 意味着 OpenClaw Agent 目前**不能**直接操作多维表格。B 实例的 bitable 访问须走 `lark-cli` 而非 OpenClaw 内置工具（或显式开启该开关并重新验证权限）。

---

## 4. 服务管理、定时与既有后台工作

### 4.1 systemd user 服务（`systemctl --user list-units --type=service`）

| 服务 | 状态 | 与 AIM 关系 |
|---|---|---|
| `dsh-web.service` | active running | DSH 主 Web 实例（**A 实例宿主**） |
| `dsh-finance.service` | active running | DSH finance profile :3180 |
| `dsh-finance-sidecar.service` | active running | Fi-LANCE Impala sidecar :8391 |
| `dsh-finance-script-sidecar.service` | active running | Fi-LANCE Python 脚本执行器 :8392 |
| `openclaw-gateway.service` | active running | OpenClaw Gateway :18789（**B 实例宿主**） |
| `hermes-*` (2) | active running | 无关 |
| `fw-server` / `pricing-fin` | active running | 无关 |

**`dsh-web.service` 单元原文**（服务管理模式的可复用样板）：

```ini
[Unit]
Description=DeepSeek Harness Web UI
After=network.target

[Service]
Type=simple
WorkingDirectory=$HOME/.openclaw/workspace/deepseek-harness
ExecStart=$HOME/.npm-global/bin/pnpm dsh web
Environment=PATH=$HOME/.nvm/versions/node/v24.18.0/bin:/usr/local/bin:/usr/bin:/bin
Environment=NVM_DIR=$HOME/.nvm
Restart=always
RestartSec=10
StandardOutput=append:/tmp/dsh-web.log
StandardError=append:/tmp/dsh-web.log

[Install]
WantedBy=default.target
```

> **对 §11.4 的直接结论**：需求文档说"默认本地服务由 WSL 中可用的服务管理器保持运行；若 systemd 不可用，使用已验证的替代方案"。**本机 systemd --user 可用且已在用**，因此**无需**启用替代方案。AIM 服务应新增 `aim-dsh.service` / `aim-openclaw.service`（或单服务双实例配置），模式照抄上述样板，**不**触碰任何既有 unit。

### 4.2 既有 cron（`crontab -l`，用户 dp）

| 计划 | 命令 | 与 AIM 关系 |
|---|---|---|
| `0 15 * * *` | `daily-joke.sh` | 无关 |
| `30 18 * * *` | `daily-pun.sh` + `offline-reminder.sh` | 无关 |
| `0 10 * * *` | `send-digest.sh` | 无关 |
| `*/15 11-13 * * *` | `publish_volume_guarantee.py --if-newer` | ⚠️ 保量分析发布兜底，**业务任务** |
| `40 10 * * *` | `restaurant_abuse/push_to_feishu.py --days 3` | ⚠️ 餐食异常检测，**业务任务** |
| `0 10 2 5 *` ×2 | 财务结算/国际毕业价任务 | 年度一次性 |

### 4.3 OpenClaw automations（`openclaw cron list`）—— **R24 的主要对象**

`openclaw automations status`：`{"enabled": true, "triggersEnabled": true, "storage": "sqlite", "jobs": 13}`。

已识别 job（节选，均为 `Asia/Shanghai`）：

| 名称 | 计划 | 目标 | 投递 |
|---|---|---|---|
| Heartbeat (main) | every 30m | main | not requested |
| Skill collection review | every 7d | main | not requested（**error 8x**） |
| Memory Dreaming Promotion | `0 3 * * *` | isolated | not requested |
| 每月最后一个工作日汇报 | `30 9 26-31 * 1-5` | isolated | feishu:oc_75f6... |
| DC中信权益包看板每日刷新 | `30 10 * * *` | isolated | feishu:ou_e138... |
| AACP数据看板每日刷新 | `40 10 * * *` | isolated | feishu:ou_e138... |
| CCB Hotel Dashboard Daily | `45 10 * * *` | isolated | feishu:oc_446d... |
| UEP数据看板每日刷新 | `50 10 * * *` | isolated | feishu:ou_e138... |
| 高铁休息室异常检测 | `0 11 * * *` | isolated | feishu:ou_e138... |
| 指标日表结算编号无匹配 | `0 12 * * 5` | isolated | feishu:oc_c1f2... |
| （另 3 条，输出被截断） | — | — | — |

> **这是本项目最重要的风险发现**。至少 5 条 automations 是**看板类业务任务**，且都通过 `announce -> feishu:<id>` **直接投递到飞书**。需求文档 R24 与 §14.3 第 5 条要求："记录旧扫描器已领取和正在运行的任务；停止旧的新领取逻辑……不能双写双派"。§17.4 更把"旧新扫描器抢同一任务"列为**必须阻止上线的条件**。
>
> **规范结论**：AIM 的 B 实例接入前，必须产出这 13 条 job 的**逐条处置清单**（保留／迁移／停用），并证明没有一条同时被两套机制领取。此工作属 M0/M4 的硬前置，不可跳过。

---

## 5. 目标工作目录与交付形态

| 项 | 值 | 证据等级 |
|---|---|---|
| 工作目录 | `$HOME/agent_issue_manager` | verified |
| 当前内容 | **空目录**（仅 `. ` 与 `..`） | verified |
| git 仓库 | **否**（`fatal: not a git repository`） | verified |
| 既有 specs 规范 | 本仓库无；参照项目 `/mnt/c/fmj/filance/docs/specs/` 有 SPEC-01~19 编号制 | verified |
| DSH profile 用于 AIM | 待定；现有三个 profile 均已被占用，建议新增 `aim` profile | 建议 |

**参照项目的 specs 规范**（`/mnt/c/fmj/filance/docs/README.md`、`SPEC-19`）：编号 `SPEC-NN`、状态字段形如 "Implemented 0.2"、"Draft 0.1"、章节含目标/非目标/术语/FR 编号/证据表。需求文档 §0 阶段 B 指定的 10 文件结构（`00-environment-discovery.md` … `09-decisions-and-questions.md`）与之一致，故**沿用 §0 指定结构**，不另立编号体系。

---

## 6. 能力矩阵

| 能力 | 需求条目 | 现状 | 证据等级 | 结论 |
|---|---|---|---|---|
| DSH 非交互执行 | R07, §9.3 | `dsh headless "<task>"` 存在 | verified（存在性） | 可用，但状态/取消/幂等**未验证** |
| DSH 会话恢复 | §9.3 | `dsh tui --resume <session>` 见 help | verified（存在性） | 参数面未验证 |
| DSH 独立执行 Session | §9.3 | profile 机制天然支持独立进程 | inferred | 需实测隔离性 |
| DSH 原线程主动投递 | R09, §5.5 | dsh-im 5.3.0 PROACTIVE_DELIVERY | verified（文档） | 可用性待 U-03 坐实 |
| OpenClaw 执行 | R07, §9.4 | `openclaw agent --json --session-id` | verified（存在性） | 状态/取消/幂等**未验证** |
| OpenClaw Gateway | §9.4 | ws://127.0.0.1:18789 可达 | verified | 可用 |
| OpenClaw 原线程回复 | R09, §9.6 | `--deliver` 默认 false | verified | **需受控包装** |
| OpenClaw 定时 | §11.4, R24 | 13 jobs 已启用 | verified | **只能作单一触发源，须先盘点** |
| 飞书表读写 | R12, §10.3 | lark-cli base 域完整 | verified | 可用 |
| 飞书原生 upsert | §10.3 | `+record-upsert` 存在 | verified（存在性） | **幂等语义待验证 U-04** |
| 飞书字段权限 | §6.4 | `+role-*`/`+advperm-*` 存在 | verified（存在性） | 可用，实测待办 |
| 飞书分页 | §9.6 | `+record-list` 存在 | verified（存在性） | 页大小/上限待实测 |
| 服务管理 | §11.4 | systemd --user running | verified | 可用 |
| 本地事务库 | R12 | SQLite（node v24 内置 `node:sqlite`） | inferred | 需选型确认 |

---

## 7. 未知项与阻塞项（供 09-decisions-and-questions.md 汇总）

| ID | 未知项 | 影响 | 最小验证方式 | 阻塞级别 |
|---|---|---|---|---|
| U-01 | DSH `headless`/`--resume` 是否返回持久 task ID、可否查询状态与取消 | 决定 A 实例能否满足 §9.1 `lookupByKey`/`getStatus`/`cancel`，直接决定 A21/A26 | 在测试 profile 跑一次 `dsh headless` 并检查是否有可查询句柄 | **高** |
| U-02 | OpenClaw 第二个 Agent 是谁（status 报 2，list 只展示 main） | 决定 B 实例绑定哪个 Agent，避免绑错 | `openclaw agents list --json`、查 `~/.openclaw/agents` | 中 |
| U-03 | DSH 侧 dsh-feishu `bots: []` 与既有 bot state 矛盾，主动投递是否真可用 | 决定 A 实例 R09 闭环是否成立 | 查 profile patch 层配置；对齐一套测试 bot+target | **高** |
| U-04 | `+record-upsert` 的幂等语义与作用域（是否按键、键是什么） | 决定 §10.3 是否可使用原生幂等参数 | `lark-cli schema base...upsert` + 测试 Base 实测 | **高** |
| U-05 | 飞书表 API 的实际限流额度与批量上限（已知 batch-create ≤200） | 决定 04 的分页/退避参数 | 官方文档 + 测试 Base 压测 | 中 |
| U-06 | 两实例的正式 Base/表位置、拥有者、字段权限方案 | 决定 03 字段映射与隔离方案 | 用户确认（§17.3 第 1 条） | **高** |
| U-07 | 13 条 OpenClaw automations 的逐条处置（保留/迁移/停用） | R24 硬前置，影响上线阻塞条件 | 逐条读 `openclaw cron get <id>` | **高** |
| U-08 | 两实例是否共用可写数据集/看板/目录/限流预算 | 决定 §10.5 资源锁是否需跨实例 | 环境核对 + 用户确认 | 中 |
| U-09 | WSL 休眠/唤醒的可观察中断方式 | 决定 §11.3 补偿逻辑与 A35 | 查 systemd 日志与 uptime 语义 | 中 |
| U-10 | 凭据存放的具体 provider（OpenClaw 用 `filemain`）在 DSH 侧对应物 | 决定 §12.1 凭据引用统一方案 | 查 `~/.dsh/credentials` 或等价物 | 中 |
| U-11 | SQLite 驱动的选型与 **WAL 模式下的一致性备份方式**（不可直接拷贝活动库文件） | 决定 `core/store` 依赖与 §14.5 备份实现 | 选型实测 + 备份/恢复演练 | 中 |

---

## 8. 本次探索的边界声明

严格遵守需求文档 §0 阶段 A 的只读约束：

- **未**发送任何测试聊天消息。
- **未**创建、修改、删除任何飞书表格或记录。
- **未**启动任何真实业务任务。
- **未**安装或升级任何软件。
- **未**修改任何既有 Agent 配置（`openclaw config get` 为只读；`~/.dsh/.../config.json` 未写入）。
- **未**启用、禁用或修改任何定时器。
- **未**执行任何写操作（`lark-cli` 全部调用为 `--help`/`--version` 形式）。
- 读取配置时对凭据做了脱敏；本文不含任何密钥明文。

**未覆盖**：由于探索只读且不改配置，`+record-upsert` 幂等语义、飞书限流额度、DSH headless 句柄语义、OpenClaw 取消语义等**必须通过测试资源实测**的项目，本文只标注为待验证，未作任何断言。
