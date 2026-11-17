/**
 * 契约层自有类型 — contracts/ 内部取用这四个名字时只从这里来。
 *
 * 为什么搬：contracts/ 属于发布集合（package.json 的 files 仅含 contracts/、adapters/、
 * tests/conformance/），core/ 不在包里。契约原先从 core/domain/state-machine.ts（未发布
 * 目录）取类型，消费者 npm 装完根本没有那个文件，导入即坏。把这 4 个类型名下沉重定义
 * 到这里，契约层对发布集合之外零相对依赖，可以独立发布。
 *
 * 成员集合、顺序、拼写逐字取自 core 的同名运行时表（ISSUE_STATES / RUN_STATES /
 * ASSESSMENT_VERDICTS / ERROR_CODES），只换写法不换语义：core 侧写成 (typeof 表)[number]，
 * 这里展开成等价的字面量联合，避免契约层反向依赖未发布的 core。
 * core/domain/state-machine.ts 仍保留那 4 张运行时表，并从本文件再导出同样这 4 个类型名，
 * 现有消费方（service/*、task-handlers/*）的取用路径与签名都不变。
 */

/** 12 个正式工单状态（specs 03 §6.2），对应 core 的 ISSUE_STATES 表。 */
export type IssueState =
  | "BACKLOG" | "SCHEDULED" | "DISPATCHING" | "RUNNING" | "VALIDATING"
  | "AWAITING_ACCEPTANCE" | "RETRY_WAIT" | "BLOCKED" | "CANCEL_REQUESTED"
  | "COMPLETED" | "FAILED" | "CANCELLED";

/** 执行状态（RUN_STATES 表）。 */
export type RunState =
  | "PREPARED" | "SUBMITTING" | "SUBMISSION_UNKNOWN" | "RUNNING"
  | "SUCCEEDED" | "FAILED" | "CANCEL_REQUESTED" | "CANCELLED";

/** 提案评估结论（ASSESSMENT_VERDICTS 表）。 */
export type AssessmentVerdict = "ADMIT" | "NEED_INFO" | "DEFER" | "REJECT" | "DUPLICATE";

/** 统一错误码（ERROR_CODES 表）。 */
export type ErrorCode =
  | "INVALID_STATE" | "STATE_TRANSITION_INVALID" | "PERMISSION_DENIED"
  | "VALIDATION_FAILED" | "CAPABILITY_UNAVAILABLE" | "RESOURCE_LOCKED"
  | "TOO_MANY_IN_FLIGHT" | "UPSTREAM_UNAVAILABLE" | "UPSTREAM_REJECTED"
  | "SUBMISSION_UNKNOWN" | "ASSESSMENT_EXPIRED" | "VERSION_CONFLICT"
  | "HANDLER_NOT_FOUND" | "INSTANCE_MISMATCH" | "CAPABILITY_DISABLED"
  | "ACCEPTANCE_FAILED" | "CONTRACT_INVALID" | "CREDENTIAL_UNAVAILABLE"
  | "DUPLICATE_REQUEST" | "INTERNAL_ERROR";
