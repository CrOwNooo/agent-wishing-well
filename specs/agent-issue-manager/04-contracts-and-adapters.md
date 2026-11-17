# 04 — 契约与适配器（Contracts & Adapters）

| 项目 | 内容 |
|---|---|
| 文档编号 | SPEC-AIM-04 |
| 状态 | **Draft 0.1**（待用户确认） |
| 上游需求 | Agent-Issue-Manager-技术需求文档-v1.1.md §3.1、§8、§9、§10；R07、R11、R21、R27 |
| 探索日期 | 2026-11-02（Asia/Shanghai） |
| 证据基线 | SPEC-AIM-00（环境探索报告） |
| 证据等级 | `verified` = 00 实测 / `inferred` = 由已验证事实推断 / `unverified` = 未验证，禁止当事实 |

> **声明**：本文所有能力声明、命令行、JSON Schema 均为**拟建**，**不是已验证的原生命令**。凡标注 `unverified` 者，实施前必须按 SPEC-AIM-00 方法实测；**未测不得默认可用**。

---

## 1. 统一服务协议（§8.2）

### 1.1 逻辑操作清单（原样保留）

| 域 | 操作 | 说明 |
|---|---|---|
| proposal | `proposal.create` / `proposal.supplement` / `proposal.assess` / `proposal.admit` | 提案生命周期 |
| issue | `issue.get` / `issue.list` / `issue.change` / `issue.cancel` / `issue.retry` / `issue.reopen` / `issue.unblock` / `issue.accept` | 工单操作 |
| scheduler | `scheduler.scan` | 每日扫描与重排 |
| dispatcher | `dispatcher.tick` | 到期领取与派单 |
| tracker | `tracker.reconcile` | 状态核对与恢复 |
| ops | `ops.pause` / `ops.resume` / `ops.doctor` | 运维控制与诊断 |

> 以上是**逻辑操作名**，不是已验证的原生命令行。实际暴露形态由 `integrations/` 决定（Skill 工具、MCP 工具或本地 HTTP）。

### 1.2 请求信封（§8.3 原样保留）

```json
{
  "schema_version": "1.0.0",
  "request_id": "uuid-v4",
  "instance_id": "dsh-a",
  "idempotency_key": "sha256(source_event_key + operation)",
  "context": {
    "actor_type": "human",
    "actor_id": "ou_xxx",
    "on_behalf_of": "ou_yyy",
    "chat_id": "oc_xxx",
    "thread_id": "omt_xxx",
    "message_id": "om_xxx"
  },
  "payload": {
    "type": "improvement",
    "task_category": "dashboard",
    "title": "...",
    "description": "...",
    "requested_deliverables": ["text", "link"],
    "acceptance_criteria": "..."
  }
}
```

| 字段 | 必填 | 规则 |
|---|---|---|
| `schema_version` | 是 | 版本不兼容时明确拒绝，不做静默降级 |
| `request_id` | 是 | 全局唯一；同一 request_id 重放返回同一结果 |
| `instance_id` | 是 | 必须等于本实例配置值，否则 `INSTANCE_MISMATCH` |
| `idempotency_key` | 是 | 与 `source_event_key` 组合去重 |
| `context.actor_type` | 是 | `human` / `agent` / `system`；**由接入层注入，不接受模型自填** |
| `context.on_behalf_of` | 条件 | `actor_type=agent` 时必填，且须有委托证据 |

---

## 2. TaskExecutor 契约（运行时无关）

### 2.1 接口定义（拟建）

```typescript
interface TaskExecutor {
  readonly executorId: 'dsh' | 'openclaw';
  capabilities(): Promise<ExecutorCapabilities>;
  submit(req: FrozenExecutionInput): Promise<SubmitOutcome>;
  lookupByKey(logicalRunKey: string): Promise<LookupOutcome>;
  getStatus(handle: ExecutionHandle): Promise<StatusOutcome>;
  cancel(handle: ExecutionHandle): Promise<CancelOutcome>;
  collectResult(handle: ExecutionHandle): Promise<ResultOutcome>;
}
```

### 2.2 执行器能力声明（§9.1：声明必须有证据）

```json
{
  "lookup_by_key": "native" | "derived" | "unavailable",
  "persistent_task_id": true,
  "native_idempotency": false,
  "reliable_cancel": false,
  "cancel_confirmation": "native" | "polling" | "none",
  "status_via": ["cli", "gateway", "file"],
  "evidence": "00-discovery§3.1/§3.2 实测命令与输出"
}
```

| 能力项 | 含义 | 缺失时的强制降级 |
|---|---|---|
| `lookup_by_key` | 能否按幂等键找回已提交任务 | 无 → 提交后崩溃只能阻塞核对，**禁止盲目重派** |
| `persistent_task_id` | 是否返回跨重启稳定的任务标识 | 无 → 不能跟踪重启前的任务，必须记为 SUBMISSION_UNKNOWN |
| `native_idempotency` | 平台是否原生保证重复提交只执行一次 | 无 → 由本地 `logical_run_key` 保证，且必须接受“平台侧可能已执行” |
| `reliable_cancel` | 取消是否可确认 | 无 → 保持 `CANCEL_REQUESTED`，**不得**标 CANCELLED，**不得**释放资源写权（A26） |
---

## 3. 适配器能力矩阵与降级表

> 铁律：**未测 ≠ 可用**。下图凡标 `unverified` 的格子，实施前必须按 00 的实测方法验证；验证不通过即进入“降级”列，并在部署声明中标注。

### 3.1 DSH 适配器（`adapters/dsh`）

| 能力 | 00 实测状态 | 依据 | 不可用时的降级 |
|---|---|---|---|
| 非交互任务启动 | **可用**（`dsh headless "<task>"`） | 00 §3.1 verified | — |
| 会话续接 | **可用**（app 级 `--resume <session>`） | 00 §3.1 verified | — |
| `dsh run` 子命令 | **不存在** | 00 §3.1 verified | **禁止**在设计中引用 `dsh run` |
| 任务句柄语义（lookupByKey） | `unverified`（U-01） | — | 降级为阻塞核对；不得盲目重派（A21） |
| 状态查询 | `unverified`（U-01） | — | 降级为基于文件/日志的派生状态，标注 `derived` |
| 可靠取消 | `unverified`（U-01） | — | 保持 `CANCEL_REQUESTED`；不释放写权（A26） |
| 主动投递到飞书 | `unverified`（U-03） | `dsh-im` 5.3.0 支持 `{botId,targetId}`（00 §3.3.2） | 若不可用，通知降级为“仅本地记录 + 原聊天被动可见”，**不得**声称已送达 |
| 凭据 provider 等价物 | `unverified`（U-10） | — | 降级为文件引用 + 进程环境，并在审计中标注来源 |

> **U-01 的处置原则**：DSH 句柄语义未确认前，`adapters/dsh` 的 `lookup_by_key` 必须声明为 `derived` 或 `unavailable`，**不得**声明为 `native`。这是 R16 的直接要求。

### 3.2 OpenClaw 适配器（`adapters/openclaw`）

| 能力 | 00 实测状态 | 依据 | 不可用时的降级 |
|---|---|---|---|
| 任务启动 | **可用**（`openclaw agent`） | 00 §3.2 verified | — |
| 参数集 | **已实测**：`--agent/--session-id/--session-key/--json/--message-file/--timeout/--deliver` | 00 §3.2 verified | — |
| 投递开关 | **`--deliver` 默认 false** | 00 §3.2 verified | **必须显式传 `--deliver`**；不得依赖默认值（否则 R09 闭环断裂） |
| Gateway | **可达** ws://127.0.0.1:18789 | 00 §3.2 verified | 不可达 → 阻塞，不降级为直连 |
| 任务句柄语义 | `unverified` | — | 同 DSH 降级策略 |
| 飞书 Bitable 工具（`tools.bitable`） | **实测为 false** | 00 §3.2 verified | **不得**依赖 OpenClaw 内置 bitable 工具写表；统一走 `adapters/feishu-bitable` |
| 第二 Agent 身份 | `unverified`（U-02，status 报 2 个但 list 只有 main） | — | 阶段 B 前必须澄清；未澄清则只使用 `main` |

### 3.3 飞书表适配器（`adapters/feishu-bitable`）

| 能力 | 00 实测状态 | 依据 | 约束 |
|---|---|---|---|
| 批量创建记录 | **可用**（`+record-batch-create`） | 00 §3.3.1 verified | **单次最多 200 条**；超额必须分页 |
| 批量更新 / upsert | **可用**（`+record-batch-update` / `+record-upsert`） | 00 §3.3.1 verified | upsert 幂等语义 `unverified`（U-04） |
| 读取字段字典 | **可用**（`+field-list`） | 00 §3.3.1 verified | **写前必须先查**，禁止盲写 |
| datetime CellValue | **无时区裸串 `YYYY-MM-DD HH:mm`** | 00 §3.3.1 verified | 与 §11.3 冲突，转换规则见 03 §3 |
| 风险分级 | `read` / `write` / `high-risk-write`（后者需 `--yes`） | 00 §3.3.1 verified | 删表/删字段等**必须**走 `--yes` 且需人工确认 |
| 预览 | **可用**（`--dry-run`） | 00 §3.3.1 verified | 迁移与批量操作必须先 `--dry-run` |
| 限流 | `unverified`（U-05） | — | 必须实现退避；不得假定无限速 |
| 系统/公式/lookup/附件字段 | **不可写** | 00 §3.3.1 verified | 必须排除出可写字段集合 |

> **凭据**：`lark-cli` 1.0.93 位于 `$HOME/.nvm/versions/node/v24.18.0/bin/lark-cli`（00 §3.3.1）。配置只存 `credential_ref`，**不得**存明文 token。

### 3.4 会话回复适配器（`adapters/conversation-reply`）

| 通道 | 机制 | 状态 |
|---|---|---|
| 飞书（DSH 侧） | `dsh-im` 5.3.0 主动投递，稳定 `{botId, targetId}` | `unverified`（U-03） |
| 飞书（OpenClaw 侧） | 原聊天回复，`--deliver` 显式开启 | `verified`（00 §3.2） |
| 通用降级 | 只写本地通知队列，标注 `sent=false` | 兜底 |

> **R08 红线**：本适配器只做**结果与状态通知**，**不得**用于派单、唤醒、心跳、状态轮询或实例间通信。

---

## 4. 结果契约（§9.2，R26）

### 4.1 统一结果信封

```json
{
  "schema_version": "1.0.0",
  "run_id": "run_xxx",
  "issued_at": "2026-11-02T02:00:00Z",
  "acceptance_claimed": true,
  "deliverables": [
    { "type": "text",       "content": "..." }
  ]
}
```

### 4.2 五种交付类型

| `type` | 载荷 | 验收器必须检查 | 禁止 |
|---|---|---|---|
| `text` | `content` 字符串 | 非空；覆盖 `acceptance_criteria` 的每一条；不含凭据 | 仅"已完成"式空话 |
| `structured` | `content` 为合法 JSON，须匹配处理器 `output_schema` | Schema 校验通过；字段完整 | 只靠“结构完整”通过（A45） |
| `file` | `artifact_refs[]` 指向真实文件 | 文件存在、非空、可打开 | 只给路径不给文件 |
| `dataset` | `artifact_refs[]` + 口径说明 | **必须有口径／表／条件三要素**；行数与抽样校验 | 无口径裸数据 |
| `link` | `artifact_refs[]` 含 URL | **须验证访问权限与内容真实存在** | 链接存在即算完成（A17 明令禁止） |

> **A17 铁律**：退出码 0、或链接存在，**都不等于**交付成功。验收器输出 `acceptance_claimed` 只是**声明**，最终由系统按类别验收器复核。

---

## 5. 事件与错误码

### 5.1 事件类型

| 事件 | 触发 | 消费方 |
|---|---|---|
| `proposal.received` | 接入层收到请求 | 准入 |
| `proposal.assessed` | 评估完成 | 准入/回复 |
| `issue.admitted` / `issue.scheduled` / `issue.unblocked` / `issue.reopened` | 状态转移 | 同步/审计 |
| `run.submitting` / `run.running` / `run.submission_unknown` / `run.succeeded_candidate` / `run.failed` / `run.cancel_requested` / `run.cancelled` | 执行生命周期 | 跟踪/同步/通知 |
| `issue.completed` / `issue.failed` / `issue.cancelled` / `issue.paused` / `issue.resumed` / `issue.handed_off` | 业务终态或中态 | 同步/通知/审计 |
| `sync.drifted` | 检测到表格与本地不一致 | 诊断/审计 |

### 5.2 稳定错误码（§16.6 要求的机器可读错误）

| 错误码 | 语义 | 可重试 | 典型处置 |
|---|---|---|---|
| `IDEMPOTENCY_REPLAYED` | 同一幂等键重复请求 | 否 | 返回原结果 |
| `INSTANCE_MISMATCH` | instance_id 与配置不符 | 否 | 拒绝 |
| `STATE_TRANSITION_INVALID` | 非法状态转移 | 否 | 拒绝并记录 |
| `VERSION_CONFLICT` | 乐观锁版本冲突 | 是（重读后） | 返回当前版本 |
| `ASSESSMENT_EXPIRED` | 旧评估入表 | 否 | 重新评估 |
| `RESOURCE_LOCKED` | 目标资源被占用 | 是（等待） | 稍后重试 |
| `TOO_MANY_IN_FLIGHT` | 并发上限已满 | 是（等待） | 下次 tick |
| `CAPABILITY_UNAVAILABLE` | 无对应类别处理器 | 否 | 明确缺口（FR-EX-08） |
| `PERMISSION_DENIED` | 权限不足 | 否 | 反馈到原线程 |
| `UPSTREAM_UNAVAILABLE` | 执行器/Gateway 不可达 | 是 | 阻塞 |
| `UPSTREAM_REJECTED` | 执行器拒绝 | 视情况 | 阻塞 |
| `SUBMISSION_UNKNOWN` | 提交结果不确定 | **否（禁止盲目重试）** | 阻塞并核对（A21） |
| `ACCEPTANCE_FAILED` | 验收不通过 | 视策略 | 重试或失败 |
| `RETRY_EXHAUSTED` | 已达最大尝试次数 | 否 | 失败 |
| `SYNC_CONFLICT` | 回写冲突 | 是 | 留痕并重评估 |
| `CONTRACT_INVALID` | 入参/结果不合 Schema | 否 | 拒绝 |

> **`SUBMISSION_UNKNOWN` 是唯一被明令禁止自动重试的错误码**——这是 R11 的核心表达。

---

## 6. 验证清单（R21、A15、A44）

| # | 验证项 | 通过标准 |
|---|---|---|
| C-01 | 两套适配器契约测试可复现 | 同一套契约用例在 dsh/openclaw 各跑一次，结果结构一致 |
| C-02 | mock 执行器替换后核心测试全通过 | 核心零改动 |
| C-03 | 能力声明与实际行为一致 | 声明 `unavailable` 的能力，调用必须返回 `CAPABILITY_UNAVAILABLE` 而非静默成功 |
| C-04 | 结果信封五类型均通过 | 无看板链接也能准入、执行、验收、回写（A41） |
| C-05 | 错误码稳定性 | 故障注入下错误码不漂移（06/07 覆盖） |

---

## 7. 待验证项汇总

| ID | 影响的本文章节 | 阻塞级别 |
|---|---|---|
| U-01 | §3.1 全部句柄相关行 | 高（决定 DSH 能否无人值守跟踪） |
| U-03 | §3.4 DSH 侧通知 | 高（决定 R09 能否闭环） |
| U-04 | §3.3 upsert 幂等 | 高（决定 FR-SY-02 实现路径） |
| U-05 | §3.3 限流/分页 | 中 |
| U-10 | §3.1 凭据 | 中 |
