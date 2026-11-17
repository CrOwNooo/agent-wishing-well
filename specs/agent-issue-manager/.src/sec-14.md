## 14. 配置、部署、升级与日常运维

### 14.1 配置示例

以下是拟建应用配置，`${...}` 表示拟支持的环境引用语法，不保证已被现有运行时支持。路径、资源 ID、后端入口和时槽预算须由探索结果填写。

```yaml
schema_version: "1.0"
instance_id: dsh-employee
backend: dsh

storage:
  state_dir: /var/lib/agent-issue-manager/dsh-employee
  database: sqlite

feishu:
  base_app_token: ${DSH_ISSUE_BASE_APP_TOKEN}
  issues_table_id: ${DSH_ISSUES_TABLE_ID}
  credential_ref: env:DSH_FEISHU_CREDENTIAL_REF
  field_map_file: ./field-maps/dsh-employee.yaml

intake:
  allow_direct_table_intake: false
  assessment_ttl_seconds: 1800
  proposal_retention_days: 30
  default_priority: P2

scheduler:
  timezone: Asia/Shanghai
  daily_scan_cron: "0 9 * * *"
  dispatcher_interval_seconds: 60
  tracker_interval_seconds: 30
  max_concurrent_runs: 1
  catch_up: latest_once
  aging_days_per_level: 7
  dispatch_input_max_age_seconds: 120

tasks:
  registry_file: ./task-handlers/dsh-employee.yaml
  enabled_handlers: [dashboard.existing-workflow]
  allow_unregistered_handler: false
  result_schema_ref: ./contracts/task-result.schema.json

execution:
  profile_ref: ${DSH_EXISTING_AGENT_PROFILE_REF}
  adapter_binding_file: ./bindings/dsh-employee.yaml
  isolated_execution_session: true
  wall_timeout_seconds: 7200
  max_execution_attempts: 3
  retry_backoff_seconds: [300, 900]
  unknown_submission_policy: block_and_reconcile

notifications:
  mode: existing_agent_reply_adapter
  dispatch_via_chat: false
  deduplicate: true

security:
  policy_file: ./policies/dsh-employee.yaml
  bind: unix_socket
  allowed_resource_file: ./resources/dsh-employee.yaml
```

OpenClaw 使用另一份配置，至少更换 instance、backend、状态目录、表标识、凭据引用、字段映射、处理器注册与 Agent 配置和适配绑定；不是只改 `backend` 一项就默认可用。

示例仅启用看板处理器，符合初期只开放看板的部署选择；后续经能力、权限和测试核实后添加 `data.extract`、`data.process`、`consulting.authorized-agent` 等注册项。各处理器在注册文件绑定自己的真实入口、Schema、验收和资源策略，不能把一个全局 `workflow_ref` 写死为看板工作流。

安装时建立实例与目标表的归属绑定，并在启动／doctor 时核对：配置的实例 ID、表归属和已有记录中的实例 ID 必须一致；部署清单应拒绝两实例意外绑定同一 Issues 表或同一状态目录。归属信息的具体存储方式由 specs 确定，不能依赖用户始终手工填对配置。

`/var/lib/...` 仅为示例路径，实际可选当前 WSL 服务账户可写的 Linux 目录，不要求为遵循示例授予额外管理员权限。

### 14.2 建议工程结构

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

目录和语言可按实际仓库调整，但依赖边界、实例隔离和单一状态机不能被目录调整削弱。

### 14.3 安装与切换

1. 生成环境报告，识别两个 Agent 现有需求入口和旧扫描／定时机制。
2. 明确两份表、字段映射、授权、工作目录和服务名称；先在测试资源验证。
3. 批准后创建必要 Schema 和本地状态目录，安装两份独立配置及接入桥。
4. 运行只读 doctor 与 dry-run，验证字段、权限、真实 Agent 能力及无跨实例访问。
5. 记录旧扫描器已领取和正在运行的任务；停止旧的新领取逻辑，保留旧 run 的跟踪或完成迁移，不能双写双派。
6. 对存量表做显式迁移清单：逐条确认受理依据、状态、外部任务和产物；无准入证据的旧行不自动执行。
7. 分实例启用，先使用一个受控样例验证闭环，再逐步开放。另一实例未完成时继续标记为未上线。

### 14.4 运行操作

- `pause`：停止新派单，继续跟踪、取消、验收、回写和通知。
- `resume`：先健康检查、reconcile 和权限复核，再恢复新派单。
- `doctor`：默认只读；有副作用的连通性／执行测试必须使用明确测试模式和测试资源。
- `retry`：显示原错误、旧 run 终态及副作用风险，满足安全条件后才创建新 attempt。
- `recover`：按执行键、外部任务、结果文件和产物查明状态；恢复动作和操作者写入审计。
- `export`：导出脱敏运行摘要或审计，不能同时导出秘密值。
- `backup`：使用数据库一致性备份机制，不随意复制活跃 WAL 文件组合；配置与必要密钥引用分开备份。

### 14.5 备份、回滚和卸载

建议每日备份、升级前额外备份；备份加密或采用受限存储，并定期验证可恢复。推荐初始目标为 RPO 不超过 24 小时、在演练环境 RTO 不超过 60 分钟，具体随现有备份能力确认。

备份落后期间的外部任务不可仅靠旧数据库判断。恢复后先冻结派单，枚举并核对执行器与远端记录；核对完成前不得自动重跑。

升级要求声明应用版本、Schema 版本、适配器与后端兼容版本。迁移可预览、有备份和回滚说明；不能用自动删除未知字段完成迁移。

回滚先暂停派单、保存活动 run，再停止新版本并恢复兼容版本；若数据库不可降级，应提供前向修复或一致性恢复方案。保留原 Agent 的正常聊天能力，不能将卸载管理器等同于删除原 Agent 及业务系统。

卸载时停止相关定时器、服务和接入桥，保留工单、审计、结果和必要幂等映射的导出；是否删除表与历史数据由用户另行决定。

<a id="sec-15"></a>
