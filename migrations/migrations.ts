/**
 * AIM 迁移定义 — 与 specs 03 §4 的十类表一一对应。
 * 全部使用 node:sqlite（Node 24 原生），无原生编译依赖（U-11 已解除）。
 */

export interface Migration { version: number; name: string; sql: string; }

const M1_SQL = [
  `CREATE TABLE IF NOT EXISTS schema_migrations (
     version     INTEGER PRIMARY KEY,
     name        TEXT NOT NULL,
     applied_at  TEXT NOT NULL
   )`,

  // ---- 提案（准入前，仅本地，不入正式表）----
  `CREATE TABLE IF NOT EXISTS proposals (
     proposal_id        TEXT PRIMARY KEY,
     instance_id        TEXT NOT NULL,
     state              TEXT NOT NULL,
     request_type       TEXT NOT NULL,
     task_category      TEXT NOT NULL,
     title              TEXT NOT NULL,
     description        TEXT NOT NULL,
     requested_deliverables TEXT NOT NULL DEFAULT '[]',
     acceptance_criteria    TEXT NOT NULL DEFAULT '[]',
     fingerprint        TEXT NOT NULL,
     context_json       TEXT NOT NULL DEFAULT '{}',
     request_version    INTEGER NOT NULL DEFAULT 1,
     issue_id           TEXT,
     created_at         TEXT NOT NULL,
     updated_at         TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS ix_proposals_fp ON proposals(instance_id, fingerprint)`,
  `CREATE INDEX IF NOT EXISTS ix_proposals_state ON proposals(instance_id, state)`,

  `CREATE TABLE IF NOT EXISTS proposal_messages (
     message_id   TEXT PRIMARY KEY,
     proposal_id  TEXT NOT NULL,
     role         TEXT NOT NULL,
     content      TEXT NOT NULL,
     created_at   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS ix_pmsg ON proposal_messages(proposal_id, created_at)`,

  `CREATE TABLE IF NOT EXISTS assessments (
     assessment_id   TEXT PRIMARY KEY,
     proposal_id     TEXT NOT NULL,
     request_version INTEGER NOT NULL,
     verdict         TEXT NOT NULL,
     reason_code     TEXT NOT NULL DEFAULT '',
     rationale       TEXT NOT NULL DEFAULT '',
     evidence_json   TEXT NOT NULL DEFAULT '{}',
     expires_at      TEXT,
     created_at      TEXT NOT NULL
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_assessment_active ON assessments(proposal_id, request_version)`,

  // ---- 正式工单（12 状态，specs 03 §6.2）----
  `CREATE TABLE IF NOT EXISTS issues (
     issue_id        TEXT PRIMARY KEY,
     instance_id     TEXT NOT NULL,
     state           TEXT NOT NULL DEFAULT 'BACKLOG',
     request_type    TEXT NOT NULL,
     task_category   TEXT NOT NULL,
     priority        INTEGER NOT NULL DEFAULT 2,
     title           TEXT NOT NULL,
     description     TEXT NOT NULL,
     requested_deliverables TEXT NOT NULL DEFAULT '[]',
     acceptance_criteria    TEXT NOT NULL DEFAULT '[]',
     acceptance_mode TEXT NOT NULL DEFAULT 'auto',
     deliverable_types TEXT NOT NULL DEFAULT '[]',
     priority_locked INTEGER NOT NULL DEFAULT 0,
     bound_asset     TEXT,
     owner           TEXT NOT NULL DEFAULT '',
     blocked_reason  TEXT NOT NULL DEFAULT '',
     dispatch_eligible INTEGER NOT NULL DEFAULT 1,
     aging_level     INTEGER NOT NULL DEFAULT 0,
     request_version INTEGER NOT NULL DEFAULT 1,
     sync_status     TEXT NOT NULL DEFAULT 'pending',
     notification_state TEXT NOT NULL DEFAULT 'none',
     source_channel  TEXT NOT NULL DEFAULT '',
     source_ref      TEXT NOT NULL DEFAULT '',
     external_record_id TEXT,
     result_summary  TEXT,
     result_url      TEXT,
     artifact_urls   TEXT NOT NULL DEFAULT '[]',
     scheduled_for   TEXT,
     due_at          TEXT,
     started_at      TEXT,
     completed_at    TEXT,
     created_at      TEXT NOT NULL,
     updated_at      TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS ix_issues_state ON issues(instance_id, state)`,
  `CREATE INDEX IF NOT EXISTS ix_issues_sched ON issues(instance_id, state, scheduled_for)`,

  `CREATE TABLE IF NOT EXISTS issue_events (
     event_id     TEXT PRIMARY KEY,
     issue_id     TEXT,
     proposal_id  TEXT,
     event_type   TEXT NOT NULL,
     from_state   TEXT,
     to_state     TEXT,
     actor_type   TEXT NOT NULL,
     actor_id     TEXT NOT NULL DEFAULT '',
     reason_code  TEXT NOT NULL DEFAULT '',
     detail_json  TEXT NOT NULL DEFAULT '{}',
     correlation_id TEXT,
     trace_id     TEXT,
     created_at   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS ix_events_issue ON issue_events(issue_id, created_at)`,

  // ---- 执行（run 状态与业务状态分离，specs 03 §7）----
  `CREATE TABLE IF NOT EXISTS runs (
     run_id          TEXT PRIMARY KEY,
     issue_id        TEXT NOT NULL,
     attempt_no      INTEGER NOT NULL,
     logical_run_key TEXT NOT NULL,
     state           TEXT NOT NULL,
     executor_id     TEXT NOT NULL,
     handler_id      TEXT NOT NULL,
     holder_run_id   TEXT,
     external_task_id TEXT,
     input_frozen_at TEXT,
     input_json      TEXT NOT NULL DEFAULT '{}',
     error_code      TEXT,
     error_message   TEXT,
     submitted_at    TEXT,
     started_at      TEXT,
     finished_at     TEXT,
     created_at      TEXT NOT NULL,
     updated_at      TEXT NOT NULL
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_runs_logical ON runs(logical_run_key)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_runs_attempt ON runs(issue_id, attempt_no)`,
  `CREATE INDEX IF NOT EXISTS ix_runs_state ON runs(state)`,

  `CREATE TABLE IF NOT EXISTS run_results (
     run_id       TEXT PRIMARY KEY,
     deliverable_type TEXT NOT NULL,
     payload_json TEXT NOT NULL,
     validated    INTEGER NOT NULL DEFAULT 0,
     validation_error TEXT,
     created_at   TEXT NOT NULL
   )`,

  // ---- 受信事件壳（webhook/回调防重放）----
  `CREATE TABLE IF NOT EXISTS inbox_events (
     inbox_id     TEXT PRIMARY KEY,
     source_event_key TEXT NOT NULL,
     channel      TEXT NOT NULL,
     payload_json TEXT NOT NULL DEFAULT '{}',
     processed    INTEGER NOT NULL DEFAULT 0,
     received_at  TEXT NOT NULL
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_inbox_key ON inbox_events(source_event_key)`,

  // ---- 副作用 outbox（本地事务内入队，异步执行）----
  `CREATE TABLE IF NOT EXISTS effects (
     effect_id    TEXT PRIMARY KEY,
     dedupe_key   TEXT NOT NULL,
     effect_type  TEXT NOT NULL,
     issue_id     TEXT,
     payload_json TEXT NOT NULL DEFAULT '{}',
     state        TEXT NOT NULL DEFAULT 'pending',
     attempt_no   INTEGER NOT NULL DEFAULT 0,
     next_at      TEXT,
     last_error   TEXT,
     created_at   TEXT NOT NULL,
     updated_at   TEXT NOT NULL
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_effects_dedupe ON effects(dedupe_key)`,
  `CREATE INDEX IF NOT EXISTS ix_effects_state ON effects(state, next_at)`,

  // ---- 单主租约与资源锁（specs 05 §3）----
  `CREATE TABLE IF NOT EXISTS leases (
     lease_key    TEXT PRIMARY KEY,
     owner_id     TEXT NOT NULL,
     expires_at   TEXT NOT NULL,
     pinned       INTEGER NOT NULL DEFAULT 0,
     heartbeat_at TEXT NOT NULL
   )`,

  `CREATE TABLE IF NOT EXISTS resource_locks (
     lock_id      TEXT PRIMARY KEY,
     resource_key TEXT NOT NULL,
     issue_id     TEXT NOT NULL,
     run_id       TEXT,
     released     INTEGER NOT NULL DEFAULT 0,
     acquired_at  TEXT NOT NULL,
     released_at  TEXT
   )`,
  // 部分唯一索引：同一资源未释放时唯一 —— 表不作锁，锁由本地库权威（D-05）
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_lock_active ON resource_locks(resource_key) WHERE released = 0`,

  `CREATE TABLE IF NOT EXISTS sync_cursors (
     cursor_key   TEXT PRIMARY KEY,
     cursor_value TEXT NOT NULL,
     updated_at   TEXT NOT NULL
   )`,

  // ---- 运维控制与审计 ----
  `CREATE TABLE IF NOT EXISTS control_requests (
     request_id   TEXT PRIMARY KEY,
     action       TEXT NOT NULL,
     payload_json TEXT NOT NULL DEFAULT '{}',
     state        TEXT NOT NULL DEFAULT 'pending',
     created_at   TEXT NOT NULL,
     updated_at   TEXT NOT NULL
   )`,

  `CREATE TABLE IF NOT EXISTS audit_events (
     audit_id     TEXT PRIMARY KEY,
     event_type   TEXT NOT NULL,
     subject_id   TEXT,
     actor_type   TEXT NOT NULL DEFAULT '',
     actor_id     TEXT NOT NULL DEFAULT '',
     instance_id  TEXT NOT NULL DEFAULT '',
     redacted_detail TEXT NOT NULL DEFAULT '{}',
     correlation_id TEXT,
     created_at   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS ix_audit ON audit_events(event_type, created_at)`,

  `CREATE TABLE IF NOT EXISTS scheduler_runs (
     scan_id      TEXT PRIMARY KEY,
     slot         TEXT NOT NULL,
     started_at   TEXT NOT NULL,
     finished_at  TEXT,
     selected_count INTEGER NOT NULL DEFAULT 0,
     detail_json  TEXT NOT NULL DEFAULT '{}'
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS ux_scan_slot ON scheduler_runs(slot)`,
].join(";\n") + ";";

export const MIGRATIONS: Migration[] = [
  { version: 1, name: "initial-schema", sql: M1_SQL },
];
