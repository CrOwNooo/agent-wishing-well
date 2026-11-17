# Agent Issue Manager

一个可移植的任务层契约：同一份 `BoardAdapter` 契约，在三种异构宿主（OpenClaw CLI / Hermes CLI / DSH 进程内服务面）上语义一致，并附一套任何第三方都能对自己宿主跑的一致性套件。

## 前置条件

| 项目 | 是否必需 | 说明 |
| --- | --- | --- |
| Node >= 24 | 必需 | 本地索引层（`core/store/store.ts`、`migrations/`）用 `node:sqlite` 做索引；该模块自 Node 22.5 起提供，但 Node 24 之前需要 `--experimental-sqlite` 标志，故地板定为 >= 24 |
| `lark-cli` | 可选 | 飞书 Base 状态镜像的可选宿主能力：`lark-cli base` 覆盖 table / field / record / view / dashboard / workflow / form / role & permission，`+record-upsert` 支持 `--base-token`、`--table-id`、`--json`、`--record-id`、`--dry-run`（标注 Risk: write）。本包侧的镜像层设计与配置已就绪：配置模式见 `service/config.ts` 的 `feishu` 块（`enabled`、`base_app_token`、`issues_table_id`、`credential_ref`、`field_map_file`、`rate_limit`）；字段映射表见 `configs/feishu-field-map.json`（`schema_version: aim.fieldmap.v1`，26 条字段映射 + 6 条只读字段：工单ID、状态、同步状态、创建时间、更新时间、记录ID）；实例配置见 `configs/aim.config.json` 的 `feishu` 块（`base_app_token` 与 `issues_table_id` 均为 `REPLACE_ME`）。凭据约定见 `.env.example`：`feishu.credential_ref = env:AIM_FEISHU_CREDENTIAL`，该变量的值是凭据 JSON 内容或文件路径。唯一缺口是调用 `lark-cli` 的驱动器代码尚未实现（全仓库无 `lark-cli` 调用、无 `AIM_FEISHU_CREDENTIAL` 读取，`credential_ref` 只作为 `service/config.ts:16` 的类型声明存在），因此 `feishu.enabled` 默认 `false`，开启前须填入真实的 `base_app_token`、`issues_table_id` 与凭据。镜像层实现本身不在本包发布内容中：`package.json` 的 `files` 五项是 `contracts/`、`adapters/`、`tests/conformance/`、`README.md`、`LICENSE`。 |
| `openclaw` | 可选 | 仅在使用 OpenClaw 适配器时需要；缺失只让该适配器退出可用集合 |
| `hermes` | 可选 | 仅在使用 Hermes 适配器时需要；缺失只让该适配器退出可用集合 |

这些外部二进制彼此独立：装哪几个，就只有哪几个适配器进入可用集合；镜像依赖属独立可选项，与适配器可用集合无关。一个都不装，仍然可以跑完整套一致性套件。

DSH 适配器不在这张表里：它通过宿主进程内注入的 `TaskBoardFace` 工作（`adapters/dsh/board.ts` 只声明用到的 `snapshot` / `apply` 两个方法，不 import cordis 也不 import 看板插件包），不需要任何外部二进制。

## 快速开始

```bash
npm install
```

`npm run conformance`（等价于 `node tests/conformance/run.ts`）可以直接运行：它执行的是套件自检，用三个 mock 适配器（一好两坏）验证套件本身——对正确实现全部通过，并能抓住谎报能力的实现与状态映射写错的实现；期望输出 `CONFORMANCE_SELFTEST=PASS`。要考核你自己的适配器，请在测试代码里 `import { runConformance }` 自 `tests/conformance/run.ts`，传入你的 `BoardAdapter` 实例。

| 宿主 | 套件需要什么 | 本机二进制缺失时 |
| --- | --- | --- |
| `openclaw` | 适配器 + argv 替身；传输层校验（把每个发出的 argv 与真实 CLI 的 `--help` 逐层比对）已有可复跑工具 `tools/transport-audit.mjs`，但**尚未并入本套件、也未在 CI 中对真实 CLI 跑过** | 语义层不依赖任何宿主二进制，因此总是可跑 |
| `hermes` | 适配器 + argv 替身；传输层校验（把每个发出的 argv 与真实 CLI 的 `--help` 逐层比对）已有可复跑工具 `tools/transport-audit.mjs`，但**尚未并入本套件、也未在 CI 中对真实 CLI 跑过** | 语义层不依赖任何宿主二进制，因此总是可跑 |
| `dsh` | 适配器 + `TaskBoardFace` 替身；DSH 没有 CLI，任务看板走宿主进程内服务面，无传输层可比对，套件对 DSH 只做语义层校验 | 语义层不依赖任何宿主二进制，因此总是可跑 |

两层证明的现状：语义层已进套件（套件只 import `contracts/` 下的类型与 `contracts/status-map.ts`，不 import 任何适配器，也不依赖任何宿主二进制）；传输层有可复跑工具 `tools/transport-audit.mjs`，`node tools/transport-audit.mjs --selftest` 完全离线运行，不需要任何宿主二进制。

该工具的 `--selftest` 用合成夹具断言「`--board` 落在子命令之后必须被判 FAIL」——**审计必须自己先被验证过**。这不是形式主义：这一层审计的第一版恰恰报过 PASS 却全盲，它的记录点包在构造函数注入的 `exec` 上，只能看到拼装前的 argv，而 `--board` 的拼接发生在更下层，正好落在盲区里。

射程与现状，两点都说清楚：它只校验**旗标的层级归属**，语义拒绝（例如 `move <id> todo` 会被 CLI 在运行时拒绝，返回 `COMMAND_FAILED` 而非 `STATUS_NOT_WRITABLE`）不在射程内，那属于语义层；它历史上对 `hermes` 跑过并发现过真实缺陷（argv 位置错误等），但**当前并未并入套件，也不在 CI 中运行**。`tools/` 不在发布包内（见 `package.json` 的 `files`）。

## 架构

| 层 | 名称 | 职责 | 是否允许 I/O |
| --- | --- | --- | --- |
| L3 | 业务视图 | 任务卡、事件流、看板视图；只读规范状态与能力标志 | 允许 |
| L2 | 无状态契约翻译层 | `BoardAdapter` 的唯一实现面：规范状态与原生状态互译、能力声明、move 语义 | 不允许 |
| L1 | 执行基座 | 真实宿主：OpenClaw CLI / Hermes CLI / DSH 进程内服务面 | 由宿主负责 |

L2 是唯一需要被第三方实现的层，也是唯一被一致性套件考核的层。它不持有连接、不缓存状态、不做重试调度——同样输入必须得到同样输出，因此可以脱离宿主被注入和断言。

L1 的差异全部收在适配器里：CLI 宿主通过 argv 调用，DSH 通过进程内服务面调用，两者对上层暴露同一个方法签名。切换宿主不改 L3 的任何一行代码。

## 规范状态映射

六个规范状态由契约层定义，宿主原生状态由各适配器声明。有损降级必须在适配器里用 `writableStatuses()` 显式宣告；未宣告的写缺口由套件判为失败，不静默通过。

| 规范状态 | OpenClaw 原生 | Hermes 原生 | DSH 原生 |
| --- | --- | --- | --- |
| `todo` | `todo` | `todo` | `todo` |
| `ready` | `ready` | `ready` | `todo` |
| `running` | `running` | `running` | `running` |
| `review` | `review` | `review` | `running` |
| `done` | `done` | `done` | `done` |
| `blocked` | `blocked` | `blocked` | `failed` |

有损格只有 2 个且都在 DSH（原生只有 5 个状态），`ready` 与 `review` 都降级到非自动派发态（`todo` / `running`），因此 DSH 上没有「被宿主自己捡去执行」的写入口；只有 OpenClaw 与 Hermes 的 `ready` 是自动派发态。

move 的统一判据是「落库 raw 值等于 fromCanonical 的承诺值」：已宣告的有损降级静默成功，未宣告的写缺口抛错。同一状态来回 move 视为 no-op，不产生写操作。

## 能力标志

`capabilities()` 返回 8 项布尔标志，描述宿主真能做与真不能做的事。上层据此分支，而不是靠猜。

| 能力 | OpenClaw | Hermes | DSH |
| --- | --- | --- | --- |
| `idempotencyKey` | false | true | true |
| `atomicClaim` | true | true | true |
| `dependencies` | false | true | true |
| `perTaskModel` | false | true | true |
| `isolatedWorkspace` | false | true | true |
| `retryBreaker` | false | true | false |
| `goalLoop` | false | true | true |
| `comments` | false | true | false |
| 合计 | 1/8 | 8/8 | 6/8 |

标志键名以 `contracts/board-adapter.ts` 的 `CapabilitySet` 定义为准，上表是三家适配器当前 `capabilities()` 的返回值。DSH 的 `retryBreaker` 与 `comments` 为 false 是刻意声明的缺口，不是遗漏。

能力标志与行为必须自洽：声明 false 的能力在套件里会被断言为不调用，声明 true 的能力必须留下可观测的调用痕迹。

## 两层证明

第一层，语义一致性：套件跑在注入接缝上，把适配器连同它的 argv 构造器或服务面替身一起装进内存，逐条断言六态迁移、no-op 回写护栏、有损降级的宣告与静默、能力标志与实际行为是否自相矛盾。这一层证明的是「契约被遵守」。

第二层，传输一致性：把适配器真正要发的每一条 argv 拿去和对应 CLI 的 `--help` 逐层比对，子命令存在、flag 拼写存在、取值枚举落在合法集合内。这一层证明的是「契约被真正说给了宿主听」。

两层都过，才叫接缝两侧都对得上。但必须写清楚一句话：

**套件全绿 ≠ 能用。**

套件跑在替身上，它证明的是契约与 argv 的一致性，不证明真实宿主的权限、限流、并发冲突、字段超长、网络分区下的行为。对生产看板只做读、不做真实写（create / move / dispatch 一律不执行），写路径的验证只能靠替身与纯函数。任何一次「套件绿了所以可以上线」的推论都不成立。

## 设计取舍

只做翻译层，不做执行底座。状态机、重试、调度、事件仓库都属于宿主；把它们搬进本包，等于要求每个接入方再维护一套并行实现，这正是本包要消除的成本。

用能力标志而不是最低公共分母。若为了统一而把所有宿主削到 OpenClaw 的 1/8，Hermes 的 8/8 会被白白浪费；反过来假装人人 8/8，则调用会落到宿主并未提供的方法上。标志就是把差异显式化，让上层自己决定降级路径。

有损映射必须宣告。DSH 的 `ready` 与 OpenClaw 的 `ready` 不是同一件事：前者降级到 `todo`（非派发态），后者是真派发态；DSH 的 `failed` 也不等于 `blocked`；把「差不多」当成「一样」是本层最容易犯的错，所以宣告与断言成对出现。

## 目录结构

```text
contracts/            L2 契约层：BoardAdapter 接口、规范状态、能力标志、纯函数映射
adapters/openclaw/    OpenClaw CLI 适配器
adapters/hermes/      Hermes CLI 适配器
adapters/dsh/         DSH 进程内服务面适配器（TaskBoardFace）
tests/conformance/    一致性套件：suite、mock 适配器、运行入口
service/cli/          命令行入口 aim
```

本包发布内容只有 `contracts/`、`adapters/`、`tests/conformance/`、`README.md`、`LICENSE` 五项，见 `package.json` 的 `files` 字段。

## 引入方式

```ts
import type { BoardAdapter } from "./contracts/board-adapter.ts";
```

零第三方依赖，纯类型加纯函数，可被 Node 的类型剥离直接加载，不需要构建步骤。

## 许可证

MIT，见 [LICENSE](./LICENSE)。

## 贡献指引

占位小节，待补。接入自己的宿主时，你只需要实现 `BoardAdapter` 的八个方法与一个 `capabilities()`，然后让套件跑在你的注入接缝上；不要为了通过套件而改写套件。
