## 7. 状态机与变更规则

### 7.1 准入前提案状态（仅本地）

`RECEIVED → ASSESSING → NEED_INFO／DEFERRED／REJECTED／DUPLICATE／ADMITTED`。

- `NEED_INFO → ASSESSING`：收到经授权的补充信息，需求版本递增。
- `DEFERRED → ASSESSING`：暂时错误解除后重评，受评估重试上限限制。
- `ADMITTED`：关联一个正式 issue ID；重复调用返回同一个工单。
- 提案可以 `WITHDRAWN` 或 `EXPIRED`；拒绝后重新提交产生新评估版本，保留关联。
- 只有有效 `ACCEPT` 能触发正式工单创建；对话状态不混入正式工单状态枚举。

### 7.2 正式工单状态

| 机器状态 | 中文展示 | 含义与进入条件 |
|---|---|---|
| `BACKLOG` | 待排期 | 已通过准入；若首次写表未完成，附加同步中说明，禁止派单 |
| `SCHEDULED` | 已排期 | 计划开始已生效、条件可解释，尚未派出 |
| `DISPATCHING` | 正在派发 | 已持久化执行意图并占用容量，外部是否接收仍需确认 |
| `RUNNING` | 执行中 | 外部任务启动已被可靠确认 |
| `VALIDATING` | 验收中 | 外部执行成功，正在检查产物及验收条件 |
| `AWAITING_ACCEPTANCE` | 待人工验收 | 必须由指定用户确认的标准尚未满足 |
| `RETRY_WAIT` | 等待重试 | 旧尝试已确认终止、允许安全重试，且预算未耗尽 |
| `BLOCKED` | 已阻塞 | 缺权限、数据、能力、依赖，或执行结果不确定；记录原因和责任人 |
| `CANCEL_REQUESTED` | 取消处理中 | 已接受取消请求，等待外部确认终止；不能立即当成已取消 |
| `COMPLETED` | 已完成 | 当前需求版本验收通过，证据和结果已本地持久化 |
| `FAILED` | 已失败 | 不可恢复错误或安全重试预算耗尽 |
| `CANCELLED` | 已取消 | 未启动时取消，或已确认外部任务终止 |

### 7.3 主要状态转移

```mermaid
stateDiagram-v2
    [*] --> BACKLOG: 有效准入
    BACKLOG --> SCHEDULED: 排期生效
    SCHEDULED --> DISPATCHING: 到期且检查通过
    DISPATCHING --> RUNNING: 确认已启动
    DISPATCHING --> BLOCKED: 提交结果不确定
    RUNNING --> VALIDATING: 执行成功
    VALIDATING --> COMPLETED: 自动验收通过
    VALIDATING --> AWAITING_ACCEPTANCE: 需要人工验收
    AWAITING_ACCEPTANCE --> COMPLETED: 授权验收通过
    RUNNING --> RETRY_WAIT: 可安全重试的失败
    VALIDATING --> RETRY_WAIT: 可安全重试的验收失败
    RETRY_WAIT --> SCHEDULED: 重试到期
    RUNNING --> BLOCKED: 外部阻塞或失联
    BLOCKED --> SCHEDULED: 阻塞解除且确认无旧任务
    BLOCKED --> RUNNING: 找回原运行任务
    SCHEDULED --> CANCELLED: 启动前取消
    RUNNING --> CANCEL_REQUESTED: 请求取消
    CANCEL_REQUESTED --> CANCELLED: 确认已终止
    CANCEL_REQUESTED --> BLOCKED: 无法确认终止
    COMPLETED --> BACKLOG: 授权重新打开并重评
    FAILED --> BACKLOG: 授权重试并重评
```

该图展示主路径，以下规则同样属于强制状态机规范，specs 必须产出完整转移表，包含操作者、前置条件、事务、事件和拒绝码。

- `BACKLOG`、`RETRY_WAIT`、无活动执行的 `BLOCKED` 可授权取消；`DISPATCHING` 取消必须先核实外部是否已启动。
- 任意未结束状态遇不可重试错误可进入 `FAILED`；若旧任务仍可能运行，必须保持阻塞和资源占用，不能以失败状态释放执行权。
- `DISPATCHING` 已确认从未启动且发生可恢复错误，可进入 `RETRY_WAIT`；不确定是否启动则进入 `BLOCKED`。
- 执行中失去权限或需补资料进入 `BLOCKED`，保存阶段、活动 run 和恢复条件；不能因等待用户就丢弃旧任务。
- `BLOCKED` 找回原执行结果后可进入 `VALIDATING`，找回取消确认可进入 `CANCELLED`；不是一律重新派单。
- `SCHEDULED → BACKLOG` 用于重新规划；计划时间变更记录排期版本。依赖失效不能继续执行。
- 人工验收拒绝必须给原因；同一范围修复可在确认旧尝试结束后进入 `RETRY_WAIT`，新增范围走新版本重新准入。
- `COMPLETED`、`FAILED` 重新打开须授权和重新评估，递增需求／执行代次，不覆盖历史。已取消工单默认新建关联提案重新准入。
- 状态转移与 run 更新、审计、回写／通知事件在同一数据库事务内提交。

### 7.4 执行与同步是独立状态

执行记录至少区分 `PREPARED`、`SUBMITTING`、`SUBMISSION_UNKNOWN`、`RUNNING`、`SUCCEEDED`、`FAILED`、`CANCEL_REQUESTED`、`CANCELLED`。`SUBMISSION_UNKNOWN` 对应工单阻塞，但仍占用逻辑执行权。

`sync_status`、通知状态与工单业务状态独立：完成但写表失败仍为本地 `COMPLETED`，继续回写；不能重新执行以“修复同步”。实际终止时间、失败时间单独记录，不混用验收完成时间。

<a id="sec-8"></a>
