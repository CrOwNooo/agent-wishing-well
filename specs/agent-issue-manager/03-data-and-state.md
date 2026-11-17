# 03 — 数据模型与状态机（Data & State）

| 项目 | 内容 |
|---|---|
| 文档编号 | SPEC-AIM-03 |
| 状态 | **Draft 0.1**（待用户确认） |
| 上游需求 | Agent-Issue-Manager-技术需求文档-v1.1.md §6、§7、§11.3、§14.3 第 6 条；R12、R20 |
| 探索日期 | 2026-11-02（Asia/Shanghai） |
| 证据基线 | SPEC-AIM-00（环境探索报告） |
| 证据等级 | `verified` = 00 实测 / `inferred` = 由已验证事实推断 / `unverified` = 未验证，禁止当事实 |

> **声明**：本文所有命令、字段、Schema、DDL 均为**拟建**，**不是已验证的原生命令**。飞书 CellValue 形状依据 SPEC-AIM-00 §3.3.1 的实测输出。

---

## 1. 飞书多维表格结构（§6.1）

| 表 | 是否必需 | 用途 |
|---|---|---|
| **Issues（正式工单）** | 必需 | 承载业务状态与排期视图，是人工协作的主界面 |
| **Runs（执行记录）** | 可选 | 若用户需要逐次执行的可视化；否则执行记录只在本地库 |
| **审计** | **不进飞书** | 只在本地库（见 02 §3 与 05 §12） |

> **准入前的提案不出现在任何业务视图中**。提案与评估过程只在本地库与原聊天中可见。

### 1.1 建议视图（7 个）

| 视图 | 过滤条件 | 主要用途 |
|---|---|---|
| 待排期 | `state == BACKLOG` 且 `dispatch_eligible` 为空或 true | 人工确认优先级与到期 |
| 近期计划 | `next_run_at` 落在未来 N 天 | 预览即将执行的工作 |
| 执行中 | `state ∈ {DISPATCHING, RUNNING, VALIDATING}` | 观察实时进展 |
| 待验收 | `state == VALIDATING` 且 `acceptance_passed != true` | 人工复核交付物（R23） |
| 阻塞与失败 | `state ∈ {BLOCKED, FAILED, RETRY_WAIT}` | 处理异常 |
| 已完成 | `state == COMPLETED` | 归档与回溯 |
| 全部正式工单 | 无过滤 | 全量核对与找回 record_id |

---

## 2. Issues 字段字典（§6.2）

> 说明：`写入方` 取值 = **系统** / **人工** / **两者**。`CellValue` 列依据 00 §3.3.1 实测的 lark-cli 形状。

| 逻辑字段 | 建议展示与类型 | 写入方 | 规则 | CellValue（飞书） | 过大/敏感处理 |
|---|---|---|---|---|---|
| `issue_id` | 文本，只读 | 系统 | 唯一、稳定，创建时生成，永不复用 | `string` | — |
| `instance_id` | 文本，只读 | 系统 | 标识所属实例；**不得**与另一实例共享同表 | `string` | — |
| `source_event_key` | 文本，只读 | 系统 | 原消息或事件的稳定键，用于去重 | `string` | — |
| `proposal_id` | 文本，只读 | 系统 | 溯源到提案 | `string` | — |
| `request_version` | 数字，只读 | 系统 | 需求变更版本，用于幂等与冲突 | `number` | — |
| `fingerprint` | 文本，只读 | 系统 | 归一化指纹，用于重复识别 | `string` | 截断到 128 字符，全量存本地 |
| `title` | 文本 | 两者 | 简短标题；人工可改 | `string` | 超 500 字符截断并注明 see_local |
| `description` | 多行文本 | 两者 | 需求正文；人工可补 | `string` | **超 2000 字符只写入摘要 + `detail_ref`**，全文存本地 |
| `detail_ref` | 文本，只读 | 系统 | 指向本地全文（如 `local://issue/<id>/description`） | `string` | — |
| `task_category` | 单选 | 两者 | 业务类别；人工可改以纠正分类 | `["dashboard"]` | — |
| `type` | 单选 | 两者 | 诉求性质（需求/Bug/改进/一次性） | `["improvement"]` | — |
| `priority` | 单选 | 两者 | 优先级；人工改需带来源 | `["P2"]` | — |
| `severity` | 单选 | 两者 | 仅 Bug 类使用 | `["S3"]` | — |
| `state` | 单选 | **系统** | 12 状态之一；人工**不可**直改（见 §6.4） | `["BACKLOG"]` | — |
| `state_reason` | 文本 | 系统 | 进入当前状态的原因 | `string` | — |
| `state_since` | 日期时间 | 系统 | 进入当前状态的时间 | `"YYYY-MM-DD HH:mm"` | — |
| `requested_deliverables` | 多选 | 两者 | 交付类型（text/structured/file/dataset/link） | `["text","link"]` | — |
| `acceptance_criteria` | 多行文本 | 两者 | **准入时固化**，之后变更需升 `request_version` | `string` | 超 2000 字符同上策略 |
| `acceptance_passed` | 复选框 | 系统 | 验收器结论（R23：≠ CLI 成功） | `true/false` | — |
| `acceptance_evidence` | 文本 | 系统 | 验收依据摘要 | `string` | 只写摘要，明细存本地 |
| `dispatch_eligible` | 复选框 | 系统 | 是否允许派单；人工可置 false 以暂缓 | `true/false` | — |
| `owner` | 人员 | 两者 | 业务负责人 | `[{"id":"ou_xxx"}]` | **须先解析 open_id，禁止猜测** |
| `requester` | 人员 | 系统 | 原诉求提出者 | `[{"id":"ou_xxx"}]` | 同上 |
| `chat_id` | 文本，只读 | 系统 | 原会话标识，用于回复路由 | `string` | 敏感：**不展示给非成员** |
| `thread_id` | 文本，只读 | 系统 | 原线程标识 | `string` | 同上 |
| `message_id` | 文本，只读 | 系统 | 原消息标识 | `string` | 同上 |
| `plan_date` | 日期时间 | 两者 | 计划执行日 | `"YYYY-MM-DD HH:mm"` | — |
| `next_run_at` | 日期时间 | 系统 | 下次运行时点（UTC 存储，展示本地） | `"YYYY-MM-DD HH:mm"` | — |
| `schedule_version` | 数字 | 系统 | 排期版本，人工改排期后递增 | `number` | — |
| `aging_level` | 数字 | 系统 | 老化等级，按 `aging_days_per_level` 计算 | `number` | — |
| `blocked_reason` | 多行文本 | 两者 | 阻塞原因 | `string` | 超长同 description |
| `blocked_by` | 文本 | 两者 | 阻塞依赖（如依赖另一 issue_id） | `string` | — |
| `attempt_count` | 数字 | 系统 | 已执行尝试次数 | `number` | — |
| `max_attempts` | 数字 | 系统 | 上限（默认 3） | `number` | — |
| `due_at` | 日期时间 | 两者 | 业务截止 | `"YYYY-MM-DD HH:mm"` | — |
| `result_url` | 超链接 | 两者 | 交付链接（仅 link 类） | ⚠️ **unverified**（00 未实测超链接 CellValue） | — |
| `result_text` | 多行文本 | 系统 | 文本类交付摘要 | `string` | 超长只写摘要 |
| `result_ref` | 文本，只读 | 系统 | 结构化/文件/数据集类交付的本地引用 | `string` | — |
| `artifact_urls` | 多选/文本 | 系统 | 派生便捷字段，**非必填** | ⚠️ **unverified**（多值链接形状未实测） | 超 20 条只写前 20 + 计数 |
| `delivery_type` | 单选 | 系统 | 实际达成的交付类型 | `["text"]` | — |
| `validation_summary` | 多行文本 | 系统 | 验收结论摘要 | `string` | — |
| `retry_count` | 数字 | 系统 | 重试次数 | `number` | — |
| `last_failure_code` | 文本 | 系统 | 稳定错误码 | `string` | — |
| `last_failure_at` | 日期时间 | 系统 | 最近失败时间 | `"YYYY-MM-DD HH:mm"` | — |
| `reconcile_state` | 单选 | 系统 | 跟踪核对结果（一致/漂移/未知） | `["consistent"]` | — |
| `sync_status` | 单选 | 系统 | 同步状态，**独立于业务状态** | `["synced"]` | — |
| `notification_state` | 单选 | 系统 | 通知状态，**独立于业务状态** | `["sent"]` | — |
| `created_at` | 日期时间 | 系统 | 创建时间 | `"YYYY-MM-DD HH:mm"` | — |
| `updated_at` | 日期时间 | 系统 | 最近更新 | `"YYYY-MM-DD HH:mm"` | — |
| `completed_at` | 日期时间 | 系统 | 完成时间 | `"YYYY-MM-DD HH:mm"` | — |
| `cancel_reason` | 文本 | 两者 | 取消原因 | `string` | — |
| `handoff_from` | 文本 | 系统 | 若由另一实例转交，记录来源实例 | `string` | — |
| `request_id` | 文本，只读 | 系统 | 最近一次写入的请求号，用于冲突协议 | `string` | — |
| `last_editor_type` | 单选 | 系统 | 最近编辑者类型（system/human） | `["human"]` | — |
| `version` | 数字 | 系统 | 乐观并发版本号 | `number` | — |

> **§9.6 强制约束**：写前必须用 `+field-list` 确认**真实可写字段**；**不得**把系统字段、公式字段、lookup 字段或附件字段当作普通 CellValue 写入。

---

## 3. 时区边界（真实张力，必须显式处理）

### 3.1 冲突陈述

| 来源 | 要求 |
|---|---|
| §11.3（需求） | 所有持久时间统一 **UTC 或带时区 RFC 3339** |
| 00 §3.3.1（实测） | 飞书 date/time CellValue 形状为 `"2026-03-24 10:00"`，**不带时区** |

这两条**不能同时字面成立**。必须显式定义转换边界。

### 3.2 规范（决策）

| 层 | 格式 | 说明 |
|---|---|---|
| **本地库所有 TIMESTAMP 列** | **RFC 3339 + UTC**，如 `2026-03-24T02:00:00Z` | 权威时间表示 |
| **内部 API/JSON Schema** | RFC 3339 + UTC | 与上一致 |
| **飞书表 date/time CellValue** | `YYYY-MM-DD HH:mm`，**实例本地时区墙上时间** | 仅展示与人工编辑 |
| **转换点** | **仅**在 `adapters/feishu-bitable` 的序列化/反序列化边界 | 核心与契约层永不接触裸串 |

**实例时区**来自配置 `timezone`（00 实测既有 cron 与 automations 均为 `Asia/Shanghai`，建议默认 `Asia/Shanghai`）。

### 3.3 算法

- **写**：`local_wall = utc_instant.inZone(instance_tz).format("YYYY-MM-DD HH:mm")`（**秒级截断**）。
- **读**：`utc = parseLocal(instance_tz, wall).toUTC()`。若裸串在夏令时跳变窗口内**不存在**，视为非法并拒绝该字段（不猜测）。
- **回拨歧义**：若裸串在回拨窗口内**出现两次**，取**较早**的那个瞬间，并在事件中记录 `dst_ambiguous: true`。

### 3.4 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 秒级截断 | 同一分钟内两次写入在表中不可区分 | 表内时间**永不作为业务判据**；判据只用本地库 UTC |
| 实例时区变更 | 既有裸串含义漂移 | §3.3 规定实例时区**一经绑定不可修改**；变更需迁移全表 |
| 夏令时（若改用非固定偏移时区） | 跳变/回拨 | 上述 §3.3 规则；建议默认使用无 DST 的 `Asia/Shanghai` |
| 人工改表内时间 | 本地 UTC 与表中墙上时间不一致 | 人工编辑走 §6.4 冲突协议，改的是**意图**，由系统重算 UTC |

---

## 4. 本地持久化结构（§6.3）

> 方言：SQLite（经 `node:sqlite`，00 实测 SQLite 3.53.1）。以下 DDL **经实测可执行**，含部分唯一索引语法。全部时间列为 UTC RFC 3339 文本。

### 4.1 proposals / proposal_messages

```sql
CREATE TABLE proposals (
  proposal_id        TEXT PRIMARY KEY,
  instance_id        TEXT NOT NULL,
  source_event_key   TEXT NOT NULL,
  fingerprint        TEXT NOT NULL,
  type               TEXT NOT NULL,
  task_category      TEXT,
  title              TEXT,
  description        TEXT,
  requested_deliverables TEXT,           -- JSON array
  state              TEXT NOT NULL,       -- RECEIVED/ASSESSING/NEED_INFO/DEFERRED/REJECTED/DUPLICATE/ADMITTED/WITHDRAWN/EXPIRED
  state_reason       TEXT,
  request_version    INTEGER NOT NULL DEFAULT 1,
  assessment_ttl_at  TEXT,
  admitted_issue_id  TEXT,
  requester_id       TEXT,
  chat_id            TEXT,
  thread_id          TEXT,
  message_id         TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_proposals_event ON proposals(instance_id, source_event_key);
CREATE UNIQUE INDEX ux_proposals_fingerprint_active
  ON proposals(instance_id, fingerprint)
  WHERE state IN ('RECEIVED','ASSESSING','NEED_INFO','DEFERRED');
CREATE INDEX ix_proposals_state ON proposals(instance_id, state, updated_at);

CREATE TABLE proposal_messages (
  message_row_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  proposal_id     TEXT NOT NULL REFERENCES proposals(proposal_id),
  direction       TEXT NOT NULL,          -- inbound/outbound
  message_id      TEXT,
  content         TEXT,
  created_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_proposal_messages_inbound
  ON proposal_messages(proposal_id, message_id) WHERE direction = 'inbound';
```

### 4.2 assessments

```sql
CREATE TABLE assessments (
  assessment_id   TEXT PRIMARY KEY,
  proposal_id     TEXT NOT NULL REFERENCES proposals(proposal_id),
  verdict         TEXT NOT NULL,          -- ADMIT/NEED_INFO/DEFER/REJECT/DUPLICATE
  reason_code     TEXT,
  reason_text     TEXT,
  capability_ok   INTEGER,
  permission_ok   INTEGER,
  resource_ok     INTEGER,
  evidence        TEXT,                   -- JSON
  created_at      TEXT NOT NULL
);
CREATE INDEX ix_assessments_proposal ON assessments(proposal_id, created_at);
```

### 4.3 issues

```sql
CREATE TABLE issues (
  issue_id        TEXT PRIMARY KEY,
  instance_id     TEXT NOT NULL,
  proposal_id     TEXT,
  request_version INTEGER NOT NULL DEFAULT 1,
  title           TEXT NOT NULL,
  description     TEXT,
  type            TEXT NOT NULL,
  task_category   TEXT NOT NULL,
  state           TEXT NOT NULL,
  state_reason    TEXT,
  state_since     TEXT NOT NULL,
  priority        TEXT,
  acceptance_criteria TEXT,
  requested_deliverables TEXT,            -- JSON array
  dispatch_eligible INTEGER NOT NULL DEFAULT 1,
  next_run_at     TEXT,
  schedule_version INTEGER NOT NULL DEFAULT 0,
  aging_level     INTEGER NOT NULL DEFAULT 0,
  plan_date       TEXT,
  due_at          TEXT,
  blocked_reason  TEXT,
  blocked_by      TEXT,
  attempt_count   INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 3,
  remote_record_id TEXT,
  remote_version  TEXT,
  sync_status     TEXT NOT NULL DEFAULT 'pending',
  notification_state TEXT NOT NULL DEFAULT 'pending',
  version         INTEGER NOT NULL DEFAULT 1,
  last_editor_type TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  completed_at    TEXT,
  CONSTRAINT uq_issues_instance UNIQUE (instance_id, issue_id)
);
CREATE INDEX ix_issues_dispatch ON issues(instance_id, state, next_run_at)
  WHERE dispatch_eligible = 1;
CREATE INDEX ix_issues_remote ON issues(instance_id, remote_record_id);
CREATE INDEX ix_issues_run ON issues(instance_id, task_category, state);

CREATE TABLE issue_events (
  event_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id    TEXT NOT NULL REFERENCES issues(issue_id),
  from_state  TEXT,
  to_state    TEXT NOT NULL,
  actor_type  TEXT NOT NULL,              -- system/human/scheduler/tracker
  actor_id    TEXT,
  reason_code TEXT,
  request_id  TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX ix_issue_events_issue ON issue_events(issue_id, created_at);
```

### 4.4 runs

```sql
CREATE TABLE runs (
  run_id           TEXT PRIMARY KEY,
  issue_id         TEXT NOT NULL REFERENCES issues(issue_id),
  instance_id      TEXT NOT NULL,
  attempt_no       INTEGER NOT NULL,
  logical_run_key  TEXT NOT NULL,          -- 幂等执行键
  state            TEXT NOT NULL,          -- PREPARED/SUBMITTING/SUBMISSION_UNKNOWN/RUNNING/SUCCEEDED/FAILED/CANCEL_REQUESTED/CANCELLED
  executor_id      TEXT NOT NULL,          -- dsh/openclaw
  handler_id       TEXT NOT NULL,
  external_task_id TEXT,
  execution_input  TEXT,                   -- 冻结输入 JSON
  input_hash       TEXT NOT NULL,
  started_at       TEXT,
  finished_at      TEXT,
  exit_code        INTEGER,
  failure_code     TEXT,
  reconcile_state  TEXT NOT NULL DEFAULT 'unknown',
  last_reconciled_at TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_runs_logical ON runs(instance_id, issue_id, logical_run_key);
CREATE UNIQUE INDEX ux_runs_attempt ON runs(issue_id, attempt_no);
CREATE INDEX ix_runs_state ON runs(instance_id, state);
CREATE INDEX ix_runs_external ON runs(executor_id, external_task_id);

CREATE TABLE run_results (
  run_id         TEXT PRIMARY KEY REFERENCES runs(run_id),
  result_type    TEXT NOT NULL,            -- text/structured/file/dataset/link
  payload        TEXT,                     -- JSON 或本地引用
  artifact_refs  TEXT,                     -- JSON array，派生便捷字段
  acceptance_summary TEXT,
  validation_evidence TEXT,
  created_at     TEXT NOT NULL
);
```

### 4.5 inbox_events

```sql
CREATE TABLE inbox_events (
  inbox_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id    TEXT NOT NULL,
  source         TEXT NOT NULL,            -- dsh/openclaw/human/feishu-table/scheduler/tracker
  external_event_key TEXT,
  event_type     TEXT NOT NULL,
  payload        TEXT NOT NULL,
  received_at    TEXT NOT NULL,
  processed_at   TEXT,
  process_result TEXT,
  dead_letter_at TEXT,
  attempts       INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX ux_inbox_key ON inbox_events(instance_id, source, external_event_key)
  WHERE external_event_key IS NOT NULL;
CREATE INDEX ix_inbox_unprocessed ON inbox_events(instance_id, processed_at) WHERE processed_at IS NULL;
```

### 4.6 effects / outbox

```sql
CREATE TABLE effects (
  effect_id       TEXT PRIMARY KEY,
  instance_id     TEXT NOT NULL,
  effect_type     TEXT NOT NULL,           -- table_write/notification/remote_update
  dedupe_key      TEXT NOT NULL,           -- 副作用去重键
  payload         TEXT NOT NULL,           -- **冻结写入意图**
  target          TEXT,
  state           TEXT NOT NULL DEFAULT 'pending',  -- pending/in_flight/succeeded/failed/abandoned
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error_code TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_effects_dedupe ON effects(instance_id, effect_type, dedupe_key);
CREATE INDEX ix_effects_pending ON effects(instance_id, state, next_attempt_at) WHERE state IN ('pending','failed');
```

### 4.7 leases / resource_locks

```sql
CREATE TABLE leases (
  lease_key    TEXT PRIMARY KEY,           -- 如 'scheduler' / 'worker'
  holder_id    TEXT NOT NULL,
  acquired_at  TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  pinned       INTEGER NOT NULL DEFAULT 0  -- ops.pin-leader 置 1
);

CREATE TABLE resource_locks (
  lock_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id    TEXT NOT NULL,
  resource_key   TEXT NOT NULL,            -- 如 dataset:<x> / dashboard:<y>
  holder_run_id  TEXT REFERENCES runs(run_id),
  acquired_at    TEXT NOT NULL,
  heartbeat_at   TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  released_at    TEXT
);
CREATE UNIQUE INDEX ux_resource_active ON resource_locks(instance_id, resource_key)
  WHERE released_at IS NULL;
```

### 4.8 sync_cursors / control_requests

```sql
CREATE TABLE sync_cursors (
  cursor_name   TEXT PRIMARY KEY,          -- table:<id> / view:<id>
  cursor_value  TEXT,
  last_full_scan_at TEXT,
  updated_at    TEXT NOT NULL
);

CREATE TABLE control_requests (
  request_id      TEXT PRIMARY KEY,        -- 幂等键
  instance_id     TEXT NOT NULL,
  operation       TEXT NOT NULL,
  subject_id      TEXT,
  expected_version INTEGER,
  payload         TEXT,
  state           TEXT NOT NULL DEFAULT 'accepted', -- accepted/applied/rejected
  reject_code     TEXT,
  created_at      TEXT NOT NULL,
  applied_at      TEXT
);
```

### 4.9 audit_events

```sql
CREATE TABLE audit_events (
  audit_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id  TEXT NOT NULL,
  occurred_at  TEXT NOT NULL,
  event_type   TEXT NOT NULL,
  actor_type   TEXT NOT NULL,
  actor_id     TEXT,
  subject_type TEXT,
  subject_id   TEXT,
  request_id   TEXT,
  reason_code  TEXT,
  redacted_detail TEXT,                    -- 已脱敏 JSON
  correlation_id TEXT
);
CREATE INDEX ix_audit_time ON audit_events(instance_id, occurred_at);
CREATE INDEX ix_audit_subject ON audit_events(subject_type, subject_id, occurred_at);
```

### 4.10 scheduler_runs

```sql
CREATE TABLE scheduler_runs (
  scan_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  instance_id    TEXT NOT NULL,
  trigger        TEXT NOT NULL,            -- cron/manual/catch_up
  mode           TEXT NOT NULL,            -- dry_run/real
  started_at     TEXT NOT NULL,
  finished_at    TEXT,
  scanned_count  INTEGER,
  scheduled_count INTEGER,
  skipped_count  INTEGER,
  error_code     TEXT,
  detail         TEXT
);
CREATE INDEX ix_scheduler_runs_time ON scheduler_runs(instance_id, started_at);
```

---

## 5. 唯一性与事务边界（§6.3 末段）

| 目标 | 键 | 实现 |
|---|---|---|
| 同一原事件不重复建提案 | `instance_id + source_event_key` | `ux_proposals_event` |
| 同指纹不重复建有效提案 | `instance_id + fingerprint`（仅活跃状态） | `ux_proposals_fingerprint_active`（部分索引） |
| 同一提案的有效准入 | `instance_id + proposal_id + request_version` | `ux_issues_instance` + 准入前查 `issues.proposal_id/request_version` |
| 工单唯一 | `instance_id + issue_id` | `uq_issues_instance` |
| 逻辑执行不重复 | `instance_id + issue_id + logical_run_key` | `ux_runs_logical` |
| 同工单尝试序号唯一 | `issue_id + attempt_no` | `ux_runs_attempt` |
| 外部事件不重复消费 | `instance_id + source + external_event_key` | `ux_inbox_key`（部分索引） |
| 副作用去重 | `instance_id + effect_type + dedupe_key` | `ux_effects_dedupe` |
| 控制请求幂等 | `request_id` | `control_requests` 主键 |
| 资源不双占 | `instance_id + resource_key`（仅未释放） | `ux_resource_active`（部分索引） |

**事务边界**：状态转移 + 事件写入 + effect 入队**必须在同一本地事务内**提交。飞书写入**不在**该事务内，只由 outbox 异步补偿。

---

## 6. 状态机

### 6.1 提案状态机（§7.1）

| 状态 | 含义 | 进入条件 |
|---|---|---|
| `RECEIVED` | 已接收原始诉求 | 事件去重通过 |
| `ASSESSING` | 评估中 | 开始补齐字段与能力检查 |
| `NEED_INFO` | 待补充信息 | 关键字段缺失或需用户澄清 |
| `DEFERRED` | 暂缓 | 资源/时间不合适，可后续再评 |
| `REJECTED` | 拒绝 | 权限不足、超出能力、重复且无增量 |
| `DUPLICATE` | 重复 | 命中既有活跃提案或工单指纹 |
| `ADMITTED` | 已准入 | 生成正式工单 |
| `WITHDRAWN` | 用户撤回 | 用户在原会话明确撤回 |
| `EXPIRED` | 过期 | 超过 `assessment_ttl_seconds`（默认 1800） |

> **R18**：对话状态**不混入**正式工单状态枚举。`NEED_INFO` 等只存在于提案侧。

### 6.2 正式工单状态机（§7.2，12 状态）

| 状态 | 含义 |
|---|---|
| `BACKLOG` | 已准入未排期 |
| `SCHEDULED` | 已排期待派 |
| `DISPATCHING` | 正在提交执行 |
| `RUNNING` | 执行中 |
| `BLOCKED` | 阻塞（等依赖/权限/提交不确定） |
| `VALIDATING` | 正在验收 |
| `RETRY_WAIT` | 失败后等待重试 |
| `AWAITING_ACCEPTANCE` | 待人工验收（必须由指定用户确认的标准尚未满足） |
| `CANCEL_REQUESTED` | 取消处理中（已接受取消，等待外部确认终止；**不能立即当成已取消**） |
| `COMPLETED` | 已完成 |
| `FAILED` | 最终失败 |
| `CANCELLED` | 已取消 |

> **枚举来源声明**：以上 12 个状态**逐字取自需求文档 §7.2**，是强制的正式工单状态枚举。
>
> **`PAUSED` 与 `HANDED_OFF` 不是正式工单状态**。`ops.pause` 是**派单器级**的运维开关（暂停领取新任务，跟踪与回写继续，见 06 §4），不写进 `issues.state`；跨实例转交是**提案侧**的处置结论，也不写进 `issues.state`。把这两者当作工单状态会污染 R18「对话状态不混入正式工单状态枚举」的边界。

### 6.3 状态转移图（§7.3 原样保留）

```mermaid
stateDiagram-v2
  [*] --> BACKLOG : admit
  BACKLOG --> SCHEDULED : scan/plan
  SCHEDULED --> DISPATCHING : tick(取到到期)
  DISPATCHING --> RUNNING : 提交确认
  DISPATCHING --> BLOCKED : 提交不确定/拒绝
  RUNNING --> VALIDATING : 执行返回
  RUNNING --> RETRY_WAIT : 可重试失败
  RUNNING --> BLOCKED : 需人工介入
  VALIDATING --> COMPLETED : 验收通过
  VALIDATING --> RETRY_WAIT : 验收不通过且可重试
  VALIDATING --> FAILED : 验收不通过且不可重试
  RETRY_WAIT --> SCHEDULED : 退避到期
  BLOCKED --> SCHEDULED : unblock
  BLOCKED --> FAILED : 放弃
  COMPLETED --> [*]
  FAILED --> [*]
  SCHEDULED --> CANCELLED : cancel
  BACKLOG --> CANCELLED : cancel
  BLOCKED --> CANCELLED : cancel
  RETRY_WAIT --> CANCELLED : cancel
  COMPLETED --> BACKLOG : reopen
  FAILED --> BACKLOG : reopen
  VALIDATING --> AWAITING_ACCEPTANCE : 需要人工验收
  AWAITING_ACCEPTANCE --> COMPLETED : 授权验收通过
  RUNNING --> CANCEL_REQUESTED : 请求取消
  CANCEL_REQUESTED --> CANCELLED : 确认已终止
  CANCEL_REQUESTED --> BLOCKED : 无法确认终止
  BLOCKED --> RUNNING : 找回原运行任务
```

### 6.4 完整状态转移表（§7.3 要求的产出）

操作者取值：`system` / `human` / `scheduler` / `tracker`。

| # | 转移 | 操作者 | 前置条件 | 事务内容 | 发出事件 | 拒绝码 |
|---|---|---|---|---|---|---|
| T01 | `[*] → BACKLOG` | system | 提案 `ADMITTED`；能力/权限/资源检查均 ok | 建 issue；写 issue_event；入队 effect(建表记录) | `issue.admitted` | `CAPABILITY_UNAVAILABLE` / `PERMISSION_DENIED` / `RESOURCE_INSUFFICIENT` |
| T02 | `BACKLOG → SCHEDULED` | scheduler | `dispatch_eligible=1`；排期计算成功 | 写 `next_run_at`；`schedule_version+1`；事件 | `issue.scheduled` | `STATE_TRANSITION_INVALID` / `VALIDATION_FAILED`(排期参数) |
| T03 | `SCHEDULED → DISPATCHING` | scheduler | 到达 `next_run_at`；获得资源锁；槽位可用；单主持有 | 建 run(`PREPARED`)→`SUBMITTING`；写锁；入队 | `run.submitting` | `RESOURCE_LOCKED` / `TOO_MANY_IN_FLIGHT` / `INVALID_STATE` |
| T04 | `DISPATCHING → RUNNING` | system | 执行器确认受理且返回句柄 | 写 `external_task_id`；run→`RUNNING` | `run.running` | `UPSTREAM_UNAVAILABLE` |
| T05 | `DISPATCHING → BLOCKED` | system | 提交结果不确定或执行器拒绝 | run→`SUBMISSION_UNKNOWN` 或 `FAILED`；写 blocked_reason | `run.submission_unknown` / `run.rejected` | `UPSTREAM_REJECTED` |
| T06 | `RUNNING → VALIDATING` | tracker | 执行器报告完成 | run→`SUCCEEDED`(候选)；事件 | `run.succeeded_candidate` | `INVALID_STATE` |
| T07 | `RUNNING → RETRY_WAIT` | tracker | 失败且按策略可重试，未达上限 | run→`FAILED`；`attempt_count+1`；算 `next_run_at` | `run.retry_scheduled` | `RETRY_EXHAUSTED` |
| T08 | `RUNNING → BLOCKED` | tracker | 失败但需人工（权限/输入/副作用风险） | run→`FAILED`；写 blocked_reason | `run.blocked` | — |
| T09 | `VALIDATING → COMPLETED` | system | **验收器判定通过**（R23：不得仅凭退出码 0） | 写 result；run→不变；`completed_at`；入队回写+通知 | `issue.completed` | `ACCEPTANCE_FAILED` |
| T10 | `VALIDATING → RETRY_WAIT` | system | 验收不通过且处理器声明可重试，未达上限 | 同 T07 的计数与排期 | `issue.validation_retry` | `RETRY_EXHAUSTED` |
| T11 | `VALIDATING → FAILED` | system | 验收不通过且不可重试或已达上限 | `completed_at` 不写；写失败码；入队通知 | `issue.failed` | — |
| T12 | `RETRY_WAIT → SCHEDULED` | scheduler | 退避到期且未取消 | 重算 `next_run_at` | `issue.rescheduled` | `INVALID_STATE` |
| T13 | `BLOCKED → SCHEDULED` | human/system | `issue.unblock` 调用；阻塞条件已解除 | 清 blocked_*；重排 | `issue.unblocked` | `INVALID_STATE` / `PRECONDITION_FAILED` |
| T14 | `BLOCKED → FAILED` | human | 明确放弃 | 写失败码 | `issue.failed` | `INVALID_STATE` |
| T15 | `{BACKLOG, SCHEDULED, BLOCKED, RETRY_WAIT} → CANCELLED` | human | `issue.cancel`；若在途则须先取消执行 | 清排期；若 run 在途→`CANCEL_REQUESTED`；入队通知 | `issue.cancelled` | `INVALID_STATE`（如已在 COMPLETED） |
| T16 | `COMPLETED → BACKLOG` | human | `issue.reopen`；新 `request_version` | 清 `completed_at`；重置 attempt_count（按策略） | `issue.reopened` | `INVALID_STATE` |
| T17 | `FAILED → BACKLOG` | human | `issue.reopen` | 同上 | `issue.reopened` | `INVALID_STATE` |
| T18 | `VALIDATING → AWAITING_ACCEPTANCE` | system | 存在**必须由指定用户确认**的验收标准 | 写 `state=AWAITING_ACCEPTANCE`；事件 | `issue.awaiting_acceptance` | `INVALID_STATE` |
| T19 | `AWAITING_ACCEPTANCE → COMPLETED` | human | `issue.accept`，且为**授权用户** | 写 acceptance_passed=true；completed_at；入队回写+通知 | `issue.completed` | `PERMISSION_DENIED` / `ACCEPTANCE_FAILED` |
| T20 | `BLOCKED → RUNNING` | tracker | **找回原运行任务**（非重派） | run 关联回原 external_task_id；恢复跟踪 | `run.recovered` | `UPSTREAM_UNAVAILABLE` |
| T21 | `RUNNING → CANCEL_REQUESTED` | human | `issue.cancel` 且执行在途 | run→`CANCEL_REQUESTED`；调执行器取消 | `run.cancel_requested` | `UPSTREAM_REJECTED`（执行器不支持取消，见 04 降级表） |
| T22 | `CANCEL_REQUESTED → CANCELLED` | tracker | 执行器确认已取消 | run→`CANCELLED`；issue→`CANCELLED` | `run.cancelled` | — |

### 6.5 非法转移（必须显式拒绝）

| 非法转移 | 拒绝码 |
|---|---|
| 任意状态 → `RUNNING`（除 `DISPATCHING`） | `STATE_TRANSITION_INVALID` |
| `COMPLETED` / `FAILED` → 除 `BACKLOG`(reopen) 外的任何状态 | `STATE_TRANSITION_INVALID` |
| `CANCELLED` → 任何状态 | `STATE_TRANSITION_INVALID`（终态；须新建提案，不做 reopen） |
| `AWAITING_ACCEPTANCE` → `COMPLETED` 而无授权用户 `issue.accept` | `PERMISSION_DENIED` |
| `CANCEL_REQUESTED` → `CANCELLED` 而执行器未确认终止 | `UPSTREAM_REJECTED`（保持取消处理中，不释放写权） |
| 人工直接改 `state` 为任意值 | `PERMISSION_DENIED`（见 §7.2） |
| `VALIDATING` → `COMPLETED` 而 `acceptance_passed != true` | `ACCEPTANCE_FAILED` |
| 同一 issue 并发两次 `DISPATCHING` | `TOO_MANY_IN_FLIGHT` |
| `expected_version` 不匹配 | `VERSION_CONFLICT` |

---

## 7. 执行与同步独立状态（§7.4）

| 维度 | 状态集 | 权威 |
|---|---|---|
| 业务状态 | 12 个（见 6.2） | 本地库 `issues.state` |
| 执行状态 | `PREPARED` / `SUBMITTING` / `SUBMISSION_UNKNOWN` / `RUNNING` / `SUCCEEDED` / `FAILED` / `CANCEL_REQUESTED` / `CANCELLED` | 本地库 `runs.state` |
| 同步状态 | `pending` / `in_flight` / `synced` / `failed` / `drifted` | `issues.sync_status` |
| 通知状态 | `pending` / `sent` / `delivered` / `read` / `failed` | `issues.notification_state` |

> **独立铁律**：同步状态与通知状态**不得**参与业务状态判定。同步失败**不等于**业务失败；已通知**不等于**已完成。（R19）

---

## 8. 表格人工编辑与冲突协议（§6.4）

### 8.1 九条规则（原样保留）

1. **系统字段受保护**：`state`、`issue_id`、`instance_id`、`sync_status` 等经 `+role-*`/`+advperm-*` 设为人工只读。
2. **人工可编辑字段清单**必须在配置中显式声明，不在清单内的字段一律不受理人工编辑。
3. **编辑须带来源**：系统通过 `last_editor_type` 与 `request_id` 识别来源。
4. **手填无请求号时按指纹生成事件，且不重复消费**（算法见 8.2）。
5. **同一字段的系统写入与人工写入冲突时，人工优先但须留痕**，并触发一次重新评估。
6. **人工改 `acceptance_criteria` 或 `requested_deliverables` 必须升 `request_version`**，旧执行记录保留。
7. **人工改 `next_run_at` / `plan_date` 只改意图**，UTC 由系统重算（见 §3）。
8. **删除记录视为取消意图**，但不物理删除本地数据。
9. **冲突必须在视图中可见**，`sync_status=drifted` 的记录进入"阻塞与失败"视图。

### 8.2 手填事件的指纹去重算法（§6.4 第 4 条的具体实现）

```text
输入：远端 record (record_id, 字段快照 snapshot, 最近修改时间 mtime)
步骤：
1. 若 record_id 已知于本地 → 走 issue.change 路径（带 expected_version），不生成指纹事件。
2. 若 record_id 未知：
   a. 计算 candidate_key = sha256(instance_id || table_id || record_id)
   b. 若 inbox_events 中 (instance_id,'feishu-table',candidate_key) 已存在 → 跳过（幂等）。
   c. 否则计算 content_fp = sha256(归一化人工可编辑字段值 || mtime 截断到分钟)
   d. 若存在同 content_fp 且 processed_at 非空的 inbox_event 且其内容与本次一致 → 视为重复，跳过。
   e. 否则写入 inbox_event(processed_at=NULL)，交由人工放行流程（不自动建工单）。
3. 任何情况下都不得仅凭字段相似就自动准入。
```

> **关键**：`mtime` 仅用于区分"同一 record 的多次编辑"，**不作为业务真值**；归一化须忽略系统字段与只读字段。

---

## 9. 迁移规则

| 项 | 规则 |
|---|---|
| Schema 版本 | `migrations/` 下按 `NNNN_name.sql` 顺序执行；记录于 `schema_migrations` |
| 向后兼容 | 新增列必须可空或有默认；删除列须先停用再删除（两阶段） |
| 飞书表字段迁移 | 字段新增/改名/类型变更**属安装与升级步骤**，不在运行期自动改表 |
| 存量表迁移清单（§14.3 第 6 条） | 每次迁移须产出：目标表/字段、旧值来源、新值映射、不可自动映射项的人工处置、回滚方式、验证查询 |
| 快照独立性 | 本地快照**不依赖二进制版本**（可用纯 SQL 工具读取） |
| 禁止默认自动裁撤 | 不得默认启用任何自动删除/裁撤数据的行为 |

---

## 10. 待验证项

| ID | 与本文的关系 |
|---|---|
| U-04 | `+record-upsert` 幂等语义决定 §4.6 effect 的唯一性是否需要远端辅助 |
| U-05 | 限流与批量上限（已知 batch-create ≤200）决定分页与退避参数 |
| U-06 | 正式 Base/表位置与字段权限方案决定 §2 的实际字段清单落地 |
| U-07 | 旧 automations 处置决定 `source_event_key` 是否可能与旧机制重复 |
