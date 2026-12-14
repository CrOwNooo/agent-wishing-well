// 本模块按 Hermes 源码静读实现，未在真机执行验证。
//
// 三条硬约束（均来自 Hermes 源码静读，写在这里防止后来者顺手改坏）：
// 1) kanban 建卡只接受两个初始状态 running / blocked（kanban_db.py:108），而 running 会被
//    dispatcher 拉起进程。--triage 是独立 flag，绕开这个状态集合，是唯一安全通路。
//    因此这里绝不出现 --initial-status。
// 2) 没有 assignee 的卡 dispatcher 不会认领：claim 的 SQL 带 AND assignee IS NOT NULL
//    （kanban_db_dispatch.py:1794）——这也是建卡时不写 --assignee 的原因之一。
// 3) 状态迁移不是 move 加 --status，而是每个目标列一个独立动词（kanban_parser.py）：
//    ready -> promote，blocked -> block，scheduled -> schedule，done -> complete。

import type { BoardCard } from "./types.ts";

/**
 * 建卡参数。
 * 只走 --triage 这条安全通路：绝不出现 --initial-status，绝不出现 --assignee。
 */
export function kanbanCreateArgs(title: string, idempotencyKey: string): string[] {
  return ["kanban", "create", title, "--triage", "--idempotency-key", idempotencyKey, "--json"];
}

/**
 * 状态迁移参数：每个目标列一个独立动词。
 *
 * 返回 undefined 是让上层知道这件事做不到，不是失败——不要为了凑一个返回值硬塞动词。
 */
export function kanbanMoveArgs(cardId: string, status: string): string[] | undefined {
  switch (status) {
    case "ready":
      return ["kanban", "promote", cardId, "--json"];
    case "blocked":
      return ["kanban", "block", cardId, "--json"];
    case "scheduled":
      return ["kanban", "schedule", cardId, "--json"];
    case "done":
      return ["kanban", "complete", cardId, "--json"];
    default:
      // 明确拒绝的三类：
      //   triage / todo / backlog —— CLI 根本没有对应动词，无路可走；
      //   running / review         —— 派发态，claim 与 request-review 会真的拉起进程，永远拒绝；
      //   其它未知值                —— 不认识就不动。
      return undefined;
  }
}

/** 结构收窄：只认非 null 且非数组的对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 宽松 JSON 解析：任何异常都收敛成 undefined，绝不抛。 */
function parseJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** 从一个记录里取字符串字段，取不到返回 undefined。 */
function readStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

/** 从列表容器里取卡数组：tasks 与 cards 两种形状都要试。 */
function pickCardArray(raw: unknown): unknown[] {
  if (!isRecord(raw)) {
    return [];
  }
  const tasks = raw.tasks;
  if (Array.isArray(tasks)) {
    return tasks;
  }
  const cards = raw.cards;
  if (Array.isArray(cards)) {
    return cards;
  }
  return [];
}

/**
 * 解析 hermes kanban list --json 的输出。
 * 卡数组可能挂在 "tasks" 也可能挂在 "cards" 上，两种都试；
 * 每项取 id / title / status 三个字符串，任一缺失就跳过该项。
 * 整体不是合法 JSON 或结构不对时返回 []，绝不抛异常。
 */
export function parseKanbanList(stdout: string): BoardCard[] {
  const items = pickCardArray(parseJsonSafe(stdout));
  const result: BoardCard[] = [];
  for (const item of items) {
    if (!isRecord(item)) {
      continue;
    }
    const id = readStringField(item, "id");
    const title = readStringField(item, "title");
    const status = readStringField(item, "status");
    if (id === undefined || title === undefined || status === undefined) {
      continue;
    }
    result.push({ id, title, status });
  }
  return result;
}

/** 从一个对象里取字符串 id，取不到返回空串。 */
function readIdField(raw: unknown): string {
  if (!isRecord(raw)) {
    return "";
  }
  const id = raw.id;
  return typeof id === "string" ? id : "";
}

/**
 * 解析 hermes kanban create --json 的输出，抠出卡 id。
 * 三种形状都试：{"id":...} / {"task":{"id":...}} / {"card":{"id":...}}；
 * 取不到返回空串，绝不抛异常。
 */
export function parseCardId(stdout: string): string {
  const raw = parseJsonSafe(stdout);
  const direct = readIdField(raw);
  if (direct !== "") {
    return direct;
  }
  if (!isRecord(raw)) {
    return "";
  }
  const nestedTask = readIdField(raw.task);
  if (nestedTask !== "") {
    return nestedTask;
  }
  return readIdField(raw.card);
}

/**
 * 发消息参数。
 * target 是平台会话而不是用户 id（hermes_cli/send_cmd.py:245-263），形如 "platform" /
 * "platform:chat_id" / "platform:chat_id:thread_id" / "platform:#channel"；
 * 这个子命令没有 markdown 开关，也没有 --dry-run。
 */
export function sendArgs(target: string, message: string): string[] {
  return ["send", "-t", target, message, "--json"];
}
