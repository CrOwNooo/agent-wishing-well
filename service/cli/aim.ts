/**
 * aim CLI — 18 个逻辑操作的命令行入口（specs 04 §3）。
 * 用法：aim <domain> <action> [--k v]；aim --help 查看全部。
 */
import { Store } from "../../core/store/store.ts";
import { loadConfig, databasePath, backupDir, intakeConfig, schedulerConfig, dispatcherConfig, ConfigError } from "../config.ts";
import { createProposal, supplementProposal, assessProposal, admitProposal, expireStaleProposals } from "../intake.ts";
import { runScan, releaseRetryWaits } from "../scheduler.ts";
import { tick } from "../dispatcher.ts";
import { reconcile } from "../tracker.ts";
import { getIssue, listIssues, changeState } from "../../core/domain/issue-repo.ts";
import { loadBuiltinHandlers } from "../../task-handlers/builtin.ts";
import { listHandlers } from "../../task-handlers/registry.ts";
import { DshExecutor } from "../../adapters/dsh/executor.ts";
import { OpenClawExecutor } from "../../adapters/openclaw/executor.ts";
import { MockExecutor } from "../../adapters/mock/executor.ts";
import type { TaskExecutor } from "../../contracts/task-executor.ts";

// 位置参数存于 _，其余键来自 --k v（布尔开关为 true）；索引签名必须容纳 _ 的 string[] 本身
type Args = { _: string[]; [k: string]: string | boolean | string[] | undefined };

function parse(argv: string[]): Args {
  const positional: string[] = [];
  const out: Args = { _: positional };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

const out = (o: unknown) => console.log(JSON.stringify(o, null, 2));
const arg = (a: Args, k: string) => (a[k] as string | undefined);

function envelope(cfg: { instance_id: string }, a: Args, type = "new") {
  const payload: Record<string, unknown> = {
    type, task_category: arg(a, "category") ?? "general",
    title: arg(a, "title") ?? "",
    description: arg(a, "description") ?? "",
    requested_deliverables: (arg(a, "deliverables") ?? "文本结果").split(","),
    acceptance_criteria: (arg(a, "acceptance") ?? "任务完成").split(","),
  };
  if (arg(a, "proposal-id")) payload["proposal_id"] = arg(a, "proposal-id");
  if (arg(a, "issue-id")) payload["issue_id"] = arg(a, "issue-id");
  return {
    schema_version: "aim.request.v1",
    request_id: `cli-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    instance_id: cfg.instance_id,
    idempotency_key: arg(a, "idempotency-key") ?? `cli-${Date.now()}`,
    context: {
      actor_type: (arg(a, "actor") ?? "human") as never,
      actor_id: arg(a, "actor-id") ?? "cli",
    },
    payload,
  } as never;
}

function buildExecutors(cfg: ReturnType<typeof loadConfig>): Map<string, TaskExecutor> {
  const m = new Map<string, TaskExecutor>();
  if (cfg.executors.dsh.enabled) {
    m.set("dsh", new DshExecutor({
      command: cfg.executors.dsh.command,
      argvPrefix: cfg.executors.dsh.argv_prefix,
      credentialEnv: cfg.executors.dsh.credential_env,
    }));
  }
  const oc = cfg.executors.openclaw;
  if (oc.enabled && oc.mode !== "mock") {
    m.set("openclaw", new OpenClawExecutor({
      agentId: (oc as { agent_id?: string }).agent_id ?? "main",
    }));
  } else {
    m.set("mock", new MockExecutor({ outcomes: ["success"] }));
  }
  return m;
}

const HELP = `
aim — Agent Issue Manager CLI

  aim doctor                          体检：配置/数据库/执行器/凭据
  aim handlers                        列出已注册任务处理器
  aim proposal create --title T --description D [--category C]
  aim proposal assess --proposal-id P --verdict ADMIT|NEED_INFO|DEFER|REJECT|DUPLICATE
  aim proposal admit  --proposal-id P
  aim issue list [--state S] [--category C]
  aim issue get --issue-id I
  aim issue accept --issue-id I
  aim issue cancel --issue-id I
  aim scheduler scan                  触发一次扫描
  aim dispatcher tick [--executor dsh|openclaw|mock]
  aim tracker reconcile               对账在途运行
  aim backup                          一致性备份数据库
`;

async function main(argv: string[]): Promise<number> {
  const a = parse(argv);
  const [domain, action] = a._;
  if (!domain || a["help"] || domain === "help") { console.log(HELP); return 0; }

  loadBuiltinHandlers();
  const cfg = loadConfig();
  const store = new Store({ dbPath: databasePath(cfg), backupDir: backupDir(cfg) });

  try {
    switch (`${domain}.${action ?? ""}`) {
      case "doctor.": {
        const execs = buildExecutors(cfg);
        out({
          instance_id: cfg.instance_id,
          database: databasePath(cfg),
          executors: [...execs.keys()],
          dsh_credential_ref: cfg.executors.dsh.credential_env ?? null,
          handlers: listHandlers().map(h => h.handlerId),
          issues: (store.db.prepare("SELECT COUNT(*) n FROM issues").get() as { n: number }).n,
          ok: true,
        });
        return 0;
      }
      case "handlers.":
        out(listHandlers().map(h => ({ id: h.handlerId, categories: h.categories, deliverableTypes: h.deliverableTypes })));
        return 0;

      case "proposal.create":
        out(createProposal(store, envelope(cfg, a), intakeConfig(cfg)));
        return 0;
      case "proposal.assess":
        out(assessProposal(store, envelope(cfg, a), {
          verdict: (arg(a, "verdict") ?? "ADMIT") as never,
          rationale: arg(a, "rationale") ?? "",
        }, intakeConfig(cfg)));
        return 0;
      case "proposal.admit":
        out(admitProposal(store, envelope(cfg, a)));
        return 0;

      case "issue.list":
        out(listIssues(store, cfg.instance_id, {
          state: arg(a, "state"),
          category: arg(a, "category"),
        } as never));
        return 0;
      case "issue.get":
        out(getIssue(store, arg(a, "issue-id") ?? "") ?? { error: "NOT_FOUND" });
        return 0;
      case "issue.accept":
        changeState(store, arg(a, "issue-id") ?? "", "COMPLETED", {
          actor: "human", eventType: "issue.completed",
          patch: { completed_at: new Date().toISOString() },
        });
        out({ ok: true, issue_id: arg(a, "issue-id"), state: "COMPLETED" });
        return 0;
      case "issue.cancel":
        changeState(store, arg(a, "issue-id") ?? "", "CANCELLED", {
          actor: "human", eventType: "issue.cancelled",
        });
        out({ ok: true, issue_id: arg(a, "issue-id"), state: "CANCELLED" });
        return 0;

      case "scheduler.scan":
        out(runScan(store, cfg.instance_id, schedulerConfig(cfg), `cli-${new Date().toISOString().slice(0, 10)}`));
        out(releaseRetryWaits(store, cfg.instance_id));
        return 0;

      case "dispatcher.tick": {
        const execs = buildExecutors(cfg);
        const id = arg(a, "executor") ?? [...execs.keys()][0]!;
        out(await tick(store, cfg.instance_id, execs, id, dispatcherConfig(cfg)));
        return 0;
      }

      case "tracker.reconcile":
        out(await reconcile(store, cfg.instance_id, buildExecutors(cfg), dispatcherConfig(cfg)));
        return 0;

      case "backup.":
        out({ backup: store.backup() });
        return 0;

      default:
        console.error(`未知命令: ${domain} ${action ?? ""}`);
        console.log(HELP);
        return 2;
    }
  } finally {
    store.close();
  }
}

main(process.argv.slice(2))
  .then(c => process.exit(c))
  .catch(e => {
    if (e instanceof ConfigError) { console.error(`配置错误: ${e.message}`); process.exit(3); }
    console.error(`${e?.name ?? "Error"}: ${e?.message ?? e}`);
    if (e?.code) console.error(`code: ${e.code}`);
    process.exit(1);
  });
