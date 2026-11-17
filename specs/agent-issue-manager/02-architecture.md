# 02 — 架构与部署（Architecture）

| 项目 | 内容 |
|---|---|
| 文档编号 | SPEC-AIM-02 |
| 状态 | **Draft 0.1**（待用户确认） |
| 上游需求 | Agent-Issue-Manager-技术需求文档-v1.1.md §3、§4、§14.2；R01~R28 |
| 探索日期 | 2026-11-02（Asia/Shanghai） |
| 证据基线 | SPEC-AIM-00（环境探索报告） |
| 证据等级 | `verified` = 00 实测 / `inferred` = 由已验证事实推断 / `unverified` = 未验证，禁止当事实 |

> **声明**：本文所有接口、命令、目录、Schema 均为**拟建**，**不是已验证的原生命令**。凡涉及 DSH／OpenClaw／飞书原生能力处，一律以 SPEC-AIM-00 的实测结论为准。

---

## 1. 总体方案

采用「**共享核心库 + 实例独立本地服务 + 原 Agent 对话接入 + 执行器适配器**」。首版以轻量单主进程和本地事务数据库实现，不要求专用消息中间件、不要求独立网页、不引入任务队列中间件。

### 1.1 三个运行时不合并（R01）

| 运行时 | 角色 | 部署位置 | 证据 |
|---|---|---|---|
| DSH（DeepSeek Harness） | A 实例的对话入口与执行宿主 | 独立 AIM 服务进程 + 已有 DSH profile | 00 §3.1 verified |
| OpenClaw | B 实例的对话入口与执行宿主 | 复用已有 Gateway（:18789） | 00 §3.2 verified |
| 本地管理核心（本项目） | 准入、状态机、排期、跟踪、回写、审计 | 首次交付为本地服务 | 本文设计 |

依据 R01：**三个运行时不合并**。管理核心既不内嵌进 DSH，也不内嵌进 OpenClaw，而是作为**共享核心库**被两个实例的本地服务分别加载。

### 1.2 部署结构（§4.1 原样保留）

```mermaid
flowchart TB
    U[用户或用户 Agent] --> C1[原 DSH 飞书聊天入口]
    U --> C2[原 OpenClaw 飞书聊天入口]
    C1 --> B1[DSH 接入桥与准入工具]
    C2 --> B2[OpenClaw 接入桥与准入工具]
    B1 --> M1[Issue Manager 实例 A]
    B2 --> M2[Issue Manager 实例 B]
    M1 <--> T1[独立飞书多维表格 A]
    M2 <--> T2[独立飞书多维表格 B]
    M1 <--> S1[独立本地状态库 A]
    M2 <--> S2[独立本地状态库 B]
    M1 --> E1[DSH 执行器适配器]
    M2 --> E2[OpenClaw 执行器适配器]
    M1 --> H1[本实例任务处理器与验收器注册]
    M2 --> H2[本实例任务处理器与验收器注册]
    E1 --> W1[现有 DSH Agent 能力与工作流]
    E2 --> W2[现有 OpenClaw Agent 能力与工作流]
    M1 --> N1[原 Agent 回复接口]
    M2 --> N2[原 Agent 回复接口]
```

> **以上为需求文档 §4.1 部署流程图原文。** 补充三条读图规则：
>
> 1. **图中不存在跨实例调度箭头**——实例 A 与实例 B 之间没有任何调度、派单或转派连线，这正是 R02 的图形化表达：不建立中央共享需求池，不自动在 DSH 与 OpenClaw 之间路由或迁移工单。
> 2. **`N1/N2` 通知箭头不是执行入口**：它只把状态与结果反馈给用户，不能反向作为后台执行器的触发通道（R08 禁止飞书聊天承载派单、唤醒、任务心跳或状态轮询）。
> 3. **每个实例自带完整闭环**：`M1/T1/S1/E1/H1/N1` 与 `M2/T2/S2/E2/H2/N2` 是两组平行且互不依赖的栈，任一实例停机不影响另一实例。

> **跨实例通道的唯一例外**：R02 禁止跨实例调度，但 §2.3 要求「其他 Agent 可做的工作」能被正确转交。二者的调和见本文 §7 的 `HANDOFF` 定义——该通道**只传 issue_id，不传执行输入**，且**不构成调度箭头**。

### 1.3 服务载体与运行身份（依据 00 §4.1 实测）

00 §4.1 已实测 **systemd --user 可用且已在用**（`systemctl is-system-running` → `running`；`dsh-web.service`、`openclaw-gateway.service` 等 11 个 user 服务在跑），并记录了可复用的单元样板。据此确定服务载体：

| 决策项 | 结论 | 依据 |
|---|---|---|
| 服务管理器 | systemd --user | 00 §4.1 `verified` |
| 是否启用 §11.4 替代方案 | **否** | §11.4 仅在 systemd 不可用时才允许替代方案 |
| 拟建单元名 | `aim-dsh.service`（A 实例）、`aim-openclaw.service`（B 实例） | 拟建，**不是已验证的原生命令** |
| 单元写法 | 照抄 00 §4.1 的 `dsh-web.service` 样板：`After=network.target`、`Type=simple`、`Restart=always`、`RestartSec=10`、`StandardOutput/Error=append:<log>`、`WantedBy=default.target` | 00 §4.1 `verified` |
| 单元 `WorkingDirectory` | AIM 仓库根，**不**复用 DSH checkout 目录 | 隔离既有环境 |
| `Environment=PATH` | 必须显式含 `$HOME/.nvm/versions/node/v24.18.0/bin`，否则服务内找不到 `node`/`lark-cli` | 00 §2、§3.3.1（`lark-cli` 位于该 bin 目录） |
| 既有单元 | **不新增、不修改、不停用**任何既有 unit | 只读依赖既有运行时 |
| 运行身份 | 以 `dp` 普通身份运行，**不得要求 sudo** | 00 §2 安全观察 + §12.1 第 4 条 |
| 状态目录 | 由 `storage.state_dir` 指定，**两实例必须不同**（部署清单拒绝同目录） | §14.1、本文 AD-07 |

> **与 R08 的关系**：服务载体只承载本地调度与跟踪，**不得**用飞书聊天承载派单、唤醒、心跳、状态轮询或实例间通信。
>
> **与 §11.4 的关系**：也可由 Windows 任务计划唤起 WSL 服务，但 **Windows 侧不得再独立实现一套派单逻辑**；若选用 OpenClaw 自带定时能力，只能作为本实例扫描服务的**单一触发源**，并须验证与 00 §4.3 已实测的 **13 条既有 automations** 不重复（该项处置清单见 `06-scheduling-and-operations.md`）。

### 1.4 分层依赖方向

```text
┌─────────────────────────────────────────────┐
│ integrations/  两端 Skill／工具桥接入口        │  ← 依赖 core 的公开接口
├─────────────────────────────────────────────┤
│ service/       本地服务、CLI、单主调度、诊断   │  ← 依赖 core
├─────────────────────────────────────────────┤
│ adapters/      dsh | openclaw | feishu-bitable | conversation-reply │
│                ↑ 均实现 core 定义的契约接口     │  ← 依赖 core 的契约
├─────────────────────────────────────────────┤
│ task-handlers/ 按业务类别的处理器注册与验收器   │  ← 依赖 core 的契约
├─────────────────────────────────────────────┤
│ core/          提案、准入、状态机、规划、事务与副作用 │  ← **不依赖任何上层**
├─────────────────────────────────────────────┤
│ contracts/     JSON Schema、执行与事件协议      │  ← 纯数据，无依赖
└─────────────────────────────────────────────┘
```

**依赖铁律**：`core/` **不得** import 任何 DSH 专有模块、任何 OpenClaw 模块、任何飞书 SDK。所有平台相关代码必须位于 `adapters/` 之内。（对应 R22、R27 与 A15/A22 的架构依赖检查。）

---

## 2. 核心模块（§4.2）

| # | 模块 | 职责 | 拟建源码目录 | 关键接口 |
|---|---|---|---|---|
| 1 | 提案与准入 | 接收原始请求、补齐字段、重复识别、权限校验、能力检查、产出五类结论 | `core/intake/` | `proposal.create/supplement/assess/admit` |
| 2 | 状态机 | 工单与执行的合法转移、守卫条件、事务边界 | `core/state/` | `issue.change/cancel/retry/reopen/unblock/accept` |
| 3 | 规划与排期 | 到期计算、优先级与老化、每日扫描与重排 | `core/planning/` | `scheduler.scan` |
| 4 | 派单与并发 | 到期领取、资源锁、槽位与并发上限、单主保护 | `core/dispatch/` | `dispatcher.tick` |
| 5 | 执行跟踪 | 已提交任务的状态核对、恢复动作、不确定提交处理 | `core/tracking/` | `tracker.reconcile` |
| 6 | 可靠副作用 | 冻结写入意图、outbox、通知队列、幂等去重 | `core/effects/` | （内部）`effects.enqueue` / `effects.drain` |
| 7 | 表格同步 | 与飞书表双向同步、字段映射、冲突协议 | `core/sync/` | （经适配器） |
| 8 | 审计与指标 | 事件留痕、指标计算、脱敏 | `core/audit/` | （内部）`audit.emit` |
| 9 | 能力与资源策略 | 处理器注册、能力声明核对、资源判定 | `core/capability/` | `ops.doctor` |
| 10 | 配置与实例隔离 | 配置加载、实例绑定、Schema 版本 | `core/config/` | `ops.pause/resume/doctor` |
| 11 | 契约层 | 全部 JSON Schema 与错误码 | `contracts/` | （纯数据） |

**源码结构**（§14.2 原样保留）：

```text
agent-issue-manager/
  core/                 # 提案、准入、状态机、规划、事务与副作用
  contracts/            # JSON Schema、执行与事件协议
  task-handlers/        # 按业务类别的能力声明、输入输出、工作流绑定和验收器
  adapters/
    dsh/
    openclaw/
    feishu-bitable/
    conversation-reply/
  service/              # 本地服务、CLI、单主调度与诊断
  integrations/         # 两端 Skill／工具桥接入口
  configs/              # 仅模板和非敏感配置
  migrations/           # 本地库与表格 Schema 迁移
  tests/                # 契约、状态机、故障与端到端测试
  docs/                 # 安装、运维、恢复、开发文档
  specs/                # 批准的实现规格与 ADR
```

> 目录和语言可按实际仓库调整，但**依赖边界、实例隔离和单一状态机不能被目录调整削弱**。

---

## 3. 存储权威分工（§4.3）

> **核心声明（§4.3 原文）**：**飞书多维表格是业务人员可见的需求与排期界面，本地数据库是执行控制的事务权威。不宣称两者具备跨系统原子事务。**
>
> 本文**不**宣称飞书表与本地库之间存在分布式事务、两阶段提交或原生 CAS。所有跨系统一致性均由本地 outbox + 幂等键 + 核对达成**最终一致**，且必须在 `05-reliability-and-security.md` 中给出失败可见性。

| 存储 | 承载 | 权威性 |
|---|---|---|
| **飞书多维表格** | 业务状态与排期视图：工单展示字段、状态标签、排期时间、结果链接、人工批注 | 业务字段的**展示权威**；人工编辑是真值来源之一 |
| **本地事务库** | 执行控制、锁、幂等键、可靠消息（outbox）、审计事件、提案与评估、执行记录、同步游标 | 执行控制的**唯一权威** |

### 3.1 数据权威归属（§4.3 原样保留）

| 数据 | 权威来源 | 同步规则 |
|---|---|---|
| 用户提交的原始要求与补充 | 经过认证的聊天上下文、本地提案版本 | 正式准入后复制必要摘要入表 |
| 当前已准入范围、验收标准和授权 | 本地受控版本 | 表中展示；重大修改必须产生新版本并重新评估 |
| 人工期望优先级、计划开始、截止时间、操作请求 | 表格中的业务输入字段或授权工具操作 | 读取后验证，接受后形成版本化控制事件 |
| 生效优先级、实际计划、运行状态、结果、错误 | 本地状态机 | 异步回写系统字段，不被表格直接覆盖 |
| 执行 ID、尝试次数、锁、事件、待回写内容 | 本地事务库 | 表中只显示需要业务可见的摘要 |
| 外部执行真实状态 | 经认证的执行器状态或受控包装层 | 本地观察并记录证据，不能根据聊天文本猜测 |

### 3.2 五条规则（§4.3 原文）

1. 本地状态事务提交后创建带版本的回写事件，成功后标记已同步；失败则保持待同步并重试。
2. 准入后若尚未确认远端正式记录存在，可以显示本地工单号及「已通过评估，录入同步中」，**不能回复「已入表」**。在远端记录存在前**不启动该工单**。
3. 远端正式记录已存在，后续短暂写回失败不改变真实执行状态，**不重新执行业务任务**。派单必须基于足够新鲜的业务输入快照。
4. **不把飞书记录当成分布式锁、CAS 或唯一约束数据库**；本环境的 API 并发与幂等能力需要实测（00 的 U-04、U-05）。
5. 数据库损坏或丢失后，不能只根据表里「运行中」盲目重跑。先恢复备份并核对外部任务、产物和幂等记录，无法确定时停止派单。

### 3.3 规则 4 的架构级落地（本文补充）

规则 4 是**架构红线**，不是措辞建议。对应的强制阻断：

| 若有人试图… | 架构上的阻断 |
|---|---|
| 用表记录做互斥锁 | 锁与租约只存在于本地 `leases/resource_locks` 表；`feishu-bitable` 适配器**不导出**任何 `lock()` 接口（D-08） |
| 用表记录做 CAS | 版本比较只发生在本地事务内（`expected_version`）；表侧仅承担「展示版本号」 |
| 把表唯一约束当唯一性保证 | 唯一性只由本地库唯一索引保证；表侧去重靠指纹字段 + 读后核对 |
| 把表当消息队列 | 副作用只走本地 outbox；表中不承载待办事件 |

> 依据：00 §3.3.1 已实测 `lark-cli` 具备 `+record-upsert`，但其幂等语义**仍待验证（U-04）**，故本文**不**把「表侧原生幂等」列为架构依赖，而作为「可用则优先、不可用则降级」的运行时优化。

> **明示**：本文档**不**宣称飞书表与本地库之间存在分布式事务、两阶段提交或原生 CAS。所有跨系统一致性均由本地 outbox + 幂等键 + 核对达成**最终一致**，且必须在 05 中给出失败可见性。

---

## 4. 运行时适配与业务能力分层（§3.4）

### 4.1 分层图（§3.4 原样保留）

```text
┌──────────────────────────────────────────────────────────┐
│ 对话接入层（原聊天，不新建入口）                            │
│   DSH Skill／工具桥        OpenClaw Skill／工具桥           │
└───────────────────────┬──────────────────────────────────┘
                        │ 统一服务协议（proposal/issue/scheduler/...）
┌───────────────────────▼──────────────────────────────────┐
│ 管理核心（共享，与运行时无关）                              │
│   准入 · 状态机 · 排期 · 派单 · 跟踪 · 回写 · 审计          │
└───────────────────────┬──────────────────────────────────┘
                        │ TaskExecutor 契约（运行时无关）
┌───────────────────────▼──────────────────────────────────┐
│ 运行时适配器                                               │
│   adapters/dsh            adapters/openclaw                │
└───────────────────────┬──────────────────────────────────┘
                        │ 任务处理器注册（业务类别）
┌───────────────────────▼──────────────────────────────────┐
│ 业务任务处理器（首批：看板；可扩展：取数／数据处理／咨询）    │
│   dashboard.*   data.extract   data.process   consulting.* │
└──────────────────────────────────────────────────────────┘
```

**分层关键**：运行时适配器**不决定业务语义**，业务任务处理器**不依赖具体运行时**。同一个 `data.extract` 处理器在 DSH 与 OpenClaw 上应得到等价的输入输出契约（见 04 的 A 类非看板契约验收）。

### 4.2 处理器最低注册信息（§3.4 末段）

每个业务能力必须以注册项声明，**不允许隐式存在**（`allow_unregistered_handler: false`）。

§3.4 末段要求处理器注册**至少**包含 13 项信息。下表按该清单逐项展开（顺序与 §3.4 一致），并补两列实现约束。

| # | §3.4 要求的注册信息 | 字段名（拟建） | 类型 | 说明与硬约束 |
|---|---|---|---|---|
| 1 | 处理器标识 | `handler_id` | string | 实例内唯一、稳定；不得含路径分隔符；如 `dashboard.existing-workflow` |
| 2 | 版本 | `version` | semver | 输入输出 Schema 变更**必须升版**；选中后写入工单供追溯与等价性判定 |
| 3 | 支持的类别 | `supported_categories` | string[] | 仅列真实实现的 `task_category`；**不得用通配符掩盖未实现**；与 01 的分类枚举一致 |
| 4 | 能力声明 | `capability_claim` | object | 见 04 的 CapabilityReport 子集；**每个能力必须带证据**，无证据的声明视为未声明 |
| 5 | 输入与输出 Schema | `input_schema_ref` / `output_schema_ref` | string (ref) | 冻结输入与结果的校验依据；后者指向 `contracts/task-result.schema.json` 或其扩展 |
| 6 | 执行入口 | `entry_ref` | object | 该业务类别自己的真实入口；**不得写死为看板工作流**；**不接受任务正文指定任意命令或插件** |
| 7 | 验收器 | `validator_ref` | string | 按类验收器标识（R23：CLI 退出码 0 ≠ 交付验收通过） |
| 8 | 所需的资源与权限 | `required_resources` / `required_permissions` | string[] | 资源键（数据集／看板／目录）用于资源锁；权限键在执行前复核（R13） |
| 9 | 副作用等级 | `side_effect_level` | enum | `read_only` \| `write_local` \| `write_external` \| `publish_public` |
| 10 | 并发资源 | `concurrency_resource` | string | 资源锁键，决定并发度；同名键互斥 |
| 11 | 预算 | `budget` | object | `wall_timeout_seconds` / `max_attempts`（上限 3）/ 可选成本上限 |
| 12 | 可重试性 | `retryable` | enum | `never` \| `on_safe_error` \| `always`；**不等于允许从头重跑业务任务**（R11） |
| 13 | 健康状态 | `health_status` | object | 由 doctor 维护：`ok` / `degraded` / `unavailable` + 探测时间 + 证据 |

> **注册信息由配置／安装流程控制**，绝不来自任务正文：任何由工单 payload 派生的 entry、命令或插件路径**必须被拒绝**，并有用例覆盖（见 §9 的 D-09、`07-test-and-acceptance.md`）。

### 4.3 处理器注册 JSON Schema 草案（拟建）

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://aim.local/schemas/task-handler-registration.schema.json",
  "title": "TaskHandlerRegistration",
  "type": "object",
  "required": ["handler_id", "version", "supported_categories", "input_schema",
               "output_schema", "execution_entry", "acceptance_evaluator",
               "side_effect_level", "concurrency_resource", "retry_policy"],
  "additionalProperties": false,
  "properties": {
    "handler_id": { "type": "string", "pattern": "^[a-z][a-z0-9]*(\\.[a-z][a-z0-9_-]*)+$" },
    "version": { "type": "string" },
    "supported_categories": { "type": "array", "minItems": 1, "items": { "type": "string" } },
    "capability_declaration": { "$ref": "#/$defs/CapabilityDeclaration" },
    "input_schema": { "type": "string" },
    "output_schema": { "type": "string" },
    "execution_entry": { "type": "string" },
    "acceptance_evaluator": { "type": "string" },
    "required_resources": { "type": "object" },
    "required_permissions": { "type": "array", "items": { "type": "string" } },
    "side_effect_level": { "enum": ["read_only", "writes_external", "writes_business"] },
    "concurrency_resource": { "type": "string" },
    "budget": {
      "type": "object",
      "properties": {
        "wall_timeout_seconds": { "type": "integer", "minimum": 1 },
        "max_calls": { "type": "integer", "minimum": 1 }
      }
    },
    "retry_policy": {
      "type": "object",
      "required": ["retryable"],
      "properties": {
        "retryable": { "type": "boolean" },
        "max_attempts": { "type": "integer", "minimum": 1 },
        "backoff_seconds": { "type": "array", "items": { "type": "integer" } }
      }
    },
    "health": { "type": "object" }
  },
  "$defs": {
    "CapabilityDeclaration": {
      "type": "object",
      "properties": {
        "lookup_by_key": { "enum": ["native", "derived", "unavailable"] },
        "persistent_task_id": { "type": "boolean" },
        "native_idempotency": { "type": "boolean" },
        "reliable_cancel": { "type": "boolean" },
        "evidence": { "type": "string" }
      }
    }
  }
}
```

> 该 Schema 强制每个能力声明字段携带 `evidence`——对应 §9.1「声明能力必须有证据；安装了某个运行时不等于自动支持全部任务类别」。

---

## 5. 方案比较与 ADR

### 5.1 方案比较（§3.3 原样保留）

| 方案 | 优点 | 缺点 | 结论 |
|---|---|---|---|
| A. 每实例各自实现一套管理逻辑 | 起步快，无共享约定 | 状态机与幂等语义会分叉，无法统一审计与恢复 | 否决 |
| B. 中央多 Agent 调度中心 | 概念统一，便于全局视图 | 引入跨实例选路与故障转派，超出第一版非目标，且与 R01/R02 冲突 | 否决 |
| C. **共享核心库 + 实例独立本地服务 + 原 Agent 对话接入 + 执行器适配器** | 复用现有 Agent 与工作流；单一状态机；实例隔离 | 需要严格的契约与适配器纪律 | **采纳** |

### 5.2 ADR-001：技术栈选型

| 项 | 内容 |
|---|---|
| **决策** | 采用 **Node.js + TypeScript**，以 pnpm workspace 组织单仓多包；核心与适配器均为 TS；业务任务处理器**允许**以子进程方式调用任意语言（含 Python）。 |
| **依据（00 实测）** | node v24.18.0、npm 11.17.0、pnpm 11.28.5、Python 3.10.12 均已就位（00 §2 verified）。DSH 插件生态为 cordis/TS；OpenClaw 为 Node CLI；`lark-cli` 为 Node CLI（00 §3.3.1）。 |
| **理由** | ① 与两端生态同构，适配器可直接复用官方 CLI 与类型；② node v24 内置 `node:sqlite`，本地事务库无需原生编译依赖（已由 03 的 DDL 实测验证）；③ 单仓多包便于共享 `contracts/`，满足 R27「新增业务类别不改核心」；④ 业务处理器若需 Python，通过受限子进程执行，与既有 Fi-LANCE 数据脚本实践一致。 |
| **替代方案与否决** | ① **全 Python**：与 DSH cordis 插件生态、OpenClaw、lark-cli 三者均为 JS 的现实冲突，适配层需额外进程桥，成本更高。② **Rust/Go 核心**：首版无性能诉求，且引入构建与跨语言绑定成本。 |
| **影响范围** | 全部模块；`contracts/` 为语言无关 JSON Schema，保证未来换实现不破坏契约。 |
| **什么会推翻它** | 若用户要求把既有 Python 数据执行器提升为一等公民**并**要求核心直接调用其内部抽象（而非子进程），需重新评估。 |

---

## 6. Superagent 借鉴边界（§3.2）

**能力事实**：截至需求文档编写时，官方仓库将 Superagent 标为**研究原型**，作为 DeepSeek Harness Bundle 面向单个 GitHub 仓库；其架构中存在 Engine、Policy、Assessor、Executor、Store、Outbox 等边界，具体执行实现包含 `DshExecutor`。**这些事实支持借鉴其分层设计，不能证明它已满足本项目的飞书表格排期或 OpenClaw 兼容需求。**

### 6.1 概念映射表（§3.2 原样保留）

| 参考概念 | 本项目对应内容 | 借鉴边界 |
|---|---|---|
| Trigger／Thread | 接入消息、补充信息、表格控制变更、定时扫描事件 | 使用自己的稳定事件 ID；首版不新增飞书聊天 Source |
| Policy／Assessment | 可信权限、能力与数据检查、准入规则 | 硬规则不可由模型改写，模型仅辅助理解与评估 |
| Ticket／Mandate | 正式工单、冻结需求版本、允许的数据和操作范围 | 自定义可跨后端使用的 Schema |
| Assignment／Executor | 一次逻辑执行、DSH／OpenClaw 适配器 | **不直接把 DshExecutor 当成 OpenClaw 执行器** |
| Store／Effects／Outbox | 事务状态、可恢复副作用队列、回写与通知 | 借鉴可靠性模式，**不假定复制代码即可保证正确** |
| 独立 Worker Session | 后台执行会话与原聊天会话分离 | 复用正确 Agent 配置和工具，保留会话关联 |

### 6.2 复用前置条件（硬性）

| 条件 | 要求 |
|---|---|
| 许可证检查 | 复用任何代码前必须确认许可证与依赖清单，并记录结论 |
| 上游标识 | 在 `docs/` 中记录上游仓库、commit SHA、复用文件路径与修改点 |
| 能力声明 | **不得**把「借鉴自原型」表述为「已通过可靠性验收」 |
| 可替换性 | 复用代码必须落在 `adapters/` 或 `core/` 的可替换边界内，不得成为核心硬依赖 |
| 当前结论 | **首版不复制 Superagent 代码**，仅借鉴分层概念，实现自行编写 |

**边界声明**：

- Superagent 官方标为**研究原型**，**不能**证明其满足本项目的飞书表格排期需求或 OpenClaw 兼容需求。
- 若复用其任何代码，**必须先检查许可证**，并在 `docs/` 中记录**上游仓库与 commit**。
- **不得**把 Superagent 作为运行时依赖引入首版（R01：三运行时不合并）。

---

## 7. 跨实例 HANDOFF（补充定义）

R02 禁止跨实例调度，但 R24/§2.3 要求"其他 Agent 可做的工作"能被正确转交。二者的调和方式：

| 规则 | 内容 |
|---|---|
| H1 | A 实例判断该工作属 B 实例能力范围时，**只**向 B 实例发出 `HANDOFF`，载荷**仅含 B 实例自身的 `issue_id`**（或一个由 B 生成的提案引用）。 |
| H2 | **禁止**传递执行输入、冻结输入、凭据、路径或任何 A 侧状态。B 实例必须**独立重新准入**。 |
| H3 | HANDOFF 是**单向通知**，不是委托执行；A 实例**不**跟踪 B 的执行结果，**不**代 B 写回。 |
| H4 | 若 B 实例未运行或拒绝，A 实例记录"已转交但未确认"，**不**重试转派、**不**降级为自行执行。 |
| H5 | 两端用户可见的始终是**各自的原聊天**；不因 HANDOFF 建立新的跨实例会话。 |

---

## 8. 依赖清单

| 依赖 | 版本约束 | 状态 | 用途 |
|---|---|---|---|
| Node.js | `>=24` | **已实测** v24.18.0 | 运行时；`node:sqlite` 需 ≥22 |
| pnpm | `>=11` | **已实测** 11.28.5 | workspace 管理 |
| TypeScript | `^5` | 待锁定 | 实现语言 |
| `lark-cli` | `>=1.0.93` | **已实测** 1.0.93 | 飞书平台客户端基座（base 域） |
| DSH | `0.2.1-rc.5` | **已实测** | A 实例执行路径 |
| OpenClaw | `2026.8.1` | **已实测** | B 实例执行路径 |
| SQLite | 经 `node:sqlite` | **已实测** 3.53.1 | 本地事务库 |
| JSON Schema 校验器 | 待锁定 | 待锁定 | 契约校验 |
| 时间库 | 待锁定 | 待锁定 | RFC 3339 与时区（见 03 §时区） |
| 测试框架 | 待锁定 | 待锁定 | 契约/状态机/故障注入测试 |

> 所有"待锁定"项必须在 M1 出口前固定具体版本并记录，按 §18「最终 specs 需固定实际依赖版本」。

---

## 9. 架构依赖检查项（可机械检查）

供 A15／A22 与 R15／R22／R25／R27 的"架构依赖检查"使用：

| # | 检查规则 | 检查方式 | 关联 |
|---|---|---|---|
| AD-01 | `core/` 不 import 任何 DSH／OpenClaw／飞书模块 | 静态依赖扫描 | R22、R27 |
| AD-02 | `contracts/` 不 import 任何运行时模块（纯数据） | 静态依赖扫描 | R27 |
| AD-03 | 新增一个 `task_category` 不需要修改状态机枚举或核心分支 | 变更评审 + 用例：新增处理器后跑通 A 类非看板契约验收 | R25、R26 |
| AD-04 | 删除/禁用某一业务处理器后，核心仍能启动并给出"该类别不可用"的明确响应 | 集成测试 | R25、§2.1 |
| AD-05 | 任一适配器可被替换为 mock 而核心测试集不受影响 | 契约测试套件 | §16.3、A16 |
| AD-06 | 本地库 Schema 变更通过 `migrations/` 声明，不依赖手工 SQL | 迁移演练 | §14.3 第 6 条 |
| AD-07 | 两个实例的 `state_dir` 与表标识不得相同（部署清单拒绝） | `ops.doctor` | §14.1 末段 |

---

## 10. 待验证项（回指 00）

| ID | 与架构的关系 |
|---|---|
| U-01 | 决定 `adapters/dsh` 能否实现 `lookupByKey`/`getStatus`/`cancel`；未解决前按 04 的降级表实现 |
| U-03 | 决定 `adapters/conversation-reply` 在 DSH 侧能否闭环 R09 |
| U-08 | 决定资源锁是否需要跨实例能力（本文默认**不**实现跨实例锁，见 H3/H4） |
| U-10 | 决定凭据引用在 DSH 侧的对应物，影响 `core/config/` 的凭据解析层 |
| U-06 | 决定两实例正式 Base／表位置与字段权限方案，影响 §1.3 归属核对与 AD-07 |
| U-07 | 13 条既有 OpenClaw automations 的逐条处置，决定「单一触发源」是否成立（R24） |
| **U-11（本文新增）** | **本地 SQLite 驱动选型与 WAL 一致性备份方式**；决定 `core/store` 的依赖（`node:sqlite` vs `better-sqlite3`）与 §14.5 备份实现。须并入 `09-decisions-and-questions.md` 待确认清单 |

**本文的设计假设（须在 M1 前坐实）**：U-01/U-03/U-04/U-11 未实测前，`adapters/dsh`、`adapters/conversation-reply`、`core/effects`、`core/store` 的具体行为属设计假设。**这不构成对 R01~R28 的删减**，只构成落地方式的时序依赖。
