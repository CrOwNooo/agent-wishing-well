/**
 * 适配器一致性套件（specs 10 §7.1）—— 单一入口，自包含。
 *
 * 分层位置：属 L2 契约层的验收工具，不属于任何宿主适配器。
 * 它回答一个问题：三个适配器是否真的遵守同一份契约。
 *
 * 三条设计决定：
 *   1. 只 import contracts/**，不 import 任何 adapters/**，故对三家一视同仁。
 *   2. 套件必须能失败。只会通过的测试等于没有测试——入口内置两个坏 mock
 *      （一个谎报能力、一个状态映射写错），两者都必须让套件挂掉，否则 SELFTEST=FAIL。
 *   3. 状态断言按「往返后应得的值」判定，不按「请求的值」判定：
 *      dsh 只有 5 个原生状态，ready/review 必然有损（specs 10 §4.3），
 *      断言要表达这件事，而不是假装它能往返。
 *   4. 可写性由适配器自报（writableStatuses），套件只核对「自报」与「实际行为」是否一致：
 *      自报不能写的格子也必须真的拒写，否则两个方向的谎报都抓不住。
 *
 * 运行：node --experimental-strip-types tests/conformance/run.ts
 */

import type {
  BoardAdapter,
  BoardConfig,
  CapabilitySet,
  CanonicalStatus,
  CardFilter,
  CardView,
  HostId,
  MoveOptions,
  TaskEnvelope,
} from "../../contracts/board-adapter.ts";
import { fromCanonical, isDispatchable, toCanonical } from "../../contracts/status-map.ts";

const CANONICAL: CanonicalStatus[] = ["todo", "ready", "running", "review", "done", "blocked"];
const HOSTS: HostId[] = ["openclaw", "hermes", "dsh"];

/** openclaw 的真实能力自报（specs 10 §1；依据 workboard create/list/move/dispatch --help 实测）。 */
const OPENCLAW_CAPS: CapabilitySet = {
  idempotencyKey: false,
  atomicClaim: true,
  dependencies: false,
  perTaskModel: false,
  isolatedWorkspace: false,
  retryBreaker: false,
  goalLoop: false,
  comments: false,
};

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

type MockBug = "none" | "capabilityLie" | "wrongStatus";

interface MockOptions {
  hostId?: HostId;
  caps?: Partial<CapabilitySet>;
  bug?: MockBug;
}

function unsupported(what: string): Error {
  return new Error("CAPABILITY_UNSUPPORTED: " + what);
}

/**
 * 契约要求拒写错误带 code=STATUS_NOT_WRITABLE；按结构读 code 而不是 instanceof 具体类，
 * 因为套件不允许 import adapters/**，拿不到各家的错误类，误判成"名字不同即失败"会把正确实现判错。
 */
function codeOf(e: unknown): string {
  if (typeof e === "object" && e !== null && "code" in e) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return "";
}

/**
 * 内存 mock。行为按真实适配器的契约语义实现：写入宿主原生值，读回时再翻译，
 * 这样 dsh 的有损格会自然暴露，而不是被 mock 掩盖。
 * 可注入 bug，用于反证套件确实抓得住错误。
 */
export function makeMock(opts: MockOptions = {}): BoardAdapter {
  const hostId: HostId = opts.hostId ?? "openclaw";
  const caps: CapabilitySet = { ...OPENCLAW_CAPS, ...(opts.caps ?? {}) };
  const bug: MockBug = opts.bug ?? "none";
  const cards = new Map<string, CardView>();
  let seq = 0;

  const applyStatus = (card: CardView, status: CanonicalStatus): void => {
    if (bug === "wrongStatus") {
      // 故意写错：不管请求什么，都落成 todo。
      card.rawStatus = "todo";
      card.status = "todo";
      return;
    }
    card.rawStatus = fromCanonical(hostId, status);
    card.status = toCanonical(hostId, card.rawStatus);
  };

  return {
    hostId,

    capabilities(): CapabilitySet {
      return { ...caps };
    },

    async ensureBoard(_cfg: BoardConfig): Promise<void> {
      return;
    },

    async create(env: TaskEnvelope): Promise<{ cardId: string; status: CanonicalStatus }> {
      if (!caps.dependencies && env.parentId !== undefined) throw unsupported("parentId");
      if (!caps.perTaskModel && env.route !== undefined) throw unsupported("route");
      if (!caps.isolatedWorkspace && env.workspace !== undefined) throw unsupported("workspace");
      seq += 1;
      const cardId = "mock-" + String(seq);
      const card: CardView = {
        cardId,
        status: toCanonical(hostId, fromCanonical(hostId, "todo")),
        rawStatus: fromCanonical(hostId, "todo"),
        title: env.title,
      };
      cards.set(cardId, card);
      return { cardId, status: card.status };
    },

    async get(cardId: string): Promise<CardView> {
      const card = cards.get(cardId);
      if (card === undefined) throw new Error("CARD_NOT_FOUND: " + cardId);
      return { ...card };
    },

    async list(filter: CardFilter): Promise<CardView[]> {
      let out = [...cards.values()].map((c) => ({ ...c }));
      if (filter.status !== undefined) out = out.filter((c) => c.status === filter.status);
      if (filter.limit !== undefined) out = out.slice(0, filter.limit);
      return out;
    },

    async move(cardId: string, status: CanonicalStatus, _opts?: MoveOptions): Promise<void> {
      const card = cards.get(cardId);
      if (card === undefined) throw new Error("CARD_NOT_FOUND: " + cardId);
      applyStatus(card, status);
    },

    /** mock 自报 6 态全可写；两个坏 mock 的错误故意只落在能力谎报与映射写错上，不靠可写性作弊。 */
    writableStatuses(): CanonicalStatus[] {
      return [...CANONICAL];
    },

    async comment(_cardId: string, _text: string): Promise<void> {
      if (bug === "capabilityLie") return; // 谎报：声明不支持，却静默成功
      if (!caps.comments) throw unsupported("comment");
    },

    async link(_parentId: string, _childId: string): Promise<void> {
      if (!caps.dependencies) throw unsupported("link");
    },
  };
}

/** 对单个适配器跑全部断言。返回每一条检查的名字、是否通过、证据。 */
export async function runConformance(adapter: BoardAdapter): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const push = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
  };

  const hostId = adapter.hostId;
  const caps = adapter.capabilities();

  // ---- (a) 往返一致 ----
  const created = await adapter.create({ id: "conf-1", title: "一致性套件冒烟卡" });
  push("a 往返 cardId 非空", typeof created.cardId === "string" && created.cardId.length > 0, "cardId=" + created.cardId);

  const readBack = await adapter.get(created.cardId);
  push("a 往返 status 属规范态", CANONICAL.includes(readBack.status), "status=" + readBack.status);
  push("a 往返 rawStatus 非空", readBack.rawStatus.length > 0, "rawStatus=" + readBack.rawStatus);

  // ---- (a2) list()：8 动词里唯一没被本套件覆盖的一个 ----
  // 补它的原因：真实宿主审计发现，套件从不调 list()，于是 list 的 argv 从未被任何检查看过。
  const listed = await adapter.list({});
  push("a2 list() 返回数组", Array.isArray(listed), "type=" + typeof listed);
  push(
    "a2 list() 含刚建的卡",
    listed.some((c) => c.cardId === created.cardId),
    "条数=" + listed.length + " ids=[" + listed.map((c) => c.cardId).join(",") + "]",
  );
  const badStatus = listed.filter((c) => !CANONICAL.includes(c.status));
  push(
    "a2 list() 的 status 属规范态",
    badStatus.length === 0,
    "越界=" + badStatus.map((c) => String(c.status)).join(","),
  );
  const limited = await adapter.list({ limit: 1 });
  push("a2 list({limit:1}) 本地截断生效", limited.length <= 1, "条数=" + limited.length);

  // ---- (b2) 可写性声明：自报能写的必须真写得进，自报不能写的必须拒写 ----
  // 两个方向都断言，才能同时抓住「该写说不可写」与「不该写说可写」两种谎报。
  // (b) 组跳过某格的前提是本组已断言过该格确实抛 STATUS_NOT_WRITABLE——依赖关系显式记在这里。
  const declared = typeof adapter.writableStatuses === "function" ? adapter.writableStatuses() : undefined;
  push(
    "b2 可写性声明 writableStatuses() 存在",
    declared !== undefined,
    declared === undefined ? "适配器未实现 writableStatuses()" : "自报可写 " + String(declared.length) + " 格",
  );
  const writable = declared ?? CANONICAL;
  const outOfSpec = writable.filter((s) => !CANONICAL.includes(s));
  push("b2 可写性声明 只含规范态", outOfSpec.length === 0, "越界=" + outOfSpec.map((s) => String(s)).join(","));
  const writableSet = new Set<CanonicalStatus>(writable);

  // done 是宿主的完成通道：声明了需要完成证据的宿主（Hermes）只认带证据的完成，其余目标态不给。
  const moveOpts = (target: CanonicalStatus): MoveOptions | undefined =>
    target === "done" ? { evidence: "conformance 套件写入的完成证据" } : undefined;

  for (const target of CANONICAL) {
    const claimsWritable = writableSet.has(target);
    let didThrow = false;
    let thrownName = "";
    let thrownCode = "";
    let thrownMessage = "";
    try {
      await adapter.move(created.cardId, target, moveOpts(target));
    } catch (e) {
      didThrow = true;
      thrownName = e instanceof Error ? e.name : typeof e;
      thrownMessage = e instanceof Error ? e.message : String(e);
      thrownCode = codeOf(e);
    }

    if (claimsWritable) {
      if (didThrow) {
        push(
          "b2 可写性声明 " + hostId + "." + target + " 自报可写",
          false,
          "自报可写却抛错：" + thrownName + " code=" + thrownCode + " " + thrownMessage,
        );
        continue;
      }
      const after = await adapter.get(created.cardId);
      const expect = toCanonical(hostId, fromCanonical(hostId, target));
      push(
        "b2 可写性声明 " + hostId + "." + target + " 自报可写",
        after.status === expect,
        "期望往返值 " + expect + "，实得 " + after.status + "，raw=" + after.rawStatus,
      );
      continue;
    }

    // 自报不可写 → 必须在下发任何宿主命令之前拒写，且 code 严格是 STATUS_NOT_WRITABLE。
    let detail: string;
    if (!didThrow) detail = "未抛错 —— 自报不可写却写进去了（能力谎报）";
    else if (thrownCode === "STATUS_NOT_WRITABLE") detail = "如期拒写 code=STATUS_NOT_WRITABLE";
    else detail = "抛错但 code 不对：code=" + thrownCode + " name=" + thrownName + " " + thrownMessage;
    push("b2 可写性声明 " + hostId + "." + target + " 自报不可写", didThrow && thrownCode === "STATUS_NOT_WRITABLE", detail);
  }

  // ---- (b) 状态映射：按往返后应得的值判定 ----
  // 跳过自报不可写的格子；这不是放水——(b2) 组已断言过那一格确实抛了 STATUS_NOT_WRITABLE，
  // 再断言一遍只是把同一个事实说两遍。若哪天 (b2) 被删掉，本组的跳过就成了漏洞。
  for (const target of CANONICAL) {
    if (!writableSet.has(target)) {
      push(
        "b 状态映射 " + hostId + "." + target + "（跳过）",
        true,
        "自报不可写，(b2) 已断言 move 抛 STATUS_NOT_WRITABLE，故不做往返断言",
      );
      continue;
    }

    let moveFailed = "";
    try {
      await adapter.move(created.cardId, target, moveOpts(target));
    } catch (e) {
      // 自报可写却抛错已由 (b2) 判过；这里只记录，不让异常逃出去把整个套件打断。
      moveFailed = e instanceof Error ? e.name + ": " + e.message : String(e);
    }
    if (moveFailed.length > 0) {
      push("b 状态映射 " + hostId + "." + target, false, "自报可写却抛错：" + moveFailed);
      push("b rawStatus 保留 " + hostId + "." + target, false, "未读到卡片：" + moveFailed);
      continue;
    }

    const after = await adapter.get(created.cardId);
    const expect = toCanonical(hostId, fromCanonical(hostId, target));
    push(
      "b 状态映射 " + hostId + "." + target,
      after.status === expect,
      "期望往返值 " + expect + "，实得 " + after.status + "，raw=" + after.rawStatus,
    );
    push(
      "b rawStatus 保留 " + hostId + "." + target,
      after.rawStatus.length > 0,
      "rawStatus=" + after.rawStatus,
    );
  }

  // ---- (c) 能力诚实：声明 false 必须抛错，声明 true 不得抛「不支持」 ----
  const honesty: { cap: keyof CapabilitySet; name: string; run: () => Promise<unknown> }[] = [
    { cap: "comments", name: "comment()", run: () => adapter.comment(created.cardId, "一致性套件评论") },
    {
      cap: "dependencies",
      name: "link()",
      // 必须用两张不同的卡：link(A, A) 是自环，测出来的是退化输入而非连线能力。
      run: async () => {
        const child = await adapter.create({ id: "conf-link-child", title: "被连子卡" });
        return adapter.link(created.cardId, child.cardId);
      },
    },
    {
      cap: "dependencies",
      name: "create(parentId)",
      run: () => adapter.create({ id: "conf-parent", title: "子卡", parentId: created.cardId }),
    },
    {
      cap: "perTaskModel",
      name: "create(route)",
      run: () => adapter.create({ id: "conf-route", title: "指定模型", route: { provider: "p", model: "m" } }),
    },
    {
      cap: "isolatedWorkspace",
      name: "create(workspace)",
      run: () => adapter.create({ id: "conf-ws", title: "隔离工作区", workspace: "/tmp/conf" }),
    },
  ];

  for (const item of honesty) {
    const declared = caps[item.cap];
    let threw = false;
    let message = "";
    try {
      await item.run();
    } catch (e) {
      threw = true;
      message = e instanceof Error ? e.message : String(e);
    }
    const ok = declared ? !threw : threw;
    let detail = "";
    if (ok) {
      detail = declared ? "声明支持，未抛错" : "声明不支持，如期抛错：" + message;
    } else {
      detail = declared ? "声明支持却抛错：" + message : "声明不支持却静默成功 —— 能力谎报";
    }
    push("c 能力诚实 " + item.name + " (caps." + item.cap + "=" + String(declared) + ")", ok, detail);
  }

  // ---- (d) 派发护栏 ----
  for (const h of HOSTS) {
    for (const s of CANONICAL) {
      const expect = (h === "openclaw" || h === "hermes") && s === "ready";
      const got = isDispatchable(h, s);
      push("d isDispatchable(" + h + "," + s + ")", got === expect, "期望 " + String(expect) + "，实得 " + String(got));
    }
  }
  for (const h of HOSTS) {
    for (const s of CANONICAL) {
      if (s === "ready") continue;
      const raw = fromCanonical(h, s);
      push("d 非 ready 不得落到 ready " + h + "." + s, raw !== "ready", "fromCanonical=" + raw);
    }
  }

  return checks;
}

interface Case {
  label: string;
  adapter: BoardAdapter;
  expectFail: boolean;
}

async function main(): Promise<void> {
  const cases: Case[] = [
    { label: "good (openclaw 真实能力位)", adapter: makeMock(), expectFail: false },
    {
      label: "badA (谎报能力：comments=false 却静默成功)",
      adapter: makeMock({ caps: { comments: false }, bug: "capabilityLie" }),
      expectFail: true,
    },
    { label: "badB (状态映射写错：move 后恒为 todo)", adapter: makeMock({ bug: "wrongStatus" }), expectFail: true },
  ];

  let selfTestOk = true;

  for (const item of cases) {
    const results = await runConformance(item.adapter);
    const failed = results.filter((c) => !c.ok);
    console.log("");
    console.log("=== " + item.label + " ===");
    console.log("checks=" + String(results.length) + " pass=" + String(results.length - failed.length) + " fail=" + String(failed.length));
    if (failed.length === 0) {
      console.log("  全部通过");
    } else {
      for (const f of failed) {
        console.log("  FAIL " + f.name + " :: " + f.detail);
      }
    }
    if (item.expectFail) {
      if (failed.length === 0) {
        console.log("  [!] 预期失败却全绿 —— 这个套件抓不住这类错误");
        selfTestOk = false;
      } else {
        console.log("  如期失败，套件有效");
      }
    } else if (failed.length > 0) {
      console.log("  [!] 好 mock 不该失败");
      selfTestOk = false;
    }
  }

  console.log("");
  console.log("CONFORMANCE_SELFTEST=" + (selfTestOk ? "PASS" : "FAIL"));
  if (!selfTestOk) process.exitCode = 1;
}

await main();
