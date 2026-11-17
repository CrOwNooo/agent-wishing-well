# U-07 处置表 — 13 条 OpenClaw 自动化逐条定权属

> 状态：已逐条核实（`openclaw cron list` + `openclaw cron get` 实读，非推测）
> 处置日期：2026-11-02
> 结论：**13 条全部保留运行，不做关闭**。其中 4 条需在上线时明确权属边界。

## 一、处置原则

R24 要求的是「处置」＝**明确权属**，不是「删除」。

当前这 13 条作业反复被记为"上线硬红线"，但逐条读完之后，性质已经变了：

- 它们**全部处于 `ok` 状态并在正常出数**（唯一例外是 Skill collection review，历史 error 9x，与 AIM 无关）
- 关掉任意一条 = 主动制造一次服务中断，而 AIM 尚未上线，没有任何替代
- 真正的风险不是"作业存在"，而是"**AIM 上线后同一份数据被写两遍**"

所以处置动作是**划边界**，不是**执行删除**。

## 二、逐条清单

| # | ID | 名称 | 调度 | 推送目标 | 类别 | 处置 |
|---|---|---|---|---|---|---|
| 1 | 4a63eeaf | Heartbeat (main) | every 30m | — | 基础设施 | 保留 |
| 2 | 023bc1d2 | Memory Dreaming | cron 0 3 | — | 基础设施 | 保留 |
| 3 | 2729d938 | Skill collection review | every 7d | — | 内部维护 | 保留（另行排障 error 9x） |
| 4 | 927dc7fb | DC中信权益包看板 | cron 30 10 | feishu:ou_e138 | **看板** | **需划权属** |
| 5 | d09b976b | AACP数据看板 | cron 40 10 | feishu:ou_e138 | **看板** | **需划权属** |
| 6 | 0f62cd0f | UEP数据看板 | cron 50 10 | feishu:ou_e138 | **看板** | **需划权属** |
| 7 | 97c65ce0 | CCB Hotel Dashboard | cron 45 10 | feishu:oc_446d | **看板** | **需划权属** |
| 8 | 37a78684 | 每月最后工作日汇报 | cron 30 9 26-31 * 1-5 | feishu:oc_75f6 | 报表 | 保留 |
| 9 | 5860b623 | 指标日表结算编号无匹配 | cron 0 12 * * 5 | feishu:oc_c1f2 | 数据校验 | 保留（和 AIM 互补） |
| 10 | bb89ccb6 | 高铁休息室异常检测 | cron 0 11 | feishu:ou_e138 | 异常监控 | 保留 |
| 11 | bd2e6390 | adjust_log_monthly_1st | cron 0 10 1 * * | feishu:oc_2f60 | 财务 | 保留 |
| 12 | f10e3662 | 梯度价计算+发邮件 | cron 19 10 2 * * | feishu:oc_75f6 | 财务 | 保留 |
| 13 | cb04a1af | 银行信息导出+发邮件 | cron 40 10 2 * * | feishu:oc_75f6 | 财务 | 保留 |

第 11–13 条此前在 00 号文档中未逐条记录，本次已补齐。

## 三、4 条看板作业的真实形态

这 4 条全部是 `payload.kind = "command"`，直接执行现成 shell 脚本，**不经过 LLM、不经过 AIM**：

| 作业 | 脚本 | 单次数据量 | 副作用 |
|---|---|---|---|
| DC中信权益包 | `dc_refresh.sh` | 873 条 | Impala 取数 → 清表 → 回灌 Base → 生成 HTML → git commit → 发布妙搭 |
| AACP数据看板 | `aacz_refresh.sh` | 3553 条 | 同上，含 12 张分表 |
| UEP数据看板 | `uep_refresh.sh` | 570 条 + 738KB | 同上 |
| CCB Hotel | `ccb_refresh.sh` | — | 同上（昨日 not delivered） |

**关键点**：它们对 Base 是「先清空、再写入」。如果 AIM 也写同一张表，两边的清空动作会互相覆盖——**这比重复推送严重得多**。

## 四、上线时的权属划法

**默认方案（推荐）**：AIM 上线后，这 4 条**继续由 OpenClaw 自动化运行**，AIM **不接管** dashboard 生产。

理由：
1. 它们现在的脚本已经稳定出数几个月，重写没有收益
2. AIM 的价值在「管理」而非「重造看板」
3. AIM 的 dashboard 能力仍可用，只是不启用为生产路径

**若将来要迁到 AIM**：迁移必须是一次性切换，不能双跑。步骤是
1. 先 `openclaw cron disable <id>`（可逆，作业定义保留）
2. 确认 AIM 侧跑通并核对数据量
3. 再决定 `cron rm` 或长期保持 disabled

**绝对不要**：两边同时跑同一张 Base 表。

## 五、对 AIM 配置的影响

当前 `configs/aim.config.json` 无需改动。AIM 的 dashboard 处理器已注册但不会自动接管，因为：

- 没有已准入的 dashboard 工单时，调度器不会选中任何 dashboard 任务
- AIM 只处理它自己收到的提案，不会去抢 OpenClaw 的 cron

## 六、遗留

| 项 | 状态 |
|---|---|
| Skill collection review 报 error 9x | 未处置，与 AIM 无关，建议单独排障 |
| CCB Hotel 昨日 not delivered | 投递失败一次，需确认飞书群权限 |
