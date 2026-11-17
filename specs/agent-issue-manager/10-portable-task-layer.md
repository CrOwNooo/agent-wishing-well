# 10 · 可移植任务层设计（Portable Task Layer）

> Status: Draft 0.1 · 2026-11-11 · 重定义 02-architecture.md §1.1「三个运行时不合并」的落地口径
>
> 本文回答一个问题：**当每个 Agent 宿主都已自带 taskboard 时，AIM 还剩什么价值？**

---

## 0. 前提修正（为什么推翻旧结论）

2026-11-09 的复核结论是「AIM 从未上线，建议归档」。其判据是：**用户只有 1 个 OpenClaw agent，AIM 的多实例路由价值为零。**

2026-11-11 用户澄清真实诉求：

> 「这套工具我如果想迁移到 hermes 和 deepseek harness 我也希望能够成立。」

**前提变了，结论作废。** 目标不是"单宿主够用就不需要 AIM"，而是**不被任何单一宿主绑定**。这正是 AIM 原始设计想解决的问题——但实现方式选错了。

---

## 1. 事实底座：三宿主看板实测

三家 Agent 宿主均已自带任务看板。以下为 2026-11-11 实测，非推测。

| | **OpenClaw** | **Hermes** | **DSH** |
|---|---|---|---|
| 看板名 | workboard | kanban | task_board_* |
| 运行时 | Node | **Python** (venv) | TypeScript |
| 存储 | openclaw.sqlite → task_runs | ~/.hermes/kanban.db | Host 管理的 JSON 文档账本 |
| 存储形态 | SQLite | SQLite（8 表） | JSON + 原子 rename |
| **调用面** | **CLI** openclaw workboard | **CLI** hermes kanban | **插件 / agent 工具**，无 CLI |
| **原生状态词表** | triage/backlog/todo/scheduled/ready/running/review/**blocked**/done（9 个） | triage/archived/todo/scheduled/ready/running/review/**blocked**/done（9 个） | backlog/todo/running/done/**failed**（5 个） |
| **有无 blocked** | **有（原生）** | **有（原生）** | **无**（降级 failed） |
| **ready 是否自动派发** | **是**（workboard dispatch 会 promote ready cards） | 是（有 dispatch 子命令） | 否（running 只表示有会话在跑） |
| **实际用量** | **10 卡 / 687 runs** | **0（全空）** | 8 卡 |

### 1.1 Hermes kanban 的 tasks 表（决定性证据）

逐列读取 ~/.hermes/kanban.db，该表已包含：

| 列 | 等价于 AIM 的 |
|---|---|
| idempotency_key | proposals.fingerprint |
| claim_lock + claim_expires | leases + resource_locks |
| consecutive_failures + max_retries | 重试熔断逻辑 |
| task_links(parent_id, child_id) | 依赖关系 |
| block_kind + block_recurrences | 防自旋（超 BLOCK_RECURRENCE_LIMIT 转 triage） |
| model_override + provider_override + reasoning_effort | 按任务选模型 |
| goal_mode + goal_max_turns | Ralph 式目标循环 |
| workspace_kind / workspace_path / branch_name | 隔离工作区 |
| completion_contract | 验收契约 |
| worker_pid + worker_started_at | 重启稳定的进程指纹 |
| session_id / tenant | 来源会话 / 多租户 |

task_runs.status 取值：running | done | blocked | crashed | timed_out | failed | released

**两个独立实现撞出同一张表结构 —— 这不是巧合，是问题本身的样子。**

### 1.2 DSH 看板的接入边界（实测）

- 看板是社区插件 @linxin666/dsh-client-ui-task-board v0.4.13，**不是内核**。
- 暴露 HTTP：protocol.ts:47 → TASK_BOARD_API_PREFIX = '/api/task-board'，由 host-routes.ts 经 @deepseek-ai/dsh-host-webserver 注册。
- 插件声明 inject = ['systemPrompt','typertGateway','workspaceRegistry','webServer','agents','commands']，即标准 cordis 插件。
- 看板自身的守卫 isTrustedTaskBoardRequest() 逻辑为：

      browserSameOriginMarker(req) 必须通过（Origin 头 / sec-fetch-site / dsh-auth cookie）
      且 isLoopbackRequest(req) 为真  → 放行

- **但实测不可达**：裸 curl、带 Origin 头、带 sec-fetch-site 三种方式访问 /api/task-board **全部返回 401**（连 /api/health 也是 401）。原因是**整个 dsh-web 站在浏览器会话鉴权之后**，请求根本到不了看板自己的守卫层。
- 结论：**DSH 适配器必须是进程内插件**，不能走外部 HTTP。

### 1.3 两家 CLI 宿主的命令面完全不同（同一份契约的两端）

同一份契约，两个 CLI 宿主的形状差异不是细节，是契约必须容纳的事实：

| 维度 | OpenClaw workboard | Hermes kanban |
|---|---|---|
| 子命令数 | 6（create/dispatch/help/list/move/show） | **44** |
| 状态迁移 | 单个 move --status <值> | **一个状态一个动词**：promote / claim / request-review / complete / block |
| 状态词表 | 9 个原生值 | 9 个原生值（同集，均含 blocked 与 scheduled） |
| **八项能力** | **1/8**（仅 atomicClaim） | **8/8**（全部原生） |
| 删除 | 无（R8） | archive，需 gc --rm 才真删 |
| 幂等 | 无，靠 L2 用 Base 字段兜底（R1） | create --idempotency-key |
| 依赖 | 无 | create --parent / kanban link |
| 隔离工作区 | 无 | --workspace scratch\|worktree\|dir: |

OpenClaw 1/8、Hermes 8/8，是同一份契约的两端。契约若照着能力强的那个设计，
OpenClaw 上八个动词里七个要抛错；照着弱的那个设计，Hermes 的原生能力全被浪费。
CapabilitySet 布尔位 + 适配器自报，目的就是让两端都能如实表达自己，而不是假装一样。

**已落地验证**（本节写作时的实测）：

- adapters/openclaw/board.ts 472 行，capabilities() 1/8，生产看板零污染
- adapters/hermes/board.ts 329 行，capabilities() 8/8，**对一致性套件跑 53/53 通过**
  —— 这是套件第一次对着真实实现（而非自家 mock）运行
- 两者 + 契约 + 套件一起过 tsc 严格模式，exit=0

---

## 2. 核心洞察：看板已商品化

**「持久 + 原子认领 + 依赖 + 重试 + 路由 + 隔离工作区」已经是商品化基础设施。** 三家各造了一遍，AIM 是第四遍。

因此：

> **AIM 不该再做看板。它的价值必须上移一层。**

三家看板的共同盲区——它们都是**执行视角**，不知道：

| 宿主看板不管的事 | 旧方案归谁 | 新方案归谁 |
|---|---|---|
| 任务从哪来（客户需求 vs 技术债） | 无 | **L3 业务视图** |
| 验收口径是什么、谁判 | 无 | **L3 业务视图** |
| 信息够不够开工（准入判断） | 无 | **L3 业务视图** |
| 业务方是谁、超期怎么回访、怎么播报 | cron 提示词硬编码 | **L3 业务视图** |
| 这条需求在哪个宿主跑 | 无（隐含单一宿主） | **L2 契约层** |

**策略散落在 cron 提示词里，没有可移植载体 —— 这才是"复杂"的真正来源。**

---

## 3. 分层架构

    L3  业务视图层    飞书多维表格（需求准入 / 验收口径 / 业务方 / 播报）   ← 人的意图权威
                            ↕
    L2  契约翻译层    AIM 退化后：统一任务信封 + 状态映射 + 适配器集合      ← 无状态
                            ↕                    （不持有执行状态）
         ┌──────────────────┬──────────────────┬──────────────────┐
         │   OpenClaw       │     Hermes       │       DSH        │
    L1   │   workboard      │     kanban       │    task_board    │  ← 执行底座
         │   (进程外 CLI)    │   (进程外 CLI)    │  (进程内插件)      │
         └──────────────────┴──────────────────┴──────────────────┘
            持久 / 原子认领 / 依赖 / 重试 / 路由 / 隔离工作区 —— 宿主原生

**关键性质：L2 无状态。** 因此它天然可迁移——这正是"成立"的定义。

---

## 4. 契约设计

### 4.1 TaskEnvelope（统一任务信封）

    interface TaskEnvelope {
      id: string                    // 业务唯一键，幂等锚点（= 飞书 Base 记录 ID）
      title: string
      body?: string
      workspace?: string            // 路径或宿主 workspaceId
      route?: {                     // 按任务选模型
        provider: string
        model: string
        reasoningEffort?: string
      }
      parentId?: string             // 父任务（Hermes task_links / DSH parentId）
      acceptance?: string           // 验收口径，宿主不支持时由 L3 兜底
      meta?: Record<string, unknown> // 宿主私有，不透传语义
    }

### 4.2 BoardAdapter（八动词，每个宿主实现一遍）

    interface BoardAdapter {
      readonly hostId: 'openclaw' | 'hermes' | 'dsh'
      capabilities(): CapabilitySet

      ensureBoard(cfg: BoardConfig): Promise<void>
      create(env: TaskEnvelope): Promise<{ cardId: string; status: CanonicalStatus }>
      get(cardId: string): Promise<CardView>
      list(filter: CardFilter): Promise<CardView[]>
      move(cardId: string, status: CanonicalStatus): Promise<void>
      comment(cardId: string, text: string): Promise<void>
      link(parentId: string, childId: string): Promise<void>
    }

    interface CardView {
      cardId: string
      status: CanonicalStatus
      rawStatus: string             // 原样保留，映射有损时不丢信息
      result?: string
      runs?: RunView[]
    }

    interface CapabilitySet {
      idempotencyKey: boolean
      atomicClaim: boolean
      dependencies: boolean
      perTaskModel: boolean
      isolatedWorkspace: boolean
      retryBreaker: boolean
      goalLoop: boolean
      comments: boolean
    }

**capabilities() 是本设计的关键。** 三家能力不齐（见 §1 表），适配器**自报能力**，上层按能力降级——而不是假装三家一样、然后在运行时踩坑。

### 4.3 CanonicalStatus（6 态：5 常用 + blocked 旁路）

    todo | ready | running | review | done      (+ blocked 旁路)

映射规则：

| Canonical | OpenClaw | Hermes | DSH |
|---|---|---|---|
| todo | todo | todo | todo |
| ready | ready ⚠ | ready ⚠ | todo（**降级**） |
| running | running | running | running |
| review | review | review | running（**降级**） |
| done | done | done | done |
| blocked | **blocked（原生）** | **blocked（原生）** | failed（**降级**） |

反向别名（宿主原生但非规范态的值，只做反向，不参与正向映射）：

| 宿主 | 原生值 | 归入 |
|---|---|---|
| OpenClaw | triage / backlog | todo |
| OpenClaw | scheduled | ready |
| Hermes | triage | todo |
| Hermes | scheduled | ready |
| Hermes | archived | done |
| DSH | backlog | todo |
| DSH | failed | blocked |

**往返一致性实测：18 格中 16 格一致，2 格有损**——仅 dsh.ready→todo 与 dsh.review→running。
DSH 只有 5 个原生状态而规范态有 6 个，这 2 格是数学上必然的，方向也都是降级到更保守的一侧（不会导致提前执行）。

**rawStatus 原样保留**——任何有损映射都不得丢失原始值。

#### 4.3.1 硬护栏：不得映射到自动派发态

⚠ 标记的 ready 是 OpenClaw / Hermes 的**自动派发态**：
openclaw workboard dispatch 的说明是 "Promote ready cards and start worker runs through the Gateway"。

因此定一条不可违反的规矩：

> **任何规范态都不得映射到宿主的自动派发态，除非它本身就是 ready。**

这不是风格问题。第一版映射表把 blocked 降级成 ready（当时误以为 OpenClaw 没有 blocked），
若接上 dispatch，**卡在等外部输入的任务会被自动捞起来执行**。契约层已导出
isDispatchable(hostId, status) 供上层显式查询，并有断言逐格检查"非 ready 不得映射到 ready"。

#### 4.3.2 硬护栏二：回写放大（read-normalize-writeback 陷阱）

正向表堵住了 blocked，但**反向表还留了一条通路**：

    openclaw: raw "scheduled" --toCanonical--> ready --fromCanonical--> "ready"  ⚠
    hermes:   raw "scheduled" --toCanonical--> ready --fromCanonical--> "ready"  ⚠

单独看每一步都无害，但任何「读全量 → 归一化 → 写回」的同步循环会把一张 scheduled 卡推进自动派发态。
这类缺陷的可怕之处在于：**它是两步无害操作复合出来的，代码审查每一步都看不出问题。**

规矩：

> **适配器与桥接层不得把「读到的状态」直接回写。** 若目标规范态与当前卡片的 rawStatus 归一到同一值，
> 则 move() 必须是 no-op，不得下发命令。

#### 4.3.3 状态可写性不对称：初始态 ≠ 可回退态

映射表回答的是「读回来怎么翻译」，它**不保证反向也成立**。实测 Hermes：

    hermes kanban edit --help    → 没有任何状态字段（只能改 title/body/priority/result/summary/metadata）
    hermes kanban unblock        → "Return blocked/scheduled tasks to ready, or todo while parents remain open"
    hermes kanban reopen-review  → review → ready/todo

也就是说：**todo 是 Hermes 的初始态（新建任务即落在 todo），却不是可显式写入的状态。**
除 unblock（语义是回 ready，父任务未闭合时才回 todo）与 reopen-review 两条旁路外，
没有任何动词能把一张已存在的卡直接置为 todo。

这一格对契约的影响比它看起来大：

> **move() 不得假设「能读到的状态一定能写回去」。** 适配器必须在写后读回校验；
> 若实际落点与请求不符，抛 STATUS_NOT_WRITABLE，不得静默成功。

静默成功的代价是上层以为状态已改、而实际没有，此后所有基于状态的判断都建立在假事实上——
这比直接报错危险得多。§4.3.2 的 no-op 护栏在这里顺带帮了忙：
卡片本来就在 todo 时，move(_, "todo") 直接返回，根本不进这条残缺通路。

同类不对称在三个宿主上普遍存在，契约不能装作没有：

| 非对称点 | 事实 | 影响 |
|---|---|---|
| Hermes todo | 可读不可写（无对应动词） | move→todo 需写后校验 |
| Hermes archived | 终态，需 gc --rm 才真删 | 归档不可逆 |
| OpenClaw 全表 | 无 delete、无 archive 子命令 | 卡只能移动，不能消失 |
| OpenClaw / Hermes | 无 truncated 的批量语义 | 上层只能逐张处理 |

结论：八动词的 move() 语义应表述为「**请求迁移；成功后读回确认**」，而非「设置状态」。


conformance 套件须包含一条断言：对每个宿主、每个原生状态，做 toCanonical → fromCanonical 后，
若结果与该原生状态不同，则该路径必须被记录为「有损回写路径」而非静默执行。

---

## 5. 三适配器形态

| 宿主 | 形态 | 传输 | 放置位置 | 行数 |
|---|---|---|---|---|
| **OpenClaw** | 进程外 | `openclaw workboard …` 子进程 + JSON 解析 | adapters/openclaw/board.ts | 488 |
| **Hermes** | 进程外 | `hermes kanban …` 子进程 + JSON 解析 | adapters/hermes/board.ts | 416 |
| **DSH** | **进程内** | 注入宿主服务面 TaskBoardFace | adapters/dsh/board.ts | 399 |

三家三种传输，但**适配器都是单个纯 TS 文件，都能用注入接缝测**——这是可移植性成立的实际形态。

DSH 的关键实测事实：看板插件在 `src/index.ts:757` 通过 `ctx.provide('taskBoard', {...})` 暴露进程内服务面，
全部成员只有 `snapshot()` 与 `apply(requestId, action, initiator?)`。**源码注释写明这是设计内接缝**：

> "the remote bridge's board plugin reads and applies over it **instead of opening an HTTP surface of its own,
> which the board's routes would refuse anyway**"

而且不是绕过鉴权——"no gate, no normalization and no state lives here,
so **a consumer reaching the board this way is refused by exactly what refuses a browser**."

因此 DSH 适配器**可以像 Hermes 注入 `exec` 那样注入这个服务面**，
不需要 cordis 插件外壳，也不需要独立构建链：

- **本期已交付**：契约层 + 三个适配器，全是 AIM 仓库里的纯 TS 文件，零第三方依赖。
  实测行数：契约 `contracts/board-adapter.ts` 116 + `contracts/status-map.ts` 143；
  适配器 OpenClaw 488 + Hermes 416 + DSH 399；一致性套件 `tests/conformance/run.ts` 417。
  三家适配器合计 1303 行——**同一份契约、同一套套件，三种完全不同的传输形态**。
- **另行交付**：cordis 插件外壳，把真实的 `ctx.taskBoard` 接到适配器上。

---

## 6. 状态与映射的存放

**飞书 Base 加一个「宿主」字段，AIM 完全无状态。**

- Base 已有「看板卡ID」字段（映射到宿主卡 ID）
- 新增「宿主」字段（openclaw / hermes / dsh）
- 二者构成完整映射：需求记录 ↔ (宿主, 卡ID)

**AIM 不持有任何执行状态。** 这消除了双写一致性问题——旧设计里最危险的部分。

---

## 7. 验收判据

用户已确认：**真实端到端 + 契约测试，两者都要。**

1. **Conformance 套件** —— 三个适配器跑同一组契约测试，断言：
   - create → get 往返一致
   - move 到每个 CanonicalStatus 后 rawStatus 落在预期集合
   - capabilities() 自报能力与实际行为一致（**能力谎报即失败**）
   - 幂等：同 env.id 重复 create 不产生第二张卡

   套件必须**能失败**才算数，故自带两组负例：谎报能力（badA，如期 64/65，1 条失败）、
   状态映射写错（badB，如期 55/65，10 条失败）。跑法：`node --experimental-strip-types tests/conformance/run.ts`。

   #### 7.0 套件至今抓到 3 个**语义层**缺陷（这是它存在的理由）

   （另有 7 个**传输层/验证方法层**缺陷在 §7.2——那批套件自己抓不到，是接真机之后才暴露的。）

   | # | 缺陷 | 症状 | 谁抓到 |
   |---|---|---|---|
   | 1 | `openclaw.blocked → ready` | 降级到自动派发态，会致 blocked 任务被 Gateway 执行 | T1/T2 两个独立子代理 |
   | 2 | 回写放大 `scheduled → ready` | 读-归一化-写回循环把等外部输入的卡推进执行 | T1 |
   | 3 | **判据本身过严** | 让已宣告的有损降级（`dsh.ready/review`）在运行时误抛 | 套件（对 DSH 适配器首跑即崩）|

   第 3 条最值得记：**适配器作者自己的测试全过了**，因为它忠实地实现了一条错误规格。
   只有把三家适配器放进同一个契约测试里跑，矛盾才暴露。
2. **真实端到端** —— 同一份飞书 Base 需求记录，分别在三个宿主上真实跑通一次（各一次，共 3 次）。

**判据：conformance 全绿 ∧ 3 次真实端到端均 done。**

#### 7.1 套件必须跑在隔离测试看板上（否则它自己就是破坏源）

一致性套件要验证 create → get → move，**这本身就是真实写操作**。
而 OpenClaw workboard 没有 delete（R8），Hermes 的写操作可能触发 gateway 派发。
在生产看板上跑套件，等于每跑一次就在真实业务看板上留下 1 张不可回收的测试卡。

所以套件既不能只对着 mock 跑，也不能直接对着生产看板跑：

> **每个宿主必须提供一个隔离测试看板，套件只准在该看板上运行。**

三家各自的条件：

| 宿主 | 隔离手段 | 现状 |
|---|---|---|
| OpenClaw | workboard create --board <id> | 未验证是否会被 Gateway 的派发扫描扫到 |
| Hermes | kanban boards create <slug>（独立 DB + 独立工作区） | 天然的隔离单位，但 gateway 是否扫新板未验证 |
| DSH | 插件内独立 board 配置 | 未设计 |

**覆盖状态（本轮已更新）。** 三个真实适配器已各自通过同一套 conformance：
三家分别跑出 OpenClaw `65/65`、DSH `65/65`、**Hermes `64/64`**。
Hermes 少 1 条是**正确的算术**而非漏检：`(b)` 组对可写格推 2 条（`状态映射` + `rawStatus 保留`），
对「自报不可写」的格只推 1 条跳过条目（没写就没 raw 可断言）；Hermes 有 1 个声明缺口，故 12−1=11 条。
那个缺口格由 `(b2)` 从反方向覆盖：出现在集合里就必须真写成功，不在就必须抛对码。

| 宿主 | 套件 | 能力自报 | 注入接缝 | 真实宿主（只读） | 真实宿主（写） |
|---|---|---|---|---|---|
| OpenClaw | 65/65 | 1/8 | 运行时替换私有 `exec` | ✅ list 10 张真实卡 / get 往返 | **未跑**（无 delete，会永久污染） |
| Hermes | 64/64 | 8/8 | 构造参数 `exec` | ✅ 见 §7.2 矩阵 | ✅ 隔离板满矩阵（见 §7.2） |
| DSH | 65/65 | 6/8 | 构造参数 `face`（TaskBoardFace） | **未跑**（需 cordis 插件外壳） | **未跑** |

因此准确表述是：**适配器逻辑三家都满足同一份契约（注入接缝下）；
真实宿主进程的写路径，目前只有 Hermes 在隔离板上跑通**。
交付时不得含糊成「套件已通过」。

#### 7.2 传输一致性：套件绿 ≠ 能用（本阶段最重要的一条）

§7 的这组检查全部属于**语义一致性**：状态映射对不对、能力自报诚实不诚实、create→get 往返一致不一致。
它**永远验证不了 argv**——注入接缝是被测代码自己调用的函数，mock 不会因为参数拼错而报错。

把 Hermes 适配器接到真实 CLI 上，第一次运行就崩。修复后清点，**套件全绿期间它其实一条真实命令都跑不通**：

| # | 缺陷 | 症状（实测） | 类别 |
|---|---|---|---|
| 4 | `--board` 拼在 argv 末尾 | 它是 `kanban` 层选项：`usage: hermes kanban [-h] [--board <slug>]`。拼到末尾会落进子命令的位置参数：`unrecognized arguments: --board default`；正确位置则 `kanban --board default list --json` → `[]` exit 0 | 传输 |
| 5 | `boards show` 被当 JSON 解析 | 该命令**只有 `-h`**、没有 `--json`，输出是纯文本 `Current board: default`，于是 `SyntaxError: Unexpected token 'C'` | 传输 |
| 6 | `move(_, 'todo')` 错误码错 | 规格承诺 `STATUS_NOT_WRITABLE`，实际 `run()` 先抛 `COMMAND_FAILED`——读回校验根本没机会跑 | 实现违背规格 |
| 7 | 套件从不调 `list()` | 传输审计只报出 9 个子命令作用域，`kanban list` 从未被触达 | 套件盲区 |
| 8 | `hermes.todo` 事实不可写 | 它是**派生态**：`link` 到未完成父卡时由 `ready` 自动转成 `todo`；`promote` 明确拒绝 triage，而 todo 没有对应动词 | **契约** |
| 9 | `hermes.done` 强制要求完成证据 | `complete <id> --force` 仍 exit 1——"no result or summary evidence"；`--force` 绕不过；`complete` 且**没有 `--json`**（传了 exit 2 并打外层 usage） | **契约** |
| 10 | **审计脚本自己的记录点选错** | 包在构造函数 `exec` 上 ⇒ 只见拼装前 argv ⇒ `--board` 永久落在盲区，脚本报 `PASS` 却看不见它本该抓的那个缺陷 | **验证方法** |

由此确立**两条独立的证明线**，任何"套件已通过"的说法都必须同时说明两条：

1. **语义一致性** = 套件跑在注入接缝上；
2. **传输一致性** = 每一条真实下发过的 argv，都用该宿主自己的 `--help` 在**它所在的那一级**
   （`kanban` 顶层 vs 子命令）逐旗标校验过被接受。

第 2 条的自动化形态是 `/tmp/hermes-transport-audit-v2.mjs`：记录一次完整 `runConformance`
期间**真正交给 CLI 的** argv，按层级核对每个 `--flag`，最后**注入一条修复前的错误 argv** 并断言
审计能抓到它（否则审计自己没被验证过）。

**这个脚本的第一版是错的，而且错得很有代表性（缺陷 10）。** 它把记录点包在构造函数注入的
`exec` 上，于是只能看到拼装**前**的 argv——`--board` 的拼接发生在 `spawnExec` 内部，
**恰恰落在盲区里**。它当时报 `PASS`，而它本该抓到的那个最严重的传输缺陷它根本看不见。
修法：把记录点移到 `child_process.spawnSync`（patch CJS 导出 + `syncBuiltinESMExports()`），
并且适配器**不再注入 `exec`**，走真实 `spawnExec`。

> 修好之后，14 条去重 argv **全部含 `--board`**——这才是记录点真的坐在传输边界上的证据。
> 第一版录到的 14 条里一条都没有。

修好后一次同源运行同时拿到（都是同一条真实路径）：
`checks=64 pass=64 fail=0`、`TRANSPORT_AUDIT=PASS`、10 个子命令作用域全过、
负例校验有效（`kanban list --json --board default` → 抓到=true；正确形态 `kanban list --json` → 抓到=false）。

**顺带踩到的第二个自伤（同一类错误的另一种形态）**：用 `import { spawnSync as realSpawnSync }`
取"原始函数"来查 `--help` 是不可靠的——`syncBuiltinESMExports()` 会把 ESM **活绑定**一并改写成
mock，"用真函数查 help"于是静默变成"用 mock 查 help"，flag 集合为空，27 处全部误报
（连 `kanban create --json` 都被判"不被接受"）。必须在 patch **之前**从 CJS 侧留下真身引用。
教训：**一个"只记录不改变行为"的探针，只要插错位置就会变成"只报告不发现问题"。**

**Hermes 真实可写性矩阵**（隔离板上对真实 CLI 逐格实测）：

| 规范态 | `fromCanonical` | 实测结果 |
|---|---|---|
| `todo` | `todo` | ⚠️ `STATUS_NOT_WRITABLE` —— 派生态，无动词可写 |
| `ready` | `ready` | ✅ `promote` |
| `running` | `running` | ✅ `claim` |
| `review` | `review` | ✅ `request-review` |
| `done` | `done` | ❌ 缺证据即拒；带 `--summary` 则 ✅ |
| `blocked` | `blocked` | ✅ `block` |

这两个契约缺口已由用户裁定，按 **§9 D14 / D15** 落地：`move` 增加可选证据通道
`opts.evidence`（证据来自业务层，翻译层不得臆造），且适配器必须显式声明
`writableStatuses()`——不可写的态在**下发任何宿主命令之前**就抛 `STATUS_NOT_WRITABLE`。

#### 7.3 隔离测试看板：一次真实事故（必须记住）

§7.1 只说对了"不能在生产看板上跑套件"，但低估了宿主的攻击面。实测事故：

- **Hermes 网关的实时派发器 serve 每一块板**（不像 OpenClaw 只有 cron 定时巡检）。
  隔离板上被推进可派发态的探针卡，被 `auto_assigned_default` 指派给 `default` 并**真的 spawn 了 agent**，
  在我发现时仍有两个 worker 对在跑，产出了文件并消耗了真实额度。
- 派发器的决策词表（`hermes kanban dispatch --dry-run` 只读可见）里同时有
  `skipped_unassigned` 与 `auto_assigned_default`。实测：**未指派**的 `ready` 卡进 `skipped_unassigned`（安全），
  `--assignee` 幽灵 profile 进 `skipped_nonspawnable`（安全），而**被 promote/claim 过的卡**会被自动指派给
  `default` 并 spawn。所以"幽灵 assignee 保险"只在 **create 时**设上才成立。
- `boards rm <slug> --delete` 会报告 `deleted` 并从 `boards list` 消失，**但目录与内容仍在磁盘上**，
  还在跑的 worker 会把目录重建并继续写。所以"删板即安全"是假的。

> **结论：隔离测试看板的收尾不是删板，而是先按 `HERMES_KANBAN_WORKSPACE` 精确定位并终止本板 worker，
> 再清目录。** 只读观察一律用 `dispatch --dry-run`，绝不把测试卡推进可派发态。

**收尾还不是一遍就完（第二轮实测）。** 上面那套做完、并确认「0 个板进程存活」之后，本阶段的
最终验收又查出**两个孤儿进程仍在运行**：

```
PID 2717794  bash -lic … cd <已删除的板工作区> && python3 -m http.server 8871 --bind 127.0.0.1
PID 2718118  python3 -m http.server 8871 --bind 127.0.0.1     ← 2717794 的子进程，正占着端口
```

两个进程的 `/proc/<pid>/cwd` 都指向 `(deleted)` 的板工作区，`HERMES_KANBAN_WORKSPACE` 都还带着
`aim-conformance-tmp`——是**被杀的 worker 自己起的后台服务，作为孙进程活了下来**。

这一点改变收尾判据：**「没有 worker 存活」不等于「没有该板的进程存活」。**
worker 会派生自己的后代，杀父不杀孙，而孙进程还握着端口和那个已被 `rm -rf` 的目录。
所以收尾的判据必须是「**按 `HERMES_KANBAN_WORKSPACE` 扫描 `/proc/*/environ` 命中数为 0**」，
而不是「ps 里看不到 worker 了」。本次最终确认：命中数 0、端口 8871 已释放。

---

## 8. 已知风险（须在实施中验证）

| # | 风险 | 状态 |
|---|---|---|
| R1 | OpenClaw workboard 无 idempotency_key——幂等只能由 L2 用 Base 字段兜底 | **已实测确认**（create --help 无幂等参数） |
| R2 | Hermes kanban 全空，**从未跑过真实任务**——适配器可能在真实负载下暴露问题 | **已实测确认且更严重**：首次接真实 CLI，套件全绿却一条命令都跑不通（见 §7.2 缺陷 4–9）。已修复；真实可写性矩阵已建 |
| R3 | DSH 插件形态未验证是否可注入到看板同级的服务 | 待实测 |
| R4 | 三家 review 语义不同（OpenClaw 有原生 review，DSH 无） | 待实测 |
| R5 | 旧 AIM service/scheduler.ts:64 排序方向与注释相反等既有缺陷 | 随重构作废 |
| R6 | Hermes 是 Python，其 CLI 的 JSON 输出稳定性未经长期验证 | 待实测 |
| R7 | **CapabilitySet 只有布尔，混淆了「原生能力」与「宿主中介能力」**——OpenClaw 的 atomicClaim=true 是 Gateway 单点推进（derived），Hermes 的 claim_lock+claim_expires 是库内原生锁（native）；两者在契约里长得一样，上层无法据此判断并发安全性 | 已识别，本期不修（改接口代价大于收益，记此备查） |
| R8 | **OpenClaw workboard 没有 delete**——适配器一旦误建卡，不可回收；故写路径必须由上层显式授权后才存在 | 已实测确认（子命令全集无 delete） |
| R9 | **一致性套件本身是真实写操作**——生产看板不可回收（R8），故隔离测试看板未就位前，套件只能用注入接缝跑「适配器逻辑」，**不能证明真实宿主进程与真实看板合规** | 部分推进：三家真实适配器各 65/65（Hermes 64/64，注入接缝）；Hermes 已在隔离板上跑通真实写路径（§7.2）。**新增一条更重的认识：套件绿 ≠ 能用**，必须叠加传输一致性证明 |
| R10 | **隔离测试看板不是隔离单位**——宿主网关的派发器 serve 每一块板，板上被推进可派发态的测试卡会被真实 spawn 执行 | **已发生事故**：隔离板上两个真实 worker 对在跑、产出文件并消耗额度，见 §7.3。止损与收尾规程已定；OpenClaw 侧因 cron 巡检明令禁止 dispatch 而风险较低 |
| R11 | **Shell 变量未填充会静默消失**——一次 `promote $ID ""` 因 `$ID` 为空变成 `promote ""`，产出误导性的 `"task_id": ""` 结果 | 已识别；探针脚本一律先断言 id 非空并加引号 |

---

## 9. 决策记录

| # | 决策 | 结论 | 日期 |
|---|---|---|---|
| D1 | 「成立」的判据 | **多宿主可选**（同一套需求换宿主能跑通），不做跨宿主移交 | 2026-11-11 |
| D2 | 目标宿主范围 | **三家一起做**（OpenClaw + Hermes + DSH） | 2026-11-11 |
| D3 | AIM 定位 | **退化为翻译层**，删状态机，只留契约 + 适配器 | 2026-11-11 |
| D4 | DSH 适配器形态 | **注入 TaskBoardFace 的纯 TS 文件**（进程内调用，不走 HTTP，也不是插件包本体）；cordis 外壳另行交付 | 2026-11-11 |
| D11 | 状态写回校验判据 | **比较写入 raw 是否等于 fromCanonical 承诺的 raw**，而非「规范态是否等于目标」。后者会把已宣告的有损降级（dsh.ready / dsh.review）在运行时误判为失败，使映射表里写明的降级变得不可达 | 2026-11-11 |
| D12 | link 的输入合法性 | 归**宿主账本**裁决，适配器只翻译；一致性套件不得用自环 `link(A,A)` 作冒烟输入（那是退化输入，测不出连线能力） | 2026-11-11 |
| D13 | DSH 能力自报 | idempotencyKey/atomicClaim/dependencies/perTaskModel/isolatedWorkspace/goalLoop = true；**retryBreaker/comments = false**（action 联合无 comment kind；.d.ts 全量无重试/熔断字段） | 2026-11-11 |
| D5 | 映射存放 | **飞书 Base 字段**，AIM 完全无状态 | 2026-11-11 |
| D6 | 验收方式 | **真实端到端 + conformance 套件** | 2026-11-11 |
| D7 | 旧 AIM 代码 | **移入 archive/ 保留**，不删 | 2026-11-11 |
| D8 | 代码放置 | 契约层在 AIM 仓库；DSH 适配器**独立插件包** | 2026-11-11 |
| D9 | 实施顺序 | **先做契约层 + OpenClaw 适配器 + conformance 套件**；Hermes / DSH 紧随其后 | 2026-11-11 |
| D10 | L3 业务层范围 | **本期不动**；cron 内现有策略照常运行，L3 迁移作为下一期独立课题 | 2026-11-11 |
| D14 | 完成证据的传递通道 | `move` 增加可选第三参数 `opts?: MoveOptions { evidence?: string }`。理由：Hermes 的 `complete` 硬性要求 `--result`/`--summary` 且 `--force` 绕不过，而证据本来就在业务层（飞书 Base 的验收结论）手里；**翻译层凭空合成一句 summary 等于伪造完成证据**，正是宿主那道闸要挡的事。OpenClaw / DSH 无此要求，接受参数但忽略。被排除：适配器自行合成固定 summary（伪造证据）；拆出第 9 个 `complete()` 动词（为最严宿主拉齐所有人，三家都要重写完成路径） | 2026-11-11 |
| D15 | 「宿主不支持的写」如何表达 | 新增 `writableStatuses(): CanonicalStatus[]`，适配器自报**真能写进去**的规范态；不在集合内的态，`move` 必须**在下发任何宿主命令之前**抛 `STATUS_NOT_WRITABLE`。理由：规范态**可读不等于可写**——Hermes 的 `todo` 是派生态（`link` 到未完成父卡时由 `ready` 自动转成），没有任何动词能写进去，把它当成可写会让上层以为派发护栏能靠 `move(_, 'todo')` 降级，而那条路径根本不存在。与 `capabilities()` 同一套哲学：适配器自报、层按能力降级、谎报即 conformance 失败。套件对全 6 态**双向**断言（在集合内必须真写成功，不在集合内必须抛对码），两个方向都能抓住谎报。被排除：改 `status-map` 让 `hermes.todo` 映射到可写原生态（等于把「待办」谎报成「待执行」，正是 §4.3.1 派发护栏要挡的错）；接受该格永久失败（则"全绿"不再是可信信号） | 2026-11-11 |

### 被排除的选项

- **跨宿主移交**：一条跑了一半的任务换宿主接力。需状态快照 + 工作区迁移，难度高一个量级，当前无此需求。
- **中控调度**：三家看板并行由一层统一派活。会重新引入并发认领与状态汇聚问题。
- **AIM 继续做完整任务管理框架**：等于在商品化基础设施上做第四遍实现。
- **DSH 走 HTTP**：整站鉴权，裸 curl 与带 Origin 均 401，依赖会话凭据脆弱。
- **由 DSH 会话内 agent 代操作 task_board_* 工具**：每次读写起一个会话，延迟与额度成本高一个量级。

---

## 10. 未决问题

1. **旧 AIM 的 contracts/ 是否保留？** 已决定移入 archive/，但 contracts/task-executor.ts 的能力等级设计（native/derived/mock）在新架构中仍可复用——需确认是提取还是重写。
2. **L3 业务语义层本期范围？** §2 表格列出的"宿主盲区"五项（准入 / 验收 / 业务方 / 播报 / 超期）中，本期是否全做？
3. **OpenClaw 现有 cron 巡检（45f2bea1 + 6807e7e6）如何演进？** 当前策略硬编码在 6356 字符的消息里。迁移到 L2 契约层后，cron 消息应对接而非内联策略。
