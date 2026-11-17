// 本模块按 Hermes 源码静读实现，未在真机执行验证。
// 依据：hermes_cli/subcommands/cron.py —— cron create 的位置参数顺序（:40-43、:101-104）与
// cron list 的人类可读输出格式（:200-206、:230-262）。该子命令既没有 --json，也没有任何幂等键，
// 所以 ensure 只能先 list 再 create，稳定标识只能落在 --name 上。

import { execFileSync } from "node:child_process";
import type { SchedulerSpec } from "./types.ts";

/** 一次 Hermes CLI 调用的结果。 */
export interface HermesRun {
  ok: boolean;
  stdout: string;
  error?: string;
}

/** 构造 Hermes 子进程环境：以 process.env 为底，剔掉值为 undefined 的键，删掉 PYTHONHOME/PYTHONPATH，设 HERMES_HOME = home。 */
export function hermesEnv(home: string): Record<string, string> {
  // Hermes 启动器自己会 pop 这两个变量，我们这边也顺手删，别让它们漏过去。
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    env[key] = value;
  }
  delete env.PYTHONHOME;
  delete env.PYTHONPATH;
  env.HERMES_HOME = home;
  return env;
}

/** 同步执行 Hermes CLI：成功给 stdout，失败给错误文本；绝不向外抛异常。 */
export function runHermes(args: string[], home: string, bin: string): HermesRun {
  try {
    const stdout = execFileSync(bin, args, { env: hermesEnv(home), encoding: "utf8" });
    return { ok: true, stdout };
  } catch (err) {
    return { ok: false, stdout: "", error: err instanceof Error ? err.message : String(err) };
  }
}

/** 剥掉 ANSI CSI 序列（形如 ESC [ 数字 ; 数字 m）。 */
export function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

/** cron create 参数：schedule 与 prompt 都是位置参数，顺序不能错；名字参数是 --name。 */
export function cronCreateArgs(spec: SchedulerSpec): string[] {
  return ["cron", "create", spec.cron, spec.message, "--timezone", spec.timeZone, "--name", spec.id];
}

/** list 输出里的一个块：块首行的 job id，以及块内标签（label -> value）。 */
interface ListBlock {
  jobId: string;
  fields: Record<string, string>;
}

/** 按块切分 list 文本：块首行 = 两空格 + job id + 方括号徽章；块内行 = 四空格 + 标签: + 值；其余行忽略。 */
function splitBlocks(stdout: string): ListBlock[] {
  const blocks: ListBlock[] = [];
  let current: ListBlock | undefined;
  for (const raw of stripAnsi(stdout).split(/\r?\n/)) {
    const head = /^ {2}(\S+) \[[^\]]+\]\s*$/.exec(raw);
    if (head) {
      current = { jobId: head[1] ?? "", fields: {} };
      blocks.push(current);
      continue;
    }
    const field = /^ {4}([^:]+):\s*(.*?)\s*$/.exec(raw);
    if (!field || current === undefined) {
      continue;
    }
    current.fields[(field[1] ?? "").trim()] = field[2] ?? "";
  }
  return blocks;
}

/**
 * 解析 cron list 的人类可读输出：只保留 Name 行以 "wishing-well:" 开头的块。
 * list 输出里没有 prompt 行，message 恒为空串；块首行不匹配或块内缺 Schedule 的整块跳过，坏输入返回 []。
 */
export function parseCronList(stdout: string): SchedulerSpec[] {
  const specs: SchedulerSpec[] = [];
  for (const block of splitBlocks(stdout)) {
    const name = block.fields["Name"] ?? "";
    const cron = block.fields["Schedule"] ?? "";
    if (!name.startsWith("wishing-well:") || cron === "") {
      continue;
    }
    specs.push({ id: name, cron, message: "", timeZone: block.fields["Timezone"] ?? "" });
  }
  return specs;
}

/** 反查某个 --name 对应的 Hermes job id：Hermes 没有幂等键，而 cron remove 要的是 job id，两者不是一回事。 */
export function jobIdOf(stdout: string, name: string): string | undefined {
  for (const block of splitBlocks(stdout)) {
    if ((block.fields["Name"] ?? "") === name) {
      return block.jobId;
    }
  }
  return undefined;
}
