## 18. 参考资料与核实边界

本文以用户在“项目讲解”原对话、本次文档请求及后续“通用虚拟员工”定位修正中明确的需求为业务依据。原对话早期出现的中央共享需求池方案，已被“两套各自维护”的要求取代；早期“看板专用”的表述由本版“通用任务框架，看板首批接入”替代。

### v1.1 修订记录

- 产品目标扩展并澄清为虚拟员工可处理的通用需求、Issue 和一次性任务。
- 分离诉求性质、业务类别、交付类型，引入处理器／能力注册，执行接口统一为 `TaskExecutor`。
- 项目咨询可正式建单，按类别提供输入与验收规则，允许文字／结构化答案／文件／数据集交付。
- 同步修订架构、字段、配置、容量、里程碑、验收和上线阻塞条件；新增 R25～R28 与 A40～A45。
- 保留两实例独立、原聊天准入、本地调度和先 specs 后确认再开发的约定。v1.0 为历史稿，后续交给 DSH 应使用本版。

公开资料于 2026-11-02 查阅，仅用于确认项目定位与接口方向：

1. [DeepSeek Superagent 官方仓库与研究原型声明](https://github.com/deepseek-ai/dsh-superagent-prototype)
2. [Superagent 架构文档](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/007-architecture.md)
3. [Superagent Source 扩展 Cookbook](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/008-cookbook.md)
4. [OpenClaw Agent CLI](https://docs.openclaw.ai/cli/agent)
5. [OpenClaw Gateway 文档](https://docs.openclaw.ai/gateway)
6. [OpenClaw 自动化文档入口](https://docs.openclaw.ai/automation/cron-jobs)
7. [飞书多维表格记录读取 API 文档入口](https://open.feishu.cn/document/server-docs/docs/bitable-v1/app-table-record/list)
8. [飞书多维表格记录批量更新 API 文档入口](https://open.feishu.cn/document/server-docs/docs/bitable-v1/app-table-record/batch_update)

飞书页面在本次阅读工具中未返回可读接口正文，因此本文没有据此断言具体请求参数、原生创建幂等、字段权限、CAS、限流额度或事务能力；这些能力必须由 DSH 在实施环境通过官方文档、已安装工具帮助及测试资源核实。

本文件中的 `aim`、API 路径、JSON Schema、配置、状态和目录均为拟建框架的需求／建议设计。它们不能被当作 DSH、OpenClaw、Superagent 或飞书已经提供的原生接口。最终 specs 需固定实际依赖版本、命令与协议，并保留验证证据。

---

**交付给 DSH 后的第一步：只读探索并写 specs。下一步编码必须等待用户对 specs 的明确确认。**
