## 8. 服务契约、API 与 CLI

### 8.1 接口边界

以下均为**本项目拟实现接口**，不是 DSH 或 OpenClaw 原生命令。CLI 与本地 RPC／HTTP 如同时提供，必须调用同一应用服务和状态机，不能各写一套业务规则。

默认使用本地 CLI 或 Unix Domain Socket；如需要 HTTP，仅绑定本机回环并认证，不能默认暴露到局域网。CLI 即使可由当前系统用户运行，也必须遵守实例策略，不提供跨实例隐式权限。

### 8.2 必需逻辑操作

| 操作 | 输入重点 | 返回／约束 |
|---|---|---|
| `proposal.create` | 可信来源上下文、结构化或原始请求、幂等键 | proposal ID、版本；不直接入正式表 |
| `proposal.supplement` | proposal ID、期望版本、补充内容、actor | 更新版本；并发旧版本返回冲突 |
| `proposal.assess` | proposal ID、当前版本 | assessment、五类结论之一 |
| `proposal.admit` | 有效 ACCEPT 评估 ID、版本、幂等键 | 稳定 issue ID、远端记录与同步状态；内部可自动紧接评估调用 |
| `issue.get`／`issue.list` | 本实例范围、actor、过滤条件 | 权限过滤后的工单状态与同步时间 |
| `issue.change` | 变更内容、期望版本、actor | 新提案或生效业务输入，不直接改活动输入 |
| `issue.cancel` | issue ID、原因、版本、actor | 已取消或取消处理中，不能伪造终止确认 |
| `issue.retry`／`issue.reopen` | 原因、期望版本、actor | 重新检查权限、范围、预算及旧任务终态 |
| `issue.unblock` | 阻塞项、补充证据、期望版本、actor | 重新验证解除条件；不是强制清空错误并派单 |
| `issue.accept` | 验收身份、结果、证据、版本 | 完成或返回修复／变更流程 |
| `scheduler.scan` | 实例、扫描槽、dry-run | 计划摘要与扫描结果；dry-run 不产生副作用 |
| `dispatcher.tick` | 实例、当前时间 | 领取到期任务、更新队列；受单主与资源锁约束 |
| `tracker.reconcile` | 实例或 run ID | 真实状态与恢复动作；不以查询名义启动新任务 |
| `ops.pause`／`ops.resume` | 授权运维身份、原因 | 暂停／恢复新派单；跟踪、回写继续运行 |
| `ops.doctor` | 实例、只读检查选项 | 配置、Schema、权限、执行器和调度健康结果 |

### 8.3 请求信封与身份

接入桥将身份信息放入经认证的工具元数据，而不是让模型自行填写并信任 `requester_id`。下例 `context` 是可信接入层生成的上下文，若走 HTTP 必须与认证会话或签名校验绑定。

```json
{
  "schema_version": "1.0",
  "request_id": "req_example_001",
  "instance_id": "dsh-employee",
  "idempotency_key": "feishu:event-example:submit:1",
  "context": {
    "actor_type": "agent",
    "actor_id": "trusted-agent-example",
    "on_behalf_of": "verified-user-example",
    "chat_id": "chat-example",
    "thread_id": "thread-example",
    "message_id": "message-example"
  },
  "payload": {
    "type": "feature",
    "task_category": "dashboard",
    "title": "客户毛利趋势看板",
    "description": "按月展示收入、成本和毛利率，支持客户筛选",
    "requested_deliverables": [{"kind": "link", "purpose": "可访问的交互看板"}],
    "acceptance_criteria": [
      "月度指标遵循已确认口径",
      "客户筛选对相关图表生效",
      "指定受众可访问结果"
    ]
  }
}
```

统一响应至少包含 `request_id`、`instance_id`、业务结果、当前版本、`sync_status` 和结构化错误；耗时操作返回可查询任务／工单引用，客户端超时不代表操作未发生。

协议要求：UTF-8、明确空值语义、日期使用带时区 RFC 3339 或明确约定的 UTC 时间戳、枚举固定、分页显式、未知字段策略明确。不得让日志文本混入标准 JSON 输出。

稳定错误码至少包括 `INVALID_ARGUMENT`、`UNAUTHENTICATED`、`FORBIDDEN`、`INSTANCE_MISMATCH`、`NOT_FOUND`、`VERSION_CONFLICT`、`IDEMPOTENCY_CONFLICT`、`ASSESSMENT_EXPIRED`、`INVALID_TRANSITION`、`CAPABILITY_UNAVAILABLE`、`SCHEMA_MISMATCH`、`RESOURCE_BUSY`、`SUBMISSION_UNKNOWN`、`RATE_LIMITED`、`UPSTREAM_UNAVAILABLE`。错误响应提供 `retryable`、可选 `retry_after`、脱敏说明和关联 ID；`retryable` 只描述该操作是否可安全重试，不能被解释为允许从头重跑整个业务任务。

### 8.4 拟建 CLI 示例

下列命令仅用于约定本项目未来的命令风格，**现在不应执行，也不是已安装工具说明**。最终参数以批准的 specs 为准。

```bash
aim --config ./configs/dsh.yaml doctor --json
aim --config ./configs/dsh.yaml proposal assess --proposal-id prp_example_001 --json
aim --config ./configs/dsh.yaml issue get --id DSH-20261102-0001 --json
aim --config ./configs/dsh.yaml scheduler scan --dry-run --json
aim --config ./configs/dsh.yaml scheduler scan --json
aim --config ./configs/dsh.yaml tracker reconcile --run-id run_example_001 --json
aim --config ./configs/dsh.yaml ops pause --reason "维护" --json
```

- 标准输出只放结构化结果，诊断写标准错误并脱敏。
- 请求正文优先通过 stdin 或受限文件传入，不放进可见的进程命令行。
- 凭据不作为 CLI 参数传入，不开启输出完整认证环境的调试模式。
- 退出码建议：0＝命令已正常处理（含 NEED_INFO／REJECT 等业务结论），2＝参数／Schema 错误，3＝认证／权限错误，4＝版本／幂等冲突，5＝依赖暂不可用，6＝内部错误。业务结论读取 JSON，不单看退出码。

### 8.5 可选本地 HTTP 映射

如探索证明接入需要 HTTP，可提供 `POST /v1/proposals`、`POST /v1/proposals/{id}/assess`、`POST /v1/proposals/{id}/admit`、`GET /v1/issues/{id}` 和受保护的操作接口。第一版不要求同时实现所有传输形式。

要求请求认证、实例绑定、`Idempotency-Key`、`expected_version`、请求体限制、超时与审计；同一幂等键搭配不同规范化负载应返回冲突，不能覆盖原请求。

<a id="sec-9"></a>
