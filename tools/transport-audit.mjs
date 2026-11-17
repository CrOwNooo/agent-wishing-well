#!/usr/bin/env node
// tools/transport-audit.mjs
//
// 传输层审计（离线）：判断「给定一条 argv，某个 CLI 会不会接受它」。
// 比对方式：一张层级字符串 -> help 文本 的映射；逐层检查
//   1) 子命令在该层 help 里出现；2) 每个 flag 出现在该层 help 文本里。
// 不做任何网络/子进程调用；--selftest 完全离线。
//
// 开关：
//   --selftest                     内置合成夹具，完全离线，不读文件、不跑命令
//   --help-file <层>=<路径>        读取磁盘上的 help 文本并登记为该层（可重复）
//   --audit [--offline] [--] <argv> 审计一条 argv
//   无参数                         打印用法，exit 2
//
// 历史事实（本工具复刻的原始脚本第一版有个致命错误）：
// 记录点包在构造函数注入的 exec 上，只能看到拼装**前**的 argv；--board 的拼接发生在
// spawnExec 内部，恰落在盲区。脚本报 PASS，却看不见它本该抓的最严重缺陷。
// 铁证：去重 argv 48 条中，含 --board 的从 0 条 变为 14 条。
// 所以「审计自己没被验证过」是第一号风险 —— 这正是 --selftest 存在的原因。
//
// 安全红线：唯一执行外部命令的路径 runCommand 在执行前硬断言
// 命令必须以 --help 结尾，否则拒绝执行（抛 SECURITY）。本次交付中
// runCommand 只实现、不调用：selftest 与 --help-file 都不依赖它。

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** 层级字符串 -> help 文本。层级 "" 为顶层，层名由空格分隔的子命令路径构成。 */
const helpByLayer = new Map();

const USAGE = [
  "用法：",
  "  node tools/transport-audit.mjs --selftest",
  "  node tools/transport-audit.mjs --help-file <层>=<路径> [--help-file ...] --audit [--offline] [--] <argv...>",
  "",
  "  --selftest              跑内置合成夹具（完全离线）",
  "  --help-file <层>=<路径> 登记一层 help 文本，<层> 形如 \"kanban move\"（顶层用空串），可重复",
  "  --audit <argv...>       审计一条 argv，命中返回 0，反例返回 1",
  "  --offline               显式声明离线（默认即离线）",
  "  无参数                  打印本用法，exit 2",
].join("\n");

// 旗标 -> 是否需要取值。--board/--title 等取一个值，--json/--help 是布尔开关。
const FLAG_VALUE_HINT = new Map([
  ["--board", "string"],
  ["--title", "string"],
  ["--assignee", "string"],
  ["--summary", "string"],
  ["--json", "boolean"],
  ["--help", "boolean"],
]);

function isFlag(token) {
  return typeof token === "string" && token.length > 1 && token.startsWith("-");
}

function layerKey(tokens) {
  return tokens.join(" ").trim();
}

function mentionsWord(text, word) {
  return new RegExp("(?<![\\w-])" + word.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&") + "(?![\\w-])").test(text);
}

/**
 * 审计一条 argv：返回 { ok: boolean, reasons: string[] }。纯函数，无副作用。
 *
 * 粒度：每条 flag 都拿它**自己所在那一层**的 help 校验，而不是拿最深那一层统一校验。
 * 这不是细节——--board 是根层全局旗标，`--board s kanban create --title t` 合法，
 * 而 `kanban create --board s --title t` 非法（--board 落到了子命令之后）。
 * 用最深一层统一校验，会把前者误判为 FAIL，正是本工具该避免的假阳性。
 *
 * 射程：只校验旗标的层级归属。hermes 的 `move <id> todo` 会被 CLI 在**运行时语义**拒绝
 * （返回 COMMAND_FAILED 而非 STATUS_NOT_WRITABLE，因为 todo 属派生态、没有对应动词），
 * help 文本看不出这一点，故不在本工具射程内 —— 它由语义一致性套件负责。
 */
export function audit(argv, registry = helpByLayer) {
  const reasons = [];
  const path = [];
  const flags = [];
  let sawPositional = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (isFlag(token)) {
      flags.push({ token, level: layerKey(path) });
      const next = argv[index + 1];
      const takesValue = next !== undefined && !isFlag(next);
      if (FLAG_VALUE_HINT.get(token) === "string" && !takesValue) {
        reasons.push("flag " + token + " 缺少取值");
      }
      if (takesValue) index += 1;
      continue;
    }
    if (token.startsWith("<") && token.endsWith(">")) continue;
    sawPositional = true;
    const candidate = layerKey(path.concat(token));
    if (registry.has(candidate)) path.push(token);
    // 未登记为层 => 视为位置参数，不扩展层级路径（t1 / todo 这类不该进层级）
  }

  for (const item of flags) {
    const text = registry.get(item.level);
    if (typeof text !== "string") {
      reasons.push("层级 " + JSON.stringify(item.level) + " 未登记 help 文本");
      continue;
    }
    if (!text.includes(item.token)) {
      reasons.push(item.token + " 出现在层级 " + JSON.stringify(item.level) + "，但该层 help 不接受它");
    }
  }

  if (flags.length === 0 && sawPositional && path.length === 0) {
    reasons.push("首个子命令未登记在任何层，疑似未知子命令");
  }
  return { ok: reasons.length === 0, reasons };
}

/** 安全硬断言：只允许执行以 --help 结尾的命令。 */
export function assertHelpCommand(command) {
  if (!Array.isArray(command) || command.length < 2) {
    throw new Error("SECURITY: 只允许执行形如 <cli> ... --help 的命令");
  }
  const last = String(command[command.length - 1]).trim();
  const endsWithHelpFlag = last === "--help" || last.endsWith(" --help");
  if (!endsWithHelpFlag) {
    throw new Error("SECURITY: 拒绝执行——命令未以 --help 结尾：" + command.join(" "));
  }
}

/** 唯一执行外部命令的路径。selftest 与 --help-file 都不经过这里。 */
export async function runCommand(command) {
  assertHelpCommand(command);
  const [bin, ...args] = command;
  return await new Promise((settle) => {
    const child = spawn(bin, args, { stdio: "inherit" });
    child.on("close", (code) => settle(code));
    child.on("error", () => settle(127));
  });
}

function loadHelpFile(arg, index) {
  const separator = arg.indexOf("=");
  if (separator <= 0) {
    console.error("--help-file #" + (index + 1) + " 参数格式应为 <层>=<路径>，收到：" + JSON.stringify(arg));
    process.exitCode = 2;
    return null;
  }
  const layer = arg.slice(0, separator).trim();
  const file = arg.slice(separator + 1);
  try {
    helpByLayer.set(layer, readFileSync(resolve(file), "utf8"));
    return layer;
  } catch (error) {
    console.error("--help-file #" + (index + 1) + " 读取失败：" + file + " :: " + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 2;
    return null;
  }
}

function syntheticHermesKanban() {
  // 合成夹具，模拟 hermes kanban。不读磁盘、不跑命令。
  return new Map([
    [
      "",
      [
        "hermes - agent issue manager CLI",
        "",
        "用法: hermes <command> [options]",
        "",
        "命令:",
        "  kanban   看板操作（create / promote / claim / move / request-review / block / complete / list / boards）",
        "  issue    议题操作",
        "",
        "选项:",
        "  --board string   看板名（全局旗标，必须放在子命令之前）",
        "  --help           显示帮助",
      ].join("\n"),
    ],
    [
      "kanban",
      [
        "用法: hermes kanban <subcommand> [options]",
        "",
        "子命令:",
        "  create          新建看板卡片",
        "  promote         提升受阻卡片",
        "  claim           认领卡片",
        "  move            移动卡片",
        "  request-review  请求评审",
        "  block           标记受阻",
        "  complete        标记完成",
        "  list            列出卡片",
        "  boards          列出看板",
        "",
        "选项:",
        "  --help   显示帮助",
      ].join("\n"),
    ],
    [
      "kanban create",
      [
        "用法: hermes kanban create [options]",
        "",
        "选项:",
        "  --title string      卡片标题",
        "  --assignee string   指派给谁",
        "  --help              显示帮助",
      ].join("\n"),
    ],
    [
      "kanban move",
      [
        "用法: hermes kanban move <id> <status>",
        "",
        "位置参数:",
        "  <id>      卡片 id",
        "  <status>  目标状态",
        "",
        "选项:",
        "  --help   显示帮助",
      ].join("\n"),
    ],
  ]);
}

function printAssertion(label, argv, expectedOk, actualOk, reasons) {
  const matched = actualOk === expectedOk;
  if (actualOk) {
    console.log("  PASS  " + JSON.stringify(argv) + (matched ? "" : "  :: 期望 FAIL，实际 PASS（" + label + "）"));
  } else {
    console.log("  FAIL  " + JSON.stringify(argv) + "  :: " + reasons.join("；"));
  }
  return matched;
}

function selftest() {
  const fixture = syntheticHermesKanban();
  console.log("TRANSPORT_AUDIT_SELFTEST layers=" + [...fixture.keys()].map((key) => JSON.stringify(key)).join(", "));

  // 断言 A 的 argv 就是**修复前适配器的形状**：--board 被拼在子命令之后，而它只在根层被接受。
  // 这是缺陷 10 的盲区形状，也是本工具存在的理由。
  const caseA = ["kanban", "create", "--board", "sample", "--title", "t"];
  const resultA = audit(caseA, fixture);
  console.log("断言 A：--board 落在子命令之后，必须被判 FAIL");
  const okA = printAssertion("A", caseA, false, resultA.ok, resultA.reasons);

  const caseB = ["--board", "sample", "kanban", "create", "--title", "t"];
  const resultB = audit(caseB, fixture);
  console.log("断言 B：--board 放回根层，必须被判 PASS");
  const okB = printAssertion("B", caseB, true, resultB.ok, resultB.reasons);

  // 射程外对照：语义拒绝不是 help 文本能看见的，本工具**故意**判它 PASS。
  const semArgv = ["kanban", "move", "t1", "todo"];
  const sem = audit(semArgv, fixture);
  if (sem.ok) {
    console.log("  NOTE  射程外对照 " + JSON.stringify(semArgv) + " 判 PASS —— todo 属派生态、没有对应动词，" +
      "是运行时语义拒绝，help 文本看不出来，由语义一致性套件负责");
  } else {
    console.log("  ERROR 射程外对照 " + JSON.stringify(semArgv) + " 期望 PASS，实际 FAIL  :: " + sem.reasons.join("；"));
  }
  const okC = sem.ok;

  const passed = okA && okB && okC;
  console.log(passed ? "TRANSPORT_AUDIT=PASS" : "TRANSPORT_AUDIT=FAIL");
  if (!passed) process.exitCode = 1;
  return passed;
}

async function main(argv) {
  const helpFiles = [];
  const target = [];
  let wantSelftest = false;
  let wantAudit = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--selftest") {
      wantSelftest = true;
    } else if (token === "--audit") {
      wantAudit = true;
    } else if (token === "--offline") {
      // 默认即离线，显式声明为无操作。
    } else if (token === "--help" || token === "-h") {
      console.log(USAGE);
      return 0;
    } else if (token === "--help-file") {
      const value = argv[index + 1];
      if (value === undefined) {
        console.error("--help-file 缺少 <层>=<路径> 参数");
        return 2;
      }
      helpFiles.push(value);
      index += 1;
    } else if (token.startsWith("--help-file=")) {
      helpFiles.push(token.slice("--help-file=".length));
    } else if (token === "--") {
      target.push(...argv.slice(index + 1));
      break;
    } else {
      target.push(token);
    }
  }

  if (wantSelftest) {
    selftest();
    return process.exitCode ?? 0;
  }

  if (helpFiles.length === 0 && !wantAudit && target.length === 0) {
    console.error(USAGE);
    return 2;
  }

  for (const [index, arg] of helpFiles.entries()) {
    if (loadHelpFile(arg, index) === null) return 2;
  }

  if (target.length === 0) {
    console.error(USAGE);
    return 2;
  }

  const result = audit(target);
  if (result.ok) {
    console.log("PASS  " + JSON.stringify(target));
    return 0;
  }
  console.error("FAIL  " + JSON.stringify(target) + "  :: " + result.reasons.join("；"));
  return 1;
}

const invokedAsScript = import.meta.url === new URL(process.argv[1] ?? "", "file://").href;
if (invokedAsScript) {
  const code = await main(process.argv.slice(2));
  if (typeof code === "number") process.exitCode = code;
}
