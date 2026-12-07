# Hermes 命令面（静态源码阅读结果）

> **这份文档怎么来的**：全部结论来自**静态读源码**，从未执行过任何 `hermes` 命令
> （本机 gateway 在跑，执行会真的拉起任务）。行号即证据，可回源复核。
> 标注为「未找到」的条目是**真的没查到这个能力**，不是没查到。

## 为什么要记这一份

Agent Wishing Well 的宿主适配器契约（`src/hosts/types.ts`）是从 OpenClaw 的能力切出来的。
Hermes 的命令面在三个地方和 OpenClaw **结构性不同**，照搬会直接出错，所以单列一份。

## 0. 入口与环境

真实入口链（`~/.hermes/bin/hermes` **不存在**，那里只有一个 38MB 的 `tirith` 二进制）：

```
~/.local/bin/hermes  (69 字节)
  └─ exec ~/.hermes/hermes-agent/.hermes/bin/hermes  (7559 字节)
```

> 上面是读源码时的实测环境（`~` 为当时用户的家目录）；不同安装方式路径会不同，
> 用 `command -v hermes` + `ls -l` 自己跟一遍再改配置。

| 变量 | 语义 | 证据 |
|---|---|---|
| `PYTHONHOME` / `PYTHONPATH` | 启动器主动 `pop` 掉 —— **不该设** | 启动器第 4-5 行 |
| `HERMES_HOME` | 可选；非默认 home 必须显式设，否则会 warn | `hermes_constants.py:194-201` |
| `HERMES_KANBAN_BOARD` | board 优先级：`--board` 参数 > 该 env > `HERMES_KANBAN_DB` > `<root>/kanban/current` > `"default"` | `kanban_db.py:5,424,445`；`kanban_parser.py:467-474` |
| `HERMES_PROFILE` | `--mine` 过滤、comment/attach 的默认作者 | `kanban_parser.py:235,283,291` |

**不对称（重点）**：board 的 `--board` 必须写在动词**之前**（`hermes kanban --board <slug> list`），
且它会为本次调用 pin `HERMES_KANBAN_BOARD` —— 若外部环境已继承该变量，省略 `--board` **不会**回落到 `current` 文件。

## 1. cron

### 创建

`hermes cron create <schedule> [prompt]`（别名 `add`）。

- **schedule 与 prompt 都是位置参数**（`subcommands/cron.py:40`、`:41-42`）
- 时区参数名 `--timezone`，值 IANA（`:101-104`）；名字 `--name`（`:43`）
- **没有 `--json`** —— 本模块只 import 了 `add_accept_hooks_flag`（`:8`）；`--json` 的共享助手 `add_json_flag` 在
  `subcommands/_shared.py:24-26`，被 config/plugins/computer_use/verify 使用，**cron 没用**
- **没有任何幂等键** —— create 参数表（`:38-118`）与 authored 字段表（`cron/job_definition.py:13-19`）里都没有

> **结论**：重复执行 `hermes cron create` 会**重复建 job**。适配器的 `ensure` 必须「先 list 查、没有才 create」，
> 不能像 OpenClaw 那样只 `add`。

### 列表

`hermes cron list [--all]`。**没有 `--json`**，输出是人类可读文本（`subcommands/cron.py:35-36`）。

格式串逐字（`hermes_cli/cron.py:200-206`、`:230-262`）：

```python
print(f"  {color(job.get('id', '?'), Colors.YELLOW)} {color(*badge)}")
for label, value in _job_rows(job):
    print(f"    {label + ':':<11}{value}")
```

即：**任务块首行 = 两个空格 + job id + 空格 + 徽章**，后续行 = **四个空格 + 标签左对齐 11 字符 + 值**。

- 徽章只有四种：`[active]` / `[paused]` / `[disabled]` / `[completed]`（`:174`、`:203-204`）
- `color()` 会插入 ANSI 转义码 → **解析前必须先剥 ANSI**
- 行标签全集（`:257-262` 为主，可选行 `:248-256`）：
  `Name` / `Schedule` / `Next run` / `Deliver`，以及可选 `Skills` / `Script` / `Monitor` / `Changed` / `Mode` /
  `Timezone` / `Grace` / `Workdir` / `Python` / `Last run` / `Dispatch` / `Execution`
- `Schedule` 行的值是 `schedule_display`（`:261`）—— **不保证是原始 cron 表达式**
- **没有 prompt 行** → 消息内容在 list 输出里**拿不到**
- 不加 `--all` 时 `enabled=false` 的 job 会被过滤（`:181-186`）

### 删除

`hermes cron remove <job_id>`（别名 `rm` / `delete`，`subcommands/cron.py:206-208`），位置参数，要**真 job id**。
别和 `hermes cron cancel <job_id>` 混：后者只停当前在跑的那一次（`:200-202`）。

## 2. kanban

### 创建 —— ⚠️ 这里有个会真的拉起进程的坑

`hermes kanban create <title> [flags]`（`kanban_parser.py:160-221`）。

```python
VALID_INITIAL_STATUSES = {"running", "blocked"}   # kanban_db.py:108
```

**只有这两个值能用来建卡**，传别的值直接 `ValueError`（`kanban_db.py:1196-1197`）。
而 `running` 落在 dispatcher 的清扫集合 `status IN ('running','ready','review')` 里（`kanban_db_dispatch.py:1460`），
**建一张 running 卡可能真的把 agent 拉起来**。

安全通路是 `--triage`（`kanban_parser.py:179-180`），它是独立 flag，绕开这个集合。
另外 dispatcher 的认领 SQL 带 `AND assignee IS NOT NULL`（`kanban_db_dispatch.py:1794`）——
**没有 assignee 的卡不会被拉起**。

> **对适配器的硬约束**：建卡一律 `--triage`，永不使用 `--initial-status`，永不写 `--assignee`。

**幂等**：`--idempotency-key K` —— 已有同 key 且未归档的卡就直接返回它的 id
（`kanban_parser.py:181-183`；实现 `kanban_db.py:1227-1231`）。✅ 这一条 Hermes 比 OpenClaw 还强。

**卡上没有标签概念** —— `--json` 输出的键里没有 tags/labels（`kanban_output.py:16-22`）。

### 移动 —— 每个目标列一个独立动词

不是「一个 `move` 加 `--status`」。合法状态集合 = `{triage, todo, scheduled, ready, running, blocked, review, done}` + `archived`
（`kanban_workflow.py:114-124`、`:142`）。

| 目标状态 | 命令 | 证据 | 备注 |
|---|---|---|---|
| `ready` | `promote <id>` | `kanban_parser.py:350-356` | 会进派发清扫集合 |
| `running` | `claim <id>` | `:276-279` | ⚠️ **派发态** |
| `review` | `request-review <id>` | `:335-343` | ⚠️ **派发态** |
| `blocked` | `block <id>` | `:315-325` | |
| `scheduled` | `schedule <id>` | `:326-330` | |
| `done` | `complete <id>` | `:295-306` | |
| `triage` | —— | | **CLI 无动词** |
| `todo` | —— | | **CLI 无动词**（`specify`/`decompose` 是 triage→todo，方向相反） |
| `backlog` | —— | | **CLI 无动词** |

**派发态判据**：dispatcher 先把 todo 提成 ready，再原子认领 spawnable 的 `ready`/`review`，
条件是 **有 assignee 且无 claim 锁**（`kanban_db_dispatch.py:2371` 注释、`:1794` SQL）。
dispatcher 跑在 gateway 里，`kanban daemon` 已废弃（`kanban_parser.py:371-380`）。

### 列表

`hermes kanban list --json`（`kanban_parser.py:242`）。
每张卡的键（`kanban_output.py:16-22`，`:83-86` 另加 `skills`）：

```
id, title, body, assignee, status, priority, tenant, workspace_kind, workspace_path,
branch_name, project_id, created_by, created_at, started_at, completed_at, result,
skills, max_runtime_seconds, max_retries, model_override, provider_override, session_id,
workflow_template_id, current_step_key, completion_contract, last_failure_error
```

## 3. 通知

`hermes send -t <target> <message> [--json]`（注册于 `hermes_cli/main.py:3216-3217`，参数 `send_cmd.py:245-263`）。

- target 语法是**平台会话**，不是 Hermes 用户 id：`'platform'` | `'platform:chat_id'` |
  `'platform:chat_id:thread_id'` | `'platform:#channel-name'`（`:246-250`）
- **没有 markdown 开关**（未找到）→ 传 markdown 进去会当纯文本发
- **没有 `--dry-run`**（未找到）→ 做不到「只打印不投递」的联调
- 投递实现复用 gateway 平台凭据，不需要 LLM、不要求 gateway 在跑（`:233-241`、`:273-280`）

## 4. 这三条差异对 Agent Wishing Well 契约的影响

| # | 差异 | 对契约的冲击 |
|---|---|---|
| 1 | Hermes `cron list` **不打印消息内容**，也没有二进制 JSON | `SchedulerAdapter.list(): SchedulerSpec[]` 要求的 `message` **永远只能是空串**；`timeZone` 仅在有 `Timezone` 行时可选得到 |
| 2 | Hermes `cron` **没有幂等键** | `SchedulerSpec.id` 只能落在 `--name` 上，而 `remove` 要的是**另一个** job id → 适配器必须自己维护「稳定 id → 宿主句柄」的解析 |
| 3 | Hermes kanban **建卡只有 `running`/`blocked`，且 `running` 会拉起进程** | 不能照搬 OpenClaw 的「建卡时定状态」；必须「建到 triage + 用动词搬」，且**永不写 assignee** |

第 1、2 条同样适用于 OpenClaw（它的 `remove` 也曾把声明键当 Job id 用），
所以契约的真实边界是：**`list()` 只有 `id` 是各宿主都保证可靠的非空值，其余三个字段都是尽力而为。**
