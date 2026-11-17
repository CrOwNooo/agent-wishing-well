# Agent Issue Manager — 使用说明

一个把「一句话需求」变成「一张可追踪工单」并交给执行器完成的管理内核。

---

## 一、它解决什么问题

你对着飞书或命令行说一句话，剩下的它来做：

    proposal（提案）→ assessment（评估）→ admitted → issue（工单）
      → scheduled → dispatched → 执行器执行 → validated → COMPLETED

关键点在于**中间那道验收关卡**：执行器说自己干完了不算数，必须过校验器。这不是形式主义——实测中 DSH 执行失败时**退出码仍然是 0**，只看退出码会把失败当成功。

---

## 二、快速开始

```bash
cd $HOME/agent_issue_manager

# 0. 体检
node service/cli/aim.ts doctor

# 1. 提一个需求
node service/cli/aim.ts proposal create \
  --title "算术核验" \
  --description "计算 21 乘 2 的值并给出结果" \
  --category general \
  --acceptance "给出正确数值 42"

# 2. 评估（真实场景由评估器做，命令行由你决定）
node service/cli/aim.ts proposal assess --proposal-id <PID> --verdict ADMIT --rationale "可执行"

# 3. 准入 → 建单
node service/cli/aim.ts proposal admit --proposal-id <PID>

# 4. 排期 + 派发
node service/cli/aim.ts scheduler scan
node service/cli/aim.ts dispatcher tick --executor openclaw

# 5. 查看结果
node service/cli/aim.ts issue list
node service/cli/aim.ts issue get --issue-id <IID>

# 6. 人工验收（若需人工确认）
node service/cli/aim.ts issue accept --issue-id <IID>
```

---

## 三、命令一览

| 命令 | 作用 |
|---|---|
| `aim doctor` | 体检：配置 / 数据库 / 执行器 / 处理器 |
| `aim handlers` | 列出已注册的任务处理器 |
| `aim proposal create` | 提交需求 |
| `aim proposal assess` | 记录评估结论 |
| `aim proposal admit` | 准入建单（须先有 ADMIT） |
| `aim issue list` | 列出工单 |
| `aim issue get` | 查看单个工单 |
| `aim issue accept` | 人工验收通过 |
| `aim issue cancel` | 取消工单 |
| `aim scheduler scan` | 触发一次扫描（老化 + 容量 + 排期） |
| `aim dispatcher tick` | 派发一个可运行工单 |
| `aim tracker reconcile` | 对账在途运行 |
| `aim backup` | 一致性备份数据库 |

---

## 四、工单状态机

12 个状态，转换由状态机强制校验，非法转移直接抛错而不是静默写入。

    BACKLOG ──▶ SCHEDULED ──▶ DISPATCHING ──▶ RUNNING ──▶ VALIDATING
                    ▲                              │            │
                    │                              ▼            ├──▶ COMPLETED
                RETRY_WAIT ◀───────────────────────┘            └──▶ FAILED
                    ▲
    BLOCKED ────────┘   （提交结果不可知时进这里，等人工确认）

**最重要的一条**：`SUBMISSION_UNKNOWN`（提交结果不可知）**绝不自动重试**，而是转 `BLOCKED`。因为「不确定有没有跑」和「确定没跑」是完全不同的两件事，自动重试可能让任务被执行两次。

---

## 五、执行器

| 执行器 | 能力 | 配置 |
|---|---|---|
| DSH | `derived` | `executors.dsh`，复用 3080 的 example 凭据 |
| OpenClaw | `derived` | 见 `docs/OPENCLAW.md`，一键安装 |
| Mock | `mock` | 测试用，不调用模型 |

`derived` = 能跑任务、能取结果，但**不能查状态、不能取消**。这是命令行工具的真实能力边界。

---

## 六、配置

主配置 `configs/aim.config.json`，关键项：

| 项 | 当前值 | 说明 |
|---|---|---|
| `dispatch.max_concurrent_runs` | 1 | 同时最多几个任务 |
| `execution.max_execution_attempts` | 3 | 最多尝试几次 |
| `execution.retry_backoff_seconds` | [300, 900] | 退避间隔 |
| `execution.unknown_submission_policy` | block_and_reconcile | 提交不可知时的策略 |
| `scheduler.aging_days_per_level` | 7 | 老化提升周期 |

---

## 七、已知限制

| 限制 | 影响 |
|---|---|
| 执行器不支持状态查询 | 进程崩溃后无法自动对账，需人工确认 |
| 执行器不支持取消 | `RUNNING` 态无法中止 |
| OpenClaw 结果不跨进程 | 重启后已完成结果丢失 → 该单进 `BLOCKED` |
| 飞书集成未启用 | `configs` 中为 `REPLACE_ME`，需真实 Base 才能开启 |
| 13 个 OpenClaw 自动化未处置 | 与 AIM dashboard 工单重叠会重复推送（R24 前置条件） |

---

## 八、验证

```bash
node tests/test-intake.ts              # 提案去重与准入
node tests/test-dispatcher-guards.ts   # 派发防护（8 项）
node tests/live/test-dsh-live.ts       # DSH 真实执行
node tests/live/test-openclaw-live.ts  # OpenClaw 真实执行
node tests/live/test-e2e-live.ts       # DSH 全链路
```
