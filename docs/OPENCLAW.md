# OpenClaw 接入说明

把 Agent Issue Manager（AIM）执行层从 DSH 扩展到 OpenClaw。装完后，AIM 受理的工单可以交给 OpenClaw 的 agent 执行，结果同样通过验收器校验后才算完成。

---

## 一、先理解它在做什么

AIM 是一个任务管理内核，本身不产生结果；它把「一个需求」变成「一张工单」，然后交给某个执行器去干活。

    proposal → assessment → admitted → issue → scheduled
                                              → dispatched → 执行器执行
                                              → validated  → COMPLETED / 待验收

**执行器（executor）**是这个链路末端的一环。当前支持两种：

| 执行器 | 能力等级 | 能否查状态 | 能否取消 | 当前状态 |
|---|---|---|---|---|
| DSH | `derived` | 否 | 否 | 已验证可用 |
| OpenClaw | `derived` | 否 | 否 | 本文档接入 |

`derived` 的含义：执行器能跑任务并返回结果，但**不能查询运行中的状态，也不能取消**。这是 openclaw / dsh headless 命令行的真实能力边界，不是 AIM 的缺陷。

---

## 二、安装（一条命令）

```bash
cd $HOME/agent_issue_manager/integrations/openclaw
./install.sh --check    # 先看环境是否就绪，不改任何文件
./install.sh            # 正式安装
```

安装脚本会做四件事：

1. 校验 Node >= 24、openclaw 命令、配置文件
2. 检查 Gateway 可达性与 agent 是否存在
3. 把 `configs/aim.config.json` 里 `executors.openclaw` 改成 `enabled: true, mode: "derived"`
4. 跑一次真实模型调用确认连通

**不动 OpenClaw 安装件本体**（不修改 `node_modules`），升级 OpenClaw 不会把这些设置冲掉。

撤销：

```bash
./install.sh --uninstall    # 关回 mock，DSH 执行器不受影响
```

---

## 三、它到底怎么调用 OpenClaw

AIM 不走 webhook、也不起长驻进程，而是**每次任务启动一个 `openclaw agent` 子进程**：

```bash
openclaw agent --agent main \
               --message-file <临时文件> \
               --json --timeout 180
```

这条命令的契约是实测出来的（openclaw 2026.8.1），返回结构：

```json
{
  "runId": "4a863835-...",
  "status": "ok",
  "result": {
    "meta": {
      "agentMeta": { "sessionId": "1e1e3ff3-..." },
      "finalAssistantVisibleText": "{\"success\":true,\"deliverables\":[...]}",
      "stopReason": "stop"
    }
  }
}
```

AIM 取 `meta.agentMeta.sessionId` 作为任务句柄，取 `finalAssistantVisibleText` 解析交付物。

**刻意没有加 `--deliver`**。这个参数默认为 `false`，加上会把 agent 的回复直接投递到飞书等通道。AIM 要求结果先过验收器再出站，否则会出现「未经校验的内容已经发给了人」——这违反 R23。

---

## 四、交付物约定

AIM 让 OpenClaw 在回复末尾输出一个 JSON 代码块：

```json
{"success": true, "deliverables": [{"type": "text", "payload": "42"}]}
```

- `success: false` → 任务判失败，附 `error_code`
- 没有这个块 → **判失败**，不会因为「模型输出了点东西」就算成功

这就是 R23 的落地：**执行器自报成功不算数，必须过验收器**。

---

## 五、已知限制（务必读完）

| 限制 | 原因 | 影响 | 应对 |
|---|---|---|---|
| 不能查询运行状态 | openclaw agent 是一次性调用，无 status 接口 | tracker 无法对账在途任务 | 任务由 AIM 同步取回结果，不留悬挂 |
| 不能取消 | 无 cancel 接口 | `issue.cancel` 在 RUNNING 态无法中止执行 | 属 specs 04 §2.3 预授权降级路径 |
| 结果不跨进程 | derived 执行器结果缓存在内存 | AIM 进程崩溃后无法取回已完成结果 | 重启后该 run 进 `SUBMISSION_UNKNOWN` → `BLOCKED`，人工确认 |
| 并发受限 | `max_concurrent_runs: 1` | 同一时刻只跑一个任务 | 需要更高吞吐时改配置 |

**重要**：因为不能查询状态，AIM 不会在进程崩溃后自动重跑 —— 那可能导致任务被执行两次。它选择阻塞并等待人工确认，这是刻意的保守选择。

---

## 六、和现有 OpenClaw 自动化共存

你机器上已有 13 个 OpenClaw 自动化任务（`jobs:13`），其中若干会直接向飞书投递 dashboard 类内容。

**接入 AIM 后不要同时开**。两者都做「定时产出 dashboard 并推送」，会出现重复推送和口径冲突。这是 specs 里 R24 的硬性前置条件。

做法：

```bash
openclaw jobs list          # 查看现有自动化
# 对与 AIM dashboard 工单重叠的作业，先停用，确认 AIM 侧跑稳后再决定去留
```

---

## 七、验证是否真的装好了

```bash
# 1. 执行器自检
node $HOME/agent_issue_manager/tests/live/test-openclaw-live.ts
# 期望：submit: {"accepted":true,...} / success: true / deliverables: [{"type":"text","payload":"42"}]

# 2. 走完整链路（提案 → 准入 → 调度 → 派发 → 验收）
node $HOME/agent_issue_manager/tests/live/  # （文件名需核实）
```

---

## 八、常见问题

**Q：报 `openclaw: command not found`**
AIM 启动子进程时用的是登录 shell 之外的 PATH。确认 `command -v openclaw` 有输出；若在 systemd 下运行，需在 service 里补 PATH。

**Q：submit 返回 `SUBMISSION_UNKNOWN`**
说明 openclaw 输出无法解析为 JSON。看 ``/tmp/aim-oc-*`` 下的临时消息文件与日志。**不要**直接把这种情况当失败重试——可能是任务其实已经跑了。

**Q：结果一直是 `CAPABILITY_UNAVAILABLE`**
这里说的是「该能力不可用」，不是「结果取不到」：宿主没有按句柄取回结果的接口，结果只存在 AIM 进程内存里，进程重启过就还原不了。执行器因此在 `error_message` 里带上 `logical_run_key`，给人工留一条可操作的核对路径。这是 derived 执行器的固有局限，需要人工确认那张工单的实际产出，不要直接重跑。

**Q：能不能不装，继续只用 DSH？**
可以。DSH 执行器已经独立验证通过，OpenClaw 默认就是 `mode: mock, enabled: false`，不影响任何既有功能。
