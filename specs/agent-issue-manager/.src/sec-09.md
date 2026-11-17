## 9. 适配器设计与真实工作流调用

### 9.1 统一执行器契约

接口语义如下，类型定义与返回 Schema 需要在 specs 中细化。

```typescript
interface TaskExecutor {
  capabilities(): Promise<CapabilityReport>;
  preflight(input: ExecutionInput): Promise<PreflightResult>;
  submit(input: ExecutionInput, executionKey: string): Promise<SubmissionReceipt>;
  lookupByKey(executionKey: string): Promise<LookupResult>;
  getStatus(handle: ExecutionHandle): Promise<ExecutionStatus>;
  getResult(handle: ExecutionHandle): Promise<ExecutionResult>;
  cancel(handle: ExecutionHandle, reason: string): Promise<CancelReceipt>;
  recover(handle: ExecutionHandle): Promise<RecoveryResult>;
}
```

`lookupByKey` 必须能区分 `FOUND`、经可靠确认的 `NOT_FOUND`、`UNKNOWN`；短暂查不到、索引延迟或查询失败不能等同于从未启动。

可用于重提的 `NOT_FOUND` 还必须能排除原请求仍在途、排队或延迟接收的可能。没有这个保证且没有后端幂等提交时，一律按 `UNKNOWN` 处理；人工核对也需记录旧请求为何不会稍后生效的证据。

`CapabilityReport` 至少声明：调用模式、真实 Agent／profile、已启用处理器及版本、支持类别与交付类型、能力、数据范围、查询与取消支持、会话隔离、提交幂等与按键查找保证、可恢复性、验收能力、权限与健康、保证范围及验证时间。声明能力必须有证据；安装了某个运行时不等于自动支持全部任务类别。

### 9.2 执行输入与输出

执行输入必须冻结并保存：

- `instance_id`、`issue_id`、`run_id`、`request_version`、`attempt`、`execution_key`、`trace_id`。
- `type`、`task_category`、`task_handler_id` 与版本、按处理器 Schema 校验的 `task_input`、期望交付清单、验收器与版本。
- 已准入需求、验收标准、允许资源、数据／发布范围、禁止操作和执行预算。
- 已批准的 Agent／Skill／工作流入口标识、正确 Agent／profile、会话与工作目录、资源锁标识。
- 结构化结果协议、报告位置或本地回调地址；不给执行器任意修改管理库的权限。

输出至少包含：外部 task／session ID、运行状态、阶段、心跳或最后观测时间、产物引用、验证结果、结构化错误、是否可重试及取消确认。适配器验证身份、实例、run 和输入版本，不直接采纳任意模型文字作为成功回执。

`ExecutionResult` 应包含 `deliverables`、`summary`、可选 `answer_ref`／`data_refs`、`validation_checks`、`limitations`、`execution_ended_at` 及日志引用。每件交付物记录类型、名称、稳定引用、版本、访问范围及必要元数据。文本／结构化答案也必须有受限持久化记录，不仅存在于易丢失的临时聊天消息中。

`artifact_urls` 可作为链接类结果的派生便捷字段，不是通用必填项。返回退出码 0 只能证明调用进程正常退出，不能证明业务交付满足本工单验收。工单 `completed_at` 在最终验收通过时填写，与执行器结束时间分开。

非看板结果示例，供协议与验收器实现参考：

```json
{
  "schema_version": "1.0",
  "instance_id": "dsh-employee",
  "issue_id": "DSH-20261102-0002",
  "run_id": "run_consulting_example",
  "request_version": 1,
  "task_category": "consulting",
  "task_handler_id": "consulting.authorized-agent",
  "status": "SUCCEEDED",
  "deliverables": [
    {
      "id": "del_example_001",
      "kind": "text",
      "name": "项目方案评估意见",
      "content_ref": "result:run_consulting_example:report",
      "version": "1",
      "access_scope_ref": "scope_example_requester"
    }
  ],
  "summary": "已提交方案比较、前提假设、风险及建议，待指定业务人员确认决策相关判断",
  "validation_checks": [
    {"check_id": "requested_sections_present", "result": "pass"},
    {"check_id": "business_judgment_acceptance", "result": "human_required"}
  ],
  "limitations": ["建议基于已提供材料，尚未取得实际实施数据"],
  "execution_ended_at": "2026-11-02T15:00:00+08:00"
}
```

此例是执行器成功，工单仍应进入 `AWAITING_ACCEPTANCE`，不能将结构完整等同于咨询结论已经得到业务确认。任务本身未要求人工签字且全部可验证标准已通过时，可以自动完成；不因其属于咨询就一律强制人工验收。

### 9.2.1 各类任务的验收与副作用要求

| 类别 | 典型交付 | 可检查标准示例 | 重点边界 |
|---|---|---|---|
| dashboard | 看板链接、配置、校验报告 | 指标口径、筛选生效、数据核对、目标受众访问 | 发布范围、现有看板覆盖与并发 |
| data_extract | 结果集／CSV／表格／受限数据引用 | 字段、时间范围、粒度、过滤、行数／汇总抽检、编码与接收权限 | 防止越权导出；大数据不直接塞进聊天或工单正文 |
| data_process | 处理后数据、脚本执行记录、质量报告 | 输入输出 Schema、规则命中、行数／总量核对、空值／重复检查、可重复执行性 | 输入保护、覆盖授权、幂等写入、部分失败与回滚 |
| consulting | 分析意见、方案、评审文档、结构化答复 | 回答约定问题、证据／来源、事实与假设分离、建议理由、限制；主观项按约定验收 | 不捏造引用，不把自评分当事实正确性；建议不会自动授权实施 |
| general／扩展 | 注册 Schema 允许的交付物组合 | 工单标准与已注册验收器 | 无法验证关键条件时转人工／阻塞，不强制套用看板检查 |

这些为任务包的验收模板，具体阈值在准入时固化。只读任务仍可能涉及数据泄露，写入／发布任务的重试必须校验外部副作用；不能按类别统一判定“必定安全重跑”。

### 9.3 DSH 适配器

探索并记录 DSH 版本、profile、现有 Agent 的 Skill／工具／环境、模型配置、CLI 或程序化 Session 入口以及任务查询和恢复能力。

选择顺序：优先已有稳定、可查询且保留正确权限的本地接口；若只有 CLI，则开发受控包装层。不能凭空发明 `dsh run` 等命令，也不能创建缺少所选任务所需的原有工具的“空白 Agent”冒充复用。

后台任务使用独立执行 Session，不能污染用户聊天 Session；同时保留 issue 与原对话映射。禁止安装原版 Superagent 时顺便覆盖现有默认 profile。

### 9.4 OpenClaw 适配器

官方文档提供 Agent CLI 和 Gateway 入口，但本机是否支持具体参数、如何选择现有 Agent、建立独立会话、获取完成结果和取消任务，必须以本机版本与能力探测为准。[Agent CLI](https://docs.openclaw.ai/cli/agent)、[Gateway 运行文档](https://docs.openclaw.ai/gateway)

不得仅凭 CLI 可以执行一次对话就声称具备持久任务 ID、原生幂等或可靠取消。不能为了方便而通过飞书给自身发任务；执行器调用不得启用会把任务指令或内部结果自动发送到聊天的投递选项。用户通知统一由 Reply Adapter 控制。

即使官方提供其他无 Gateway 执行模式，也只有在确认能复用当前 Agent 配置、权限与工作流时才可选用。不能默认换成另一种空白运行模式。

### 9.5 CLI 包装层的最低要求

当后端缺乏完整异步任务接口时，包装层应提供：持久作业清单、受控进程监管、执行键映射、输入文件、状态／结果文件、受限输出目录和结果原子写入。进程 PID 只可作为辅助，需结合启动时间、会话或其他证据防止 PID 复用误判。

包装层同样存在“写清单与启动子进程之间崩溃”的窗口，必须明确其恢复算法。无法证明是否启动时保持 `SUBMISSION_UNKNOWN`、占用执行权并停止自动重派；不能用一个本地文件名就宣称端到端恰好执行一次。

如旧任务可能继续写同一目标对象，必须有目标资源锁与提交栅栏，或确认旧任务停止后才允许新任务。若现有发布流程不支持栅栏，则采用“确认终止后重试”的保守方式，不能让新旧任务并行修改同一产物。

### 9.6 飞书表格与原聊天适配器

- 表格适配器必须验证 app／table／field ID、字段类型、枚举、权限、分页与批量操作返回的逐项结果。
- 限流和错误按实际 API 返回分类；不硬编码未经核实的额度或批量上限。
- 完整扫描须处理全部分页；增量扫描不能漏掉旧工单上的控制字段变更，需有周期性全量核对。
- 仅允许写入配置白名单内的表和字段；新表／字段创建属于明确安装步骤，不能在运行期因一个拼写错误自动建表。
- Reply Adapter 复用现有 Agent 的消息回复授权与线程定位，不扩大聊天监听范围，也不维护第二个消息消费者。
- 若现有 Agent 只支持同步回复、不支持后台原线程反馈，则在 specs 中提出最小插件／桥接扩展并说明权限；这会影响闭环验收，不能以表格更新冒充聊天反馈已完成。

<a id="sec-10"></a>
