# 贡献指南

欢迎提 issue 和 PR。这个项目的核心约束只有一条：**同一件事绝不做两遍**。
所有设计都是围绕它展开的 —— 需求只进一次池、派发只有一条路径、认领有闸门、交付前先核对。

## 本地开发

```bash
git clone <repo>
cd agent-wishing-well
npm install
npm test          # 132 个测试，约 0.4 秒
npm run build     # tsc 编译到 dist/
```

要求 Node >= 24（数据层用 `node:sqlite`，24 起免标志位）。

## 改代码前请先看这三处

| 位置 | 为什么 |
| --- | --- |
| `src/domain/rules.ts` | 一轮巡检该做什么，是纯函数。判断逻辑改这里，别改 CLI |
| `src/install.ts` | prompt 正文。它会被装到宿主上，改这里等于改所有部署的行为 |
| `templates/wishing-well/SKILL.md` | agent 读的操作规程。与 `install.ts` 必须一致 |

## 两条硬规矩

**1. prompt 里不许写死身份和路径。**
`install.ts` 和 `SKILL.md` 用 `{agent}`、`{owner}`、`{ownerId}`、`{claim}`、`{larkSend}` 占位符，
由 `renderPrompt()` 在 install 时渲染。新增文案要提到「谁」或「哪个命令」时，用占位符，不要写具体名字。

测试会断言渲染后不残留原作者的身份和未替换的占位符 —— 这条是为了让包能安全地分享给别人。

**2. 认领闸门不许绕过。**
`wishing-well claim check <wishId>` 退出码 `3` 表示别人在干。任何「开工」路径都必须先过它。
历史上同一件事被两个执行者各做一遍，根因都是跳过了这一步。

## 测试

- 纯函数逻辑 → 直接测，不要 mock
- 涉及 lark-cli 的 → 用 `test/feishu-*.test.ts` 里的假 CLI，不要打真实接口
- 新增行为 → 至少一条测试覆盖「反例」（不满足条件时不该发生什么）

## 提交

提交信息用中文或英文都行，但要说清**为什么**改，不只是改了什么。
线上事故修出来的补丁，把事故经过写进注释 —— 那是这个仓库最有价值的部分。

## 分支

- `main` 永远可发布
- 发版前跑 `npm test && npm run build && npm pack`，确认 tarball 里没有本机专属内容
