/**
 * 配置加载 — 读取 configs/aim.config.json 并解析为各服务的运行参数。
 * 显式校验必填项，缺失即快速失败，不静默降级。
 */
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

export interface AimConfig {
  schema_version: string;
  instance_id: string;
  state_dir: string;
  timezone?: string;
  database: { driver: string; path: string; backup_dir: string };
  feishu: {
    enabled: boolean; base_app_token: string; issues_table_id: string;
    credential_ref: string; field_map_file: string;
    rate_limit: { max_records_per_batch: number; retry_backoff_seconds: number[] };
  };
  intake: { assessment_ttl_seconds: number; max_assessment_attempts: number };
  scheduler: {
    daily_scan_cron: string; dispatcher_interval_seconds: number;
    tracker_interval_seconds: number; aging_days_per_level: number; catch_up?: string;
  };
  dispatch: { max_concurrent_runs: number; dispatch_input_max_age_seconds: number };
  execution: {
    max_execution_attempts: number; retry_backoff_seconds: number[];
    unknown_submission_policy: "block_and_reconcile" | "fail";
  };
  executors: {
    dsh: { enabled: boolean; command: string; argv_prefix: string[]; credential_env?: string };
    openclaw: { enabled: boolean; mode: string; gateway_url?: string };
  };
  handlers?: { allow_unregistered_handler?: boolean };
  notification?: { channel: string; enabled: boolean };
  retention?: { audit_events_days?: number; runs_days?: number };
}

export class ConfigError extends Error {
  readonly code: string = "CONFIG_INVALID";
  constructor(message: string) { super(message); this.name = "ConfigError"; }
}

let cached: AimConfig | undefined;
let cachedPath = "";

export function repoRoot(): string {
  return process.env["AIM_ROOT"] ?? resolve(import.meta.dirname, "..");
}

export function configPath(): string {
  return process.env["AIM_CONFIG"] ?? resolve(repoRoot(), "configs/aim.config.json");
}

/** 相对路径一律相对仓库根解析，避免受调用方 cwd 影响。 */
export function resolveInRepo(p: string): string {
  return isAbsolute(p) ? p : resolve(repoRoot(), p);
}

/**
 * ${NAME} 引用的匹配源。必须用字符串拼 RegExp 而不是模板字面量：
 * 模板字面量里的 ${NAME} 会被 JS 当场求值，正则永远匹配不到配置文件里的字面量。
 */
const ENV_REF_SOURCE = "\\$\\{([A-Za-z_][A-Za-z0-9_]*)\\}";

/**
 * 递归展开配置里的 ${NAME} 引用。
 * 缺失即抛错并带上配置路径：让用户一眼看出是哪个键没配环境变量，而不是拿到一个半展开的配置。
 */
export function expandEnv(value: unknown, path: string): unknown {
  if (typeof value === "string") {
    // 每次替换都新建正则实例，避免共享 /g 实例的 lastIndex 在嵌套调用之间互相污染。
    return value.replace(new RegExp(ENV_REF_SOURCE, "g"), (_matched, name: string) => {
      const resolved = process.env[name];
      // 空串与未设置同等对待：把空串当可执行文件路径只会让子进程以更晦涩的方式失败。
      if (resolved === undefined || resolved === "") {
        throw new ConfigError(`配置项 ${path} 引用的环境变量 ${name} 未设置或为空`);
      }
      return resolved;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => expandEnv(item, `${path}[${index}]`));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = expandEnv(item, path ? `${path}.${key}` : key);
    }
    return out;
  }
  return value;
}

/** 强路径形态：./ 或 ../ 开头，或以 .yml/.yaml/.js 结尾。 */
function looksLikePath(entry: string): boolean {
  return entry.startsWith("./") || entry.startsWith("../") || /\.(?:ya?ml|js)$/i.test(entry);
}

/**
 * 把 argv_prefix 里的相对路径钉成绝对路径。
 * 子进程的 cwd 由调用方决定，留相对路径会让 --patch 在别的目录下指向一个不存在的位置。
 */
function absolutizeArgvPrefix(cfg: AimConfig): void {
  const argv = cfg.executors?.dsh?.argv_prefix;
  if (!Array.isArray(argv)) return;
  argv.forEach((entry, index) => {
    if (typeof entry !== "string") return;
    // 以 -- 开头的是选项本身，不是路径。
    if (entry.startsWith("--")) return;
    if (index === 0) {
      // 第 0 项是可执行文件；但裸命令名（如 node）该交给 PATH 查找，
      // 硬钉到仓库根只会得到一个不存在的文件。
      if (entry.includes("/") || entry.includes("\\")) argv[index] = resolveInRepo(entry);
      return;
    }
    // 选项值里只有强路径形态才算路径：--profile 的 headless 不具备该形态，天然不受影响，
    // 而 --patch 的 overlay 是 .yml 路径，必须解析。
    if (looksLikePath(entry)) argv[index] = resolveInRepo(entry);
  });
}

export function loadConfig(path = configPath(), force = false): AimConfig {
  if (!force && cached && cachedPath === path) return cached;
  if (!existsSync(path)) throw new ConfigError(`配置文件不存在: ${path}`);
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { throw new ConfigError(`配置文件不是合法 JSON: ${(e as Error).message}`); }
  // 先展开 ${NAME} 再做必填体检：体检若先跑，argv_prefix 里留着字面量也能通过，
  // 缺陷会推迟到子进程启动时才暴露。
  const cfg = expandEnv(parsed, "") as AimConfig;

  const missing: string[] = [];
  if (!cfg.instance_id) missing.push("instance_id");
  if (!cfg.state_dir) missing.push("state_dir");
  if (!cfg.database?.driver) missing.push("database.driver");
  if (typeof cfg.dispatch?.max_concurrent_runs !== "number") missing.push("dispatch.max_concurrent_runs");
  if (!Array.isArray(cfg.execution?.retry_backoff_seconds)) missing.push("execution.retry_backoff_seconds");
  if (typeof cfg.execution?.max_execution_attempts !== "number") missing.push("execution.max_execution_attempts");
  if (typeof cfg.scheduler?.aging_days_per_level !== "number") missing.push("scheduler.aging_days_per_level");
  if (missing.length) throw new ConfigError(`配置缺少必填项: ${missing.join(", ")}`);
  if (cfg.executors?.dsh?.enabled && !cfg.executors.dsh.argv_prefix?.length) {
    throw new ConfigError("executors.dsh.argv_prefix 不能为空");
  }
  absolutizeArgvPrefix(cfg);

  mkdirSync(resolveInRepo(cfg.state_dir), { recursive: true });
  cached = cfg; cachedPath = path;
  return cfg;
}

export function databasePath(cfg: AimConfig): string {
  const p = resolveInRepo(cfg.state_dir);
  return resolve(p, cfg.database?.path ?? "aim.sqlite");
}

export function backupDir(cfg: AimConfig): string {
  const dir = resolve(resolveInRepo(cfg.state_dir), cfg.database?.backup_dir ?? "backups");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function overlayPath(cfg: AimConfig): string | undefined {
  const argv = cfg.executors.dsh.argv_prefix;
  const idx = argv.indexOf("--patch");
  const value = idx >= 0 ? argv[idx + 1] : undefined;
  // loadConfig 已把 overlay 路径钉成绝对路径；这里再兜一次，
  // 防止调用方传入手工拼出来的 cfg 时又拿回一个相对路径。
  return value === undefined ? undefined : resolveInRepo(value);
}

/** 各服务的运行参数视图。 */
export function intakeConfig(cfg: AimConfig) {
  return { assessmentTtlSeconds: cfg.intake.assessment_ttl_seconds, maxAssessmentAttempts: cfg.intake.max_assessment_attempts };
}
export function schedulerConfig(cfg: AimConfig) {
  return {
    agingDaysPerLevel: cfg.scheduler.aging_days_per_level,
    maxConcurrentRuns: cfg.dispatch.max_concurrent_runs,
    dispatchInputMaxAgeSeconds: cfg.dispatch.dispatch_input_max_age_seconds,
  };
}
export function dispatcherConfig(cfg: AimConfig) {
  return {
    maxExecutionAttempts: cfg.execution.max_execution_attempts,
    retryBackoffSeconds: cfg.execution.retry_backoff_seconds,
    dispatchInputMaxAgeSeconds: cfg.dispatch.dispatch_input_max_age_seconds,
    unknownSubmissionPolicy: cfg.execution.unknown_submission_policy,
    workspaceDir: resolveInRepo(cfg.state_dir) + "/workspaces",
  };
}

export function ensureParentDir(p: string): void {
  const d = dirname(p);
  if (d && !existsSync(d)) mkdirSync(d, { recursive: true });
}
