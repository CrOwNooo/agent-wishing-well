/**
 * 副作用 outbox 与单主租约 — specs 05 §2/§3、02 §3。
 * 外部写入在**本地事务内**入队，异步执行；崩溃后重放，靠 dedupe_key 保证不重复。
 */
import type { Store } from "../store/store.ts";
import { ulid, nowIso } from "../store/store.ts";

export type EffectState = "pending" | "in_flight" | "done" | "failed" | "parked";

export interface EffectRow {
  effect_id: string;
  dedupe_key: string;
  effect_type: string;
  issue_id: string | null;
  payload_json: string;
  state: EffectState;
  attempt_no: number;
  next_at: string | null;
  last_error: string | null;
}

/** 入队（须在调用方的事务内）。dedupe_key 唯一 —— 重复入队是 no-op。 */
export function enqueueEffect(
  store: Store,
  args: { dedupeKey: string; effectType: string; issueId?: string; payload: unknown; nextAt?: string }
): string {
  const existing = store.db.prepare("SELECT effect_id FROM effects WHERE dedupe_key = ?")
    .get(args.dedupeKey) as { effect_id: string } | undefined;
  if (existing) return existing.effect_id;
  const id = ulid("eff");
  store.db.prepare(
    "INSERT INTO effects(effect_id, dedupe_key, effect_type, issue_id, payload_json, state, attempt_no, next_at, created_at, updated_at)" +
    " VALUES (?,?,?,?,?,'pending',0,?,?,?)"
  ).run(id, args.dedupeKey, args.effectType, args.issueId ?? null,
        JSON.stringify(args.payload ?? {}), args.nextAt ?? nowIso(), nowIso(), nowIso());
  return id;
}

export function claimDueEffects(store: Store, limit: number, now = nowIso()): EffectRow[] {
  return store.db.prepare(
    "SELECT * FROM effects WHERE state IN ('pending','failed') AND (next_at IS NULL OR next_at <= ?)" +
    " ORDER BY created_at LIMIT ?"
  ).all(now, limit) as unknown as EffectRow[];
}

export function markEffect(store: Store, effectId: string, state: EffectState, opts: { error?: string; nextAt?: string } = {}): void {
  store.db.prepare(
    "UPDATE effects SET state=?, attempt_no=attempt_no+1, last_error=?, next_at=?, updated_at=? WHERE effect_id=?"
  ).run(state, opts.error ?? null, opts.nextAt ?? null, nowIso(), effectId);
}

/** 超过上限的副作用置为 parked：不再自动重试，转人工/对账（05 §4）。 */
export function parkExhaustedEffects(store: Store, maxAttempts: number, backoff: number[]): number {
  const rows = store.db.prepare("SELECT * FROM effects WHERE state IN ('pending','failed')")
    .all() as unknown as EffectRow[];
  let parked = 0;
  for (const r of rows) {
    if (r.attempt_no >= maxAttempts) {
      markEffect(store, r.effect_id, "parked", { error: "attempts exhausted" });
      parked++;
    } else {
      const delay = backoff[Math.min(r.attempt_no, backoff.length - 1)] ?? 900;
      markEffect(store, r.effect_id, "pending", { nextAt: new Date(Date.now() + delay * 1000).toISOString() });
    }
  }
  return parked;
}

// ---------------------------------------------------------------- 单主租约

/** 获取/续约租约。同一 lease_key 同时只有一个持有者（A16 单主）。 */
export function acquireLease(store: Store, leaseKey: string, ownerId: string, ttlSeconds: number): boolean {
  const now = nowIso();
  const exp = new Date(Date.now() + ttlSeconds * 1000).toISOString();
  try {
    const row = store.db.prepare("SELECT owner_id, expires_at FROM leases WHERE lease_key = ?")
      .get(leaseKey) as { owner_id: string; expires_at: string } | undefined;
    if (!row) {
      store.db.prepare("INSERT INTO leases(lease_key, owner_id, expires_at, pinned, heartbeat_at) VALUES (?,?,?,0,?)")
        .run(leaseKey, ownerId, exp, now);
      return true;
    }
    if (row.owner_id === ownerId) {
      store.db.prepare("UPDATE leases SET expires_at=?, heartbeat_at=? WHERE lease_key=?")
        .run(exp, now, leaseKey);
      return true;
    }
    if (row.expires_at <= now) {
      // 过期接管
      store.db.prepare("UPDATE leases SET owner_id=?, expires_at=?, heartbeat_at=? WHERE lease_key=?")
        .run(ownerId, exp, now, leaseKey);
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function releaseLease(store: Store, leaseKey: string, ownerId: string): void {
  store.db.prepare("DELETE FROM leases WHERE lease_key=? AND owner_id=?").run(leaseKey, ownerId);
}

// ---------------------------------------------------------------- 资源锁

/** 资源锁：同一可写资源同时只被一个 run 持有（05 §3、A34 跨实例隔离）。 */
export function acquireResourceLock(store: Store, resourceKey: string, issueId: string, runId?: string): boolean {
  try {
    store.db.prepare(
      "INSERT INTO resource_locks(lock_id, resource_key, issue_id, run_id, released, acquired_at) VALUES (?,?,?,?,0,?)"
    ).run(ulid("lck"), resourceKey, issueId, runId ?? null, nowIso());
    return true;
  } catch {
    return false; // 部分唯一索引拒绝 —— 已被占用
  }
}

export function releaseResourceLock(store: Store, resourceKey: string, issueId: string): void {
  store.db.prepare(
    "UPDATE resource_locks SET released=1, released_at=? WHERE resource_key=? AND issue_id=? AND released=0"
  ).run(nowIso(), resourceKey, issueId);
}
