/**
 * 幂等与去重 — specs 03 §5、05 §2。
 * 本地库是去重的唯一权威：飞书表格无原生唯一约束，+record-upsert 也不按业务键 upsert（U-04 实测否定）。
 */
import { createHash } from "node:crypto";
import type { Store } from "../store/store.ts";
import { ulid, nowIso } from "../store/store.ts";

/** 语义指纹：同标题不同数据范围不算重复（A07）。 */
export function fingerprint(parts: { title: string; description: string; category: string }): string {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  const h = createHash("sha256");
  h.update(norm(parts.title));
  h.update("\u0000");
  h.update(norm(parts.description));
  h.update("\u0000");
  h.update(norm(parts.category));
  return h.digest("hex").slice(0, 32);
}

/** 幂等键去重：同一 idempotency_key 只产生一个提案。 */
export function rememberIdempotency(store: Store, key: string, scope: string, proposalId: string): void {
  store.db.prepare(
    "INSERT INTO sync_cursors(cursor_key, cursor_value, updated_at) VALUES (?,?,?)" +
    " ON CONFLICT(cursor_key) DO NOTHING"
  ).run(`idem:${scope}:${key}`, proposalId, nowIso());
}

export function recallIdempotency(store: Store, key: string, scope: string): string | undefined {
  const row = store.db.prepare("SELECT cursor_value FROM sync_cursors WHERE cursor_key = ?")
    .get(`idem:${scope}:${key}`) as { cursor_value: string } | undefined;
  return row?.cursor_value;
}

/** 受信事件防重放（A06：同一消息投递 10 次只产生 1 个提案）。 */
export function acceptInboxEvent(store: Store, sourceEventKey: string, channel: string, payload: unknown): { first: boolean; inboxId: string } {
  const existing = store.db.prepare("SELECT inbox_id FROM inbox_events WHERE source_event_key = ?")
    .get(sourceEventKey) as { inbox_id: string } | undefined;
  if (existing) return { first: false, inboxId: existing.inbox_id };
  const inboxId = ulid("inb");
  try {
    store.db.prepare(
      "INSERT INTO inbox_events(inbox_id, source_event_key, channel, payload_json, processed, received_at) VALUES (?,?,?,?,0,?)"
    ).run(inboxId, sourceEventKey, channel, JSON.stringify(payload ?? {}), nowIso());
    return { first: true, inboxId };
  } catch {
    // 并发下唯一索引兜底 —— 视为重复
    const again = store.db.prepare("SELECT inbox_id FROM inbox_events WHERE source_event_key = ?")
      .get(sourceEventKey) as { inbox_id: string } | undefined;
    return { first: false, inboxId: again?.inbox_id ?? inboxId };
  }
}

/** 逻辑运行键：同一工单同一尝试号只对应一次运行（05 §2.3）。 */
export function logicalRunKey(issueId: string, attemptNo: number): string {
  return `${issueId}#${attemptNo}`;
}
