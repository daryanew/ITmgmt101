// Assignment lifecycle policy for legacy and scheduled assignments
// (docs/SCHEDULING_DESIGN.md §5-§6, §10). Pure functions only: no database,
// no authentication. The service layer (a later stage) must load the facts,
// take the documented locks, check permissions, call this policy and apply the
// returned effects. API routes and UI components must not duplicate these rules.
//
// Two independent axes:
//   response: NOT_REQUIRED (legacy) | PENDING | ACCEPTED | DECLINED (scheduled)
//   progress: TODO | IN_PROGRESS | DONE | CANCELLED
//
// Stage 3.0: the legacy PATCH path (service.ts updateAssignmentStatus) calls
// canTransitionProgress. Legacy rules below delegate to validation.ts
// isAllowedTransition, so the worker transition table is defined once.

import { type SchedulingWarning, type OverrideRecord, evaluateOverrides, uncoveredGatingWarnings } from "../scheduling/conflicts";
import {
  type ScheduleInput,
  classifyAcceptance,
  classifyWithdrawal,
  effectiveInterval,
  plannedFromShift,
  type AssignmentTiming,
  validateSchedule,
} from "../scheduling/effective-time";
import { type Interval, isValidInterval } from "../time/intervals";
import {
  type AssignmentKind,
  DECLINE_REASONS,
  type DeclineReason,
  type LifecycleActor,
  type ProgressStatus,
  type ResponseSource,
  type ResponseStatus,
  type ShiftStatus,
  isOneOf,
} from "../scheduling/types";
import { isAllowedTransition } from "./validation";

export type LifecycleState = { kind: AssignmentKind; status: ProgressStatus; response: ResponseStatus };

export type Denial = { ok: false; code: string; message: string };
const deny = (code: string, message: string): Denial => ({ ok: false, code, message });

export const REASON_MAX_LENGTH = 500;
const FORBIDDEN_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/** A non-blank reason of at most 500 characters without control characters; null when invalid. */
export function normalizeReason(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\r\n/g, "\n").trim();
  if (text.length === 0 || text.length > REASON_MAX_LENGTH || FORBIDDEN_CONTROL.test(text)) return null;
  return text;
}

// ---------------------------------------------------------------------------
// Valid response / progress combinations (§5)

export function isValidCombination(state: LifecycleState): boolean {
  const { kind, status, response } = state;
  if (kind === "LEGACY") return response === "NOT_REQUIRED" && status !== "NOT_PERFORMED";
  switch (response) {
    case "PENDING":
      return status === "TODO" || status === "CANCELLED";
    case "ACCEPTED":
      return true;
    case "DECLINED":
      return status === "TODO";
    default:
      return false; // NOT_REQUIRED is never valid for a scheduled assignment
  }
}

/** Scheduled assignment that counts as active staffing / workload. */
export function isActiveScheduled(state: LifecycleState): boolean {
  return state.kind === "SCHEDULED" && state.status !== "CANCELLED" && (state.response === "PENDING" || state.response === "ACCEPTED");
}

// ---------------------------------------------------------------------------
// Decline input (D4)

export type DeclineInput = { reasonCode: DeclineReason; comment: string | null };

/**
 * A structured reason is mandatory. A comment is mandatory only for OTHER; for
 * other reasons it is optional (blank becomes null). Employees are never asked
 * for medical or personal details.
 */
export function validateDeclineInput(reasonCode: unknown, comment: unknown): { ok: true; value: DeclineInput } | Denial {
  if (!isOneOf(DECLINE_REASONS, reasonCode)) return deny("DECLINE_REASON_REQUIRED", "Choose a reason for declining.");
  let normalized: string | null = null;
  if (comment !== undefined && comment !== null) {
    if (typeof comment !== "string") return deny("DECLINE_COMMENT_INVALID", "The comment must be text.");
    if (comment.trim().length > 0) {
      normalized = normalizeReason(comment);
      if (normalized === null) return deny("DECLINE_COMMENT_INVALID", `The comment must be at most ${REASON_MAX_LENGTH} characters of plain text.`);
    }
  }
  if (reasonCode === "OTHER" && normalized === null) return deny("DECLINE_COMMENT_REQUIRED", "Please describe the reason when choosing Other.");
  return { ok: true, value: { reasonCode, comment: normalized } };
}

// ---------------------------------------------------------------------------
// Response axis (§6, D5, D11, N10)

export type ResponseContext = {
  state: LifecycleState;
  actor: LifecycleActor;
  target: "ACCEPTED" | "DECLINED";
  now: number;
  schedule: ScheduleInput;
  shiftStatus: ShiftStatus;
  /**
   * Whether the assignee is currently active. The service must read this inside
   * the same transaction, under the assignee's User row lock (§15).
   * Inactive: nobody may accept; the employee cannot act at all; a manager may
   * still record a decline on behalf (administrative resolution).
   */
  assigneeActive: boolean;
  decline?: { reasonCode: unknown; comment: unknown };
  /** Current warnings for this assignment (from detectConflicts) and recorded overrides. Required for acceptance. */
  warnings?: readonly SchedulingWarning[];
  overrides?: readonly OverrideRecord[];
};

export type ResponseDecision = {
  ok: true;
  from: ResponseStatus;
  to: "ACCEPTED" | "DECLINED";
  /** EMPLOYEE when the assignee responded; MANAGER_ON_BEHALF when a manager recorded a verbal answer. */
  source: ResponseSource;
  withdrawal: boolean;
  lateWithdrawal: boolean;
  lateAcceptance: boolean;
  decline: DeclineInput | null;
  coveredOverrideIds: string[];
  audit: "assignment.respond";
};

export function canTransitionResponse(ctx: ResponseContext): ResponseDecision | Denial {
  const { state } = ctx;
  // Only ACCEPTED / DECLINED can be requested. ACCEPTED -> PENDING happens only
  // through classifyScheduleChange (reconfirmation), never as a user action.
  if ((ctx.target as string) !== "ACCEPTED" && (ctx.target as string) !== "DECLINED") {
    return deny("INVALID_TARGET", "Only accepting or declining can be requested.");
  }
  if (state.kind !== "SCHEDULED") return deny("NOT_SCHEDULED", "Only scheduled assignments need a response.");
  if (!isValidCombination(state)) return deny("INVALID_STATE", "The assignment is in an invalid state.");
  if (state.status === "CANCELLED") return deny("CANCELLED", "The assignment has been cancelled.");
  if (state.response === "DECLINED") return deny("RESPONSE_FINAL", "A declined assignment cannot be changed. The manager can reassign the work.");
  if (state.response === ctx.target) return deny("NO_CHANGE", "This response has already been recorded.");
  if (typeof ctx.assigneeActive !== "boolean") return deny("ASSIGNEE_STATE_UNKNOWN", "The assignee's activity must be checked first.");
  if (!ctx.assigneeActive && (ctx.target === "ACCEPTED" || ctx.actor === "ASSIGNEE")) {
    return deny("ASSIGNEE_INACTIVE", "The employee is inactive. A manager can record a decline, cancel or reassign the work.");
  }
  if (ctx.shiftStatus !== "PLANNED") return deny("SHIFT_CANCELLED", "The shift has been cancelled.");
  const valid = validateSchedule(ctx.schedule);
  if (!valid.ok) return deny("INVALID_SCHEDULE", valid.error);
  const effective = valid.value.effective;
  const source: ResponseSource = ctx.actor === "ASSIGNEE" ? "EMPLOYEE" : "MANAGER_ON_BEHALF";
  const base = { ok: true as const, from: state.response, source, audit: "assignment.respond" as const };

  if (ctx.target === "ACCEPTED") {
    // Only PENDING can be accepted (ACCEPTED -> ACCEPTED is NO_CHANGE above).
    if (state.status !== "TODO") return deny("WORK_STARTED", "Only assignments that have not started can be accepted.");
    const timing = classifyAcceptance(ctx.now, effective);
    if (timing === "ENDED") return deny("ASSIGNMENT_ENDED", "The assignment has already ended.");
    if (!ctx.warnings) return deny("CONFLICTS_NOT_CHECKED", "Scheduling conflicts must be checked before accepting.");
    const evaluation = evaluateOverrides(ctx.warnings, ctx.overrides ?? []);
    const blocking = uncoveredGatingWarnings(evaluation);
    if (blocking.length > 0) {
      const stale = blocking.some((b) => b.staleOverrideIds.length > 0);
      return stale
        ? deny("OVERRIDE_STALE", "The schedule changed after the manager's decision. A new manager decision is required.")
        : deny("CONFLICT_REQUIRES_OVERRIDE", "This assignment conflicts with your schedule. A manager must review the conflict first.");
    }
    return {
      ...base,
      to: "ACCEPTED",
      withdrawal: false,
      lateWithdrawal: false,
      lateAcceptance: timing === "LATE",
      decline: null,
      coveredOverrideIds: evaluation.covered.filter((c) => c.warning.acceptanceGating).map((c) => c.overrideId),
    };
  }

  // target DECLINED
  if (state.status !== "TODO") return deny("WORK_STARTED", "Work has started. Ask the manager to cancel or reassign instead.");
  const decline = validateDeclineInput(ctx.decline?.reasonCode, ctx.decline?.comment);
  if (!decline.ok) return decline;
  if (state.response === "PENDING") {
    return { ...base, to: "DECLINED", withdrawal: false, lateWithdrawal: false, lateAcceptance: false, decline: decline.value, coveredOverrideIds: [] };
  }
  // ACCEPTED -> DECLINED is a withdrawal (D11).
  const withdrawal = classifyWithdrawal(ctx.now, effective.start);
  if (withdrawal === "NOT_ALLOWED_STARTED") {
    return deny("WITHDRAWAL_AFTER_START", "The assignment has started. Ask the manager to cancel or reassign instead.");
  }
  return {
    ...base,
    to: "DECLINED",
    withdrawal: true,
    lateWithdrawal: withdrawal === "LATE",
    lateAcceptance: false,
    decline: decline.value,
    coveredOverrideIds: [],
  };
}

// ---------------------------------------------------------------------------
// Progress axis (§6, N4, N9, N11)

export type ProgressContext = {
  state: LifecycleState;
  actor: LifecycleActor;
  to: ProgressStatus;
  /**
   * Whether the assignee is currently active (read in the transaction).
   * Inactive assignee: the employee cannot act; legacy keeps its existing
   * manager behaviour except reopening (N4); for scheduled work a manager may
   * only resolve it (complete with reason or cancel), never start or reset it.
   */
  assigneeActive: boolean;
  reason?: unknown;
};

export type ProgressAudit =
  | "assignment.status_change"
  | "assignment.cancel"
  | "assignment.manager_complete"
  | "assignment.progress_correction";

export type ProgressDecision = {
  ok: true;
  changed: boolean;
  from: ProgressStatus;
  to: ProgressStatus;
  reason: string | null;
  /** Reopening completed legacy work: the service must hold the assignee User lock (§7). */
  reopen: boolean;
  audit: ProgressAudit | null;
};

const LEGACY_STATUSES = ["TODO", "IN_PROGRESS", "DONE"] as const;

function needReason(ctx: ProgressContext): string | Denial {
  const reason = normalizeReason(ctx.reason);
  return reason ?? deny("REASON_REQUIRED", `A reason (1-${REASON_MAX_LENGTH} characters) is required for this change.`);
}

export function canTransitionProgress(ctx: ProgressContext): ProgressDecision | Denial {
  const { state, to } = ctx;
  const from = state.status;
  if (!isValidCombination(state)) return deny("INVALID_STATE", "The assignment is in an invalid state.");
  if (from === "CANCELLED") return deny("CANCELLED", "A cancelled assignment cannot be changed.");
  // Entered and left only through attendance recording, never by a progress update.
  if (from === "NOT_PERFORMED" || to === "NOT_PERFORMED") return deny("ATTENDANCE_ONLY", "Attendance decides this status; correct the attendance record.");
  if (from === to) return { ok: true, changed: false, from, to, reason: null, reopen: false, audit: null };
  const isManager = ctx.actor === "MANAGER";
  if (typeof ctx.assigneeActive !== "boolean") return deny("ASSIGNEE_STATE_UNKNOWN", "The assignee's activity must be checked first.");
  if (!ctx.assigneeActive && !isManager) return deny("ASSIGNEE_INACTIVE", "Inactive employees cannot change assignments.");
  if (!ctx.assigneeActive && state.kind === "SCHEDULED" && to !== "DONE" && to !== "CANCELLED") {
    return deny("ASSIGNEE_INACTIVE", "Work of an inactive employee can only be resolved (completed with a reason or cancelled).");
  }

  if (to === "CANCELLED") {
    if (!isManager) return deny("MANAGER_ONLY", "Only a manager can cancel an assignment.");
    if (from === "DONE") return deny("COMPLETED_LOCKED", "Completed work cannot be cancelled.");
    if (state.kind === "SCHEDULED" && state.response === "DECLINED") return deny("DECLINED_INACTIVE", "A declined assignment is already inactive.");
    const reason = needReason(ctx);
    if (typeof reason !== "string") return reason;
    return { ok: true, changed: true, from, to, reason, reopen: false, audit: "assignment.cancel" };
  }

  if (state.kind === "LEGACY") {
    if (!isOneOf(LEGACY_STATUSES, from) || !isOneOf(LEGACY_STATUSES, to)) return deny("INVALID_STATUS", "Unknown status.");
    if (!isAllowedTransition(from, to, { isManager })) return deny("TRANSITION_NOT_ALLOWED", "This status change is not allowed.");
    const reopen = from === "DONE";
    if (reopen && !ctx.assigneeActive) return deny("ASSIGNEE_INACTIVE", "Completed work of an inactive employee cannot be reopened.");
    return { ok: true, changed: true, from, to, reason: null, reopen, audit: "assignment.status_change" };
  }

  // Scheduled assignments
  if (from === "DONE") return deny("COMPLETED_LOCKED", "Completed scheduled work cannot be reopened.");
  if (state.response !== "ACCEPTED") return deny("NOT_ACCEPTED", "The assignment must be accepted before work can start.");
  if (from === "TODO" && to === "IN_PROGRESS") return { ok: true, changed: true, from, to, reason: null, reopen: false, audit: "assignment.status_change" };
  if (from === "IN_PROGRESS" && to === "DONE") return { ok: true, changed: true, from, to, reason: null, reopen: false, audit: "assignment.status_change" };
  if (from === "IN_PROGRESS" && to === "TODO") {
    // N11: explicit correction; the acceptance is kept.
    const reason = needReason(ctx);
    if (typeof reason !== "string") return reason;
    return { ok: true, changed: true, from, to, reason, reopen: false, audit: "assignment.progress_correction" };
  }
  if (from === "TODO" && to === "DONE") {
    // N9: manager completion without inventing hours or employee confirmation.
    if (!isManager) return deny("MANAGER_ONLY", "Only a manager can complete work that was never started.");
    const reason = needReason(ctx);
    if (typeof reason !== "string") return reason;
    return { ok: true, changed: true, from, to, reason, reopen: false, audit: "assignment.manager_complete" };
  }
  return deny("TRANSITION_NOT_ALLOWED", "This status change is not allowed.");
}

// ---------------------------------------------------------------------------
// Schedule changes (D10, D13, N1)

export type ScheduleChangeEffect =
  | "UNCHANGED" // nothing changed
  | "APPLY" // non-material change (effective interval unchanged): no reconfirmation
  | "KEEP_PENDING" // material change to a PENDING assignment: recheck conflicts
  | "RECONFIRM" // material change to a future ACCEPTED assignment: reset to PENDING
  | "ONGOING_END_ADJUST" // controlled end-only change of ongoing work: no reset
  | "BLOCKED_ONGOING"
  | "BLOCKED_COMPLETED"
  | "SKIP_TERMINAL"; // CANCELLED or DECLINED: history is left unchanged

export type ScheduleChangeDecision = {
  ok: true;
  effect: ScheduleChangeEffect;
  material: boolean;
  blocked: boolean;
  responseAfter: ResponseStatus;
  /** Conflicts, unavailability and overrides must be evaluated again. */
  recheckConflicts: boolean;
  oldEffective: Interval;
  newEffective: Interval;
};

export function classifyScheduleChange(args: {
  state: LifecycleState;
  previous: ScheduleInput;
  next: ScheduleInput;
  now: number;
  /** Set only by the dedicated "adjust end of ongoing assignment" operation. */
  allowOngoingEndAdjustment?: boolean;
}): ScheduleChangeDecision | Denial {
  const { state, previous, next, now } = args;
  if (state.kind !== "SCHEDULED") return deny("NOT_SCHEDULED", "Legacy assignments have no schedule.");
  if (!isValidCombination(state)) return deny("INVALID_STATE", "The assignment is in an invalid state.");
  const oldValid = validateSchedule(previous);
  if (!oldValid.ok) return deny("INVALID_SCHEDULE", oldValid.error);
  const newValid = validateSchedule(next);
  if (!newValid.ok) return deny("INVALID_SCHEDULE", newValid.error);
  const oldEffective = oldValid.value.effective;
  const newEffective = newValid.value.effective;
  const material = oldEffective.start !== newEffective.start || oldEffective.end !== newEffective.end;
  const anyChange =
    material ||
    previous.plannedStart !== next.plannedStart ||
    previous.plannedEnd !== next.plannedEnd ||
    previous.travelBeforeMinutes !== next.travelBeforeMinutes ||
    previous.travelAfterMinutes !== next.travelAfterMinutes;
  const result = (effect: ScheduleChangeEffect, responseAfter: ResponseStatus = state.response): ScheduleChangeDecision => ({
    ok: true,
    effect,
    material,
    blocked: effect === "BLOCKED_ONGOING" || effect === "BLOCKED_COMPLETED",
    responseAfter,
    recheckConflicts: material && (effect === "KEEP_PENDING" || effect === "RECONFIRM" || effect === "ONGOING_END_ADJUST"),
    oldEffective,
    newEffective,
  });

  if (state.status === "CANCELLED" || state.response === "DECLINED") return result("SKIP_TERMINAL");
  if (!anyChange) return result("UNCHANGED");
  if (state.status === "DONE" || state.status === "NOT_PERFORMED") return result("BLOCKED_COMPLETED");

  const ongoing = state.status === "IN_PROGRESS" || (state.response === "ACCEPTED" && now >= oldEffective.start);
  if (ongoing) {
    const endOnly =
      next.plannedStart === previous.plannedStart &&
      next.travelBeforeMinutes === previous.travelBeforeMinutes &&
      newEffective.end > now;
    return args.allowOngoingEndAdjustment && endOnly ? result("ONGOING_END_ADJUST") : result("BLOCKED_ONGOING");
  }
  if (!material) return result("APPLY");
  if (state.response === "ACCEPTED") return result("RECONFIRM", "PENDING");
  return result("KEEP_PENDING");
}

export type RescheduleItem = {
  assignmentId: string;
  state: LifecycleState;
  timing: AssignmentTiming;
  /** Current stored planned interval and travel. */
  current: ScheduleInput;
};

export type ReschedulePreview = {
  ok: true;
  blocked: boolean;
  items: Array<{ assignmentId: string; next: ScheduleInput; decision: ScheduleChangeDecision }>;
};

/**
 * Manager-facing preview of a shift time change (§10). Inherited and offset
 * timing are recalculated from the new shift interval; travel is preserved.
 * Nothing is applied when any item is blocked.
 */
export function planShiftReschedule(args: {
  newShift: Interval;
  items: readonly RescheduleItem[];
  now: number;
  allowOngoingEndAdjustment?: boolean;
}): ReschedulePreview | Denial {
  if (!isValidInterval(args.newShift)) return deny("INVALID_SHIFT", "Shift end must be after shift start.");
  const items: ReschedulePreview["items"] = [];
  for (const item of [...args.items].sort((a, b) => a.assignmentId.localeCompare(b.assignmentId))) {
    let next: ScheduleInput = item.current;
    if (item.state.status !== "CANCELLED" && item.state.response !== "DECLINED") {
      const planned = plannedFromShift(args.newShift, item.timing);
      if (!planned.ok) return deny("INVALID_TIMING", `Assignment ${item.assignmentId}: ${planned.error}`);
      next = { ...item.current, plannedStart: planned.value.start, plannedEnd: planned.value.end };
    }
    const decision = classifyScheduleChange({
      state: item.state,
      previous: item.current,
      next,
      now: args.now,
      allowOngoingEndAdjustment: args.allowOngoingEndAdjustment,
    });
    if (!decision.ok) return deny(decision.code, `Assignment ${item.assignmentId}: ${decision.message}`);
    items.push({ assignmentId: item.assignmentId, next, decision });
  }
  return { ok: true, blocked: items.some((i) => i.decision.blocked), items };
}

// ---------------------------------------------------------------------------
// Employee deactivation blockers (D9, N5)

export type BlockerCategory = "UNSCHEDULED_LEGACY" | "FUTURE" | "ONGOING" | "OVERDUE";

/**
 * Unresolved work blocks deactivation, regardless of time (future, ongoing or
 * overdue): legacy TODO/IN_PROGRESS and scheduled PENDING/ACCEPTED with
 * TODO/IN_PROGRESS. DECLINED, CANCELLED and DONE never block. Nothing is
 * cancelled or completed automatically.
 */
export function isDeactivationBlocker(state: LifecycleState): boolean {
  if (state.status !== "TODO" && state.status !== "IN_PROGRESS") return false;
  if (state.kind === "LEGACY") return state.response === "NOT_REQUIRED";
  return state.response === "PENDING" || state.response === "ACCEPTED";
}

/** Display label for a blocker; null when the assignment does not block. */
export function classifyBlocker(state: LifecycleState, schedule: ScheduleInput | null, now: number): BlockerCategory | null {
  if (!isDeactivationBlocker(state)) return null;
  if (state.kind === "LEGACY" || !schedule) return "UNSCHEDULED_LEGACY";
  const effective = effectiveInterval(schedule);
  if (now < effective.start) return state.status === "IN_PROGRESS" ? "ONGOING" : "FUTURE";
  if (now < effective.end) return "ONGOING";
  return "OVERDUE";
}

export function deactivationImpact(
  rows: ReadonlyArray<{ id: string; state: LifecycleState; schedule: ScheduleInput | null }>,
  now: number,
): { blocked: boolean; blockers: Array<{ id: string; category: BlockerCategory }> } {
  const blockers = rows
    .map((r) => ({ id: r.id, category: classifyBlocker(r.state, r.schedule, now) }))
    .filter((b): b is { id: string; category: BlockerCategory } => b.category !== null)
    .sort((a, b) => a.id.localeCompare(b.id));
  return { blocked: blockers.length > 0, blockers };
}
