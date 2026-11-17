# 开源可发布性评审（A02）

> 评审对象：`$HOME/agent_issue_manager` 当前工作区。
> 评审基准：**「一个陌生人 clone 下来，能否装上、跑通、看懂、合法使用」**。
> 所有结论均有 `file:line` 或命令输出为证，未核实项标「需实测」。

## 0. 一句话结论

现在的仓库是**一个内部实例的工作区**，不是**一个可分发项目**。
最尖锐的问题不是缺 README 或 LICENSE，而是**它同时是三样东西，而开源只能是一个**：

| 身份 | 证据 | 开源后会被怎么理解 |
|---|---|---|
| (a) 某个具体企业的自动化实例 | `state/backups/` 含真实飞书 base_token、群 id、人名；`docs/U07/U08` 通篇业务 | 泄露内部数据 |
| (b) 通用「虚拟员工任务框架」 | `package.json:5` description 原文「通用虚拟员工任务框架（DSH 实例）」 | 定位自相矛盾 |
| (c) **可移植任务层契约 + 适配器 SDK** | `contracts/` 369 行 + `adapters/` 1502 行 + `tests/conformance/` 417 行 | **唯一真正值得开源的部分** |

**建议：把 (c) 作为开源产品，(a) 降级为 `examples/`，(b) 从描述里删掉。** 理由见 §4。

---

## 1. P0 — 现在就会阻断发布（7 项）

| # | 问题 | 证据 | 后果 |
|---|---|---|---|
| 1 | **不是 git 仓库** | `git rev-parse` → `fatal: not a git repository` | 无历史、无 diff、无法 PR。开源的前提 |
| 2 | **无 LICENSE** | `ls` 无 LICENSE | 法律上他人**无权使用**，公开也等于「保留所有权利」 |
| 3 | **无 README** | `ls` 无 README.md | 陌生人不知道这是什么、怎么装 |
| 4 | **`private: true`** | `package.json:3` | 阻断 `npm publish` |
| 5 | **`npm test` / `npm start` 指向不存在的文件** | `tests/run.ts` 缺、`service/daemon/main.ts` 缺（`ls` 证实） | 装上即报错，第一印象即失败 |
| 6 | **真实业务数据与凭据散落在 `state/backups/`** | `cron-list-20261102.json` 952 行 + `cron-list-20261105-1755.json` 1000 行，含 base_token `<base_token>`、chat `<chat_id>…`、open_id `<open_id>…`、8 个含 `<internal-domain>` 的文件 | **最严重**：一旦 `git init && commit`，即使之后删除，历史里永久留存 |
| 7 | **内部基础设施进了公开面** | `configs/dsh-headless.overlay.yml`：`baseURL: https://<internal-host>/...`、内部模型 `deepseek-v4.1-flash` | 泄露内网拓扑与内部模型路由 |

> **执行顺序是硬约束**：必须先清 P0-6/7，再 `git init`。
> 反过来做，清理成本会变成重写历史。

---

## 2. P1 — 别人 clone 下来跑不起来（7 项）

| # | 问题 | 证据 | 修法 |
|---|---|---|---|
| 8 | **绝对路径写死在配置里** | `configs/aim.config.json`：`state_dir: "$HOME/agent_issue_manager/state"`；`executors.dsh.argv_prefix`：`$HOME/.dsh/profiles/node_modules/...` | 全部改成相对路径 + 环境变量插值 |
| 9 | **没有构建产物，无法作为 npm 包使用** | `tsconfig` `noEmit: true` + `allowImportingTsExtensions`；源码全用 `.ts` 后缀互相 import；`bin: {aim: "./service/cli/aim.ts"}` | 加 build 步骤产出 `lib/*.js`，或明确「仅源码分发、需 Node 24 直接跑」并把这条写进 README 首行 |
| 10 | **Node 版本硬门槛过高** | `engines.node >=24`；`core/store/store.ts:5` `import { DatabaseSync } from "node:sqlite"` | `node:sqlite` 是 Node 22.5+ 的实验 API。要么认下这个门槛并显著声明，要么抽象一层 storage 接口 |
| 11 | **隐式依赖 4 个外部二进制** | `lark-cli`、`openclaw`、`hermes`、`dsh` 均不在 `dependencies` 里，代码里直接 `spawn` | README 列「前置条件」表 + 启动时 `doctor` 检查（`service/cli/aim.ts` 已有 doctor 子命令，需确认覆盖） |
| 12 | **凭据引用是宿主特定路径** | `credential_ref: "file:~/.dsh/integrations/dsh-feishu/config.json"` | 改成通用 `env:` / `file:` 二选一，默认 `env:` |
| 13 | **配置有 `schema_version` 但无校验/迁移** | `service/config.ts:9` 只声明字段；`grep schema_version` 未见校验分支 | 加 `schema_version` 断言 + 明确的「不兼容即拒绝启动」 |
| 14 | **三个元数据文件权限 600** | `.gitignore`/`tsconfig.json`/`package.json` 均 `-rw-------` | `chmod 644`（git 只记可执行位，但打包/协作会踩） |

---

## 3. P2 — 设计层面的真问题（不只是打包，8 项）

| # | 问题 | 证据 | 为什么是设计问题 |
|---|---|---|---|
| 15 | **两套状态机并存，权威不明** | `core/domain/state-machine.ts` 117 行 / 19 个导出（`ISSUE_STATES`、`RUN_STATES`、`ASSESSMENT_VERDICTS`…）与 `contracts/status-map.ts` 143 行 / 5 个导出（`CanonicalStatus` 六态映射）**同时存在且都被 service 引用** | 外部贡献者第一个问题必然是「改状态该改哪个」。specs 说 §4 唯一权威，但代码里两套都活着 |
| 16 | **description 自相矛盾** | `package.json:5`「通用虚拟员工任务框架（**DSH 实例**）」 | 「通用」与「某实例」互斥。开源必须选一个 |
| 17 | **specs/ 约 4700 行内部文档混在仓库里** | `specs/agent-issue-manager/` 11 个文件 + `.src/` 19 个分片；`00-environment-discovery.md` 361 行是**本机环境勘察** | 混入内部环境与决策，且**与代码已漂移**（`07-test-and-acceptance.md` 1144 行、45 个验收用例 vs 实际 tests 只有 7 个文件） |
| 18 | **测试无分层、无入口、无 CI** | `tests/` 7 个文件平铺；其中 `test-dsh-live.ts`/`test-openclaw-live.ts`/`test-e2e-live.ts` **会打真实宿主**；`npm test` 指向不存在的 `tests/run.ts` | 开源 CI 绝不能跑 `-live`。需要 unit（默认跑）/ integration（显式 opt-in）分层 |
| 19 | **`files` 字段缺失** | `package.json` 无 `files` | `npm pack` 会把 `specs/`、`state/`、`docs/` 全打进去 |
| 20 | **元数据字段几乎全缺** | 无 `license`/`repository`/`homepage`/`bugs`/`author`/`keywords` | 生态工具（badge、npm 页、dependabot）全部失效 |
| 21 | **CLI 名 `aim` 极可能已被占用**（需实测 `npm view aim`） | `package.json:9` `bin: {aim: …}` | 若被占，需 `@scope/aim` 或换名 |
| 22 | **无 CHANGELOG / CONTRIBUTING / 行为准则** | 均缺 | 开源协作的最低配置 |

---

## 4. 建议的开源形态

### 4.1 产品应该是什么

**「可移植任务层」——一份契约 + 一组适配器 + 一套可执行的合规套件。**
这与本阶段已经完成的工作完全吻合，且是**目前唯一有外部价值且已被验证**的部分：

- `contracts/board-adapter.ts` 116 行：`BoardAdapter` 接口（8 项能力自报 + `writableStatuses()` + `move(cardId, status, opts?)`）
- `contracts/status-map.ts` 143 行：六态规范状态 ↔ 各宿主原生状态的显式映射
- `adapters/{openclaw,hermes,dsh}` 共 1303 行：**三种完全不同的传输形态**（子进程 CLI / 注入 exec / 进程内对象）
- `tests/conformance/run.ts` 417 行 / 65 项：**任何第三方都能对自己的宿主实现跑这套套件**

真正稀缺的不是「又一个看板」，而是 **一份能证明「同一个契约在三种异构宿主上语义一致」的可执行套件**。
本阶段沉淀的两条方法学也应该一起公开：

1. **能力自报 + 按能力降级**：`capabilities()` 与 `writableStatuses()` 是同一个枢轴；谎报由套件抓。
2. **两层证明**：语义一致性（套件跑在注入接缝上）+ 传输一致性（每条 argv 对着真实 CLI 的 `--help` 逐层校验）。**套件全绿 ≠ 能用**——这条是踩过 10 个缺陷才得到的。

### 4.2 目录重组建议

```
packages/
  contract/        # contracts/**            零依赖、可独立发布
  adapter-openclaw/
  adapter-hermes/
  adapter-dsh/
  conformance/     # 合规套件，第三方 devDependency
examples/
  feishu-base/     # 现在 docs/U07、U08 的内容脱敏后搬这里
specs/             # 保留，但移出发布范围（files 字段排除）
```

### 4.3 处置顺序（不可颠倒）

1. **先清 P0-6/7**：删除 `state/`，从 `configs/dsh-headless.overlay.yml` 摘掉内网地址
2. `chmod 644` 三个元数据文件；补 `.gitignore` 增加 `state/`、`*.sqlite`、`.env`
3. 补 LICENSE + README（README 第一屏必须写 Node 24 与外部二进制前置条件）
4. 修 `private`/`files`/`scripts`/`bin` 与元数据字段
5. 配置去绝对路径 + 凭据走 env
6. 测试分层，`-live` 移入 `tests/live/` 且默认不跑
7. `git init` + 首次提交 + CI
8. 再谈目录重组与拆包（可放到 1.0 之后）

---

## 5. 需要你裁定的三件事

| 编号 | 决定 | 选项 |
|---|---|---|
| Q1 | 开源主体 | A 只开源可移植任务层（推荐）/ B 全量 / C 先只做可发布化改造 |
| Q2 | 许可证 | MIT（推荐）/ Apache-2.0（含专利授权，企业更友好） |
| Q3 | 敏感数据 | 删除 `state/backups/` 并加 CI 扫描（推荐）/ 脱敏后作为样例保留 |
