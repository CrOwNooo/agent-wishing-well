// tests/run.ts —— 默认测试入口（纯本地，不依赖外部宿主）。
// 分层：本入口只跑不依赖外部宿主的测试；会打真实宿主的测试在 live/ 子目录，需手动运行，本文件不 import 它们。
// 用法：node tests/run.ts（全部通过退出码 0，任一项失败退出码 1）
// 注意：本文件不写 TS 类型注解——node --check 按 ESM 的 JS 语法解析这个 .ts 文件，类型注解会被判成语法错误。

const LOCAL_TESTS = [
  "./test-dispatcher-guards.ts",
  "./test-dsh-parser.ts",
  "./test-intake.ts",
];

// 现有三个测试是「模块顶层直接执行 + console.assert / process.exit」的写法，
// 所以 import 期间临时接管 console.assert 与 process.exit，把失败收敛成一条可打印的信息。
function isExitSignal(value) {
  return typeof value === "object" && value !== null && value.kind === "exit";
}

function firstLine(err) {
  const raw = err instanceof Error ? err.name + ": " + err.message : String(err);
  const line = raw.split("\n")[0].trim();
  return line.length > 0 ? line : "(无错误信息)";
}

async function runOne(file) {
  const url = new URL(file, import.meta.url).href;
  const assertErrors = [];
  const realAssert = console.assert;
  const realExit = process.exit;

  console.assert = (condition, ...args) => {
    if (!condition) assertErrors.push(args.length > 0 ? String(args[0]) : "console.assert 失败");
    realAssert(condition, ...args);
  };

  process.exit = (code) => {
    throw { kind: "exit", code: code ?? 0 };
  };

  try {
    await import(url);
  } catch (err) {
    if (isExitSignal(err)) {
      return err.code === 0 ? (assertErrors[0] ?? null) : "测试文件主动退出：exit code " + err.code;
    }
    return firstLine(err);
  } finally {
    console.assert = realAssert;
    process.exit = realExit;
  }

  return assertErrors[0] ?? null;
}

const results = [];

for (const file of LOCAL_TESTS) {
  results.push({ name: file.replace(/^\.\//, ""), error: await runOne(file) });
}

let passed = 0;

for (const item of results) {
  if (item.error === null) {
    passed += 1;
    console.log("[PASS] " + item.name);
  } else {
    console.log("[FAIL] " + item.name + ": " + item.error);
  }
}

console.log("\n" + passed + "/" + results.length + " passed");

// 显式退出：先等 stdout 刷完（管道场景是异步写），避免小结行被截断
const exitCode = passed === results.length ? 0 : 1;
process.exitCode = exitCode;
process.stdout.write("", () => process.exit(exitCode));
