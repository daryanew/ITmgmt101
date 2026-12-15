// Domain values for Phase 2/3 scheduling (design: docs/SCHEDULING_DESIGN.md).
//
// These are local string-literal types so the pure scheduling logic can be
// built and tested before the database schema exists (Stage 1). Every literal
// is spelled exactly like the enum value proposed for prisma/schema.prisma, so
// the Prisma-generated enums can replace these types later without changes.
//
// NOTE: SCHEDULING_PROGRESS_STATUSES includes CANCELLED. It is deliberately
// separate from `assignmentStatuses` in src/lib/operations-types.ts, which the
// existing production API still uses with exactly TODO / IN_PROGRESS / DONE.

export const SCHEDULING_PROGRESS_STATUSES = ["TODO", "IN_PROGRESS", "DONE", "CANCELLED", "NOT_PERFORMED"] as const;
export type ProgressStatus = (typeof SCHEDULING_PROGRESS_STATUSES)[number];

/** Statuses of an assignment that gives up its place and the Team Lead slot. Its planned history is kept. */
export const RELEASED_PROGRESS_STATUSES = ["CANCELLED", "NOT_PERFORMED"] as const;
export const releasesPlace = (status: string): boolean => (RELEASED_PROGRESS_STATUSES as readonly string[]).includes(status);

export const RESPONSE_STATUSES = ["NOT_REQUIRED", "PENDING", "ACCEPTED", "DECLINED"] as const;
export type ResponseStatus = (typeof RESPONSE_STATUSES)[number];

/** Responses that make an assignment count as active staffing / workload. */
export const ACTIVE_RESPONSES: readonly ResponseStatus[] = ["PENDING", "ACCEPTED"];

export const RESPONSE_SOURCES = ["EMPLOYEE", "MANAGER_ON_BEHALF"] as const;
export type ResponseSource = (typeof RESPONSE_SOURCES)[number];

export const DECLINE_REASONS = ["SCHEDULE_CONFLICT", "ILLNESS", "PERSONAL", "LACKS_SKILL", "TRAVEL", "OTHER"] as const;
export type DeclineReason = (typeof DECLINE_REASONS)[number];

export const COMPLEXITY_LEVELS = ["LOW", "MEDIUM", "HIGH"] as const;
export type Complexity = (typeof COMPLEXITY_LEVELS)[number];

/** Descriptive operational definitions (D7). Never used as weights or as a performance score. */
export const COMPLEXITY_DEFINITIONS: Readonly<Record<Complexity, string>> = {
  LOW: "Routine work in a single discipline with standard equipment, a familiar venue and no unusual time pressure.",
  MEDIUM: "Coordination across several disciplines, a larger equipment volume, or moderate time pressure.",
  HIGH: "Large or complex rigs, work at height or with heavy loads, tight turnaround, outdoor or overnight work, or live broadcast.",
};

export const SHIFT_KINDS = ["SETUP", "OPERATION", "DISMANTLE", "TRANSPORT", "OTHER"] as const;
export type ShiftKind = (typeof SHIFT_KINDS)[number];

export const SHIFT_STATUSES = ["PLANNED", "CANCELLED"] as const;
export type ShiftStatus = (typeof SHIFT_STATUSES)[number];

/** INHERIT = shift start/end; OFFSET = shift start/end plus relative minute offsets (N1). */
export const TIMING_MODES = ["INHERIT", "OFFSET"] as const;
export type TimingMode = (typeof TIMING_MODES)[number];

export const SCHEDULING_WARNINGS = [
  "OVERLAP",
  "UNAVAILABLE",
  "SPECIALIZATION_MISMATCH",
  "LONG_DURATION",
  "LONG_TRAVEL",
  "TRAVEL_DUPLICATES_TRANSPORT",
  "TRAVEL_COVER_INVALID",
] as const;
export type SchedulingWarningType = (typeof SCHEDULING_WARNINGS)[number];

export const UNAVAILABILITY_REASONS = ["TIME_OFF", "SICK", "OTHER_WORK", "OTHER"] as const;
export type UnavailabilityReason = (typeof UNAVAILABILITY_REASONS)[number];

export const ATTENDANCE_OUTCOMES = ["FULL_ATTENDANCE", "PARTIAL_ATTENDANCE", "NO_SHOW", "EXCUSED_ABSENCE"] as const;
export type AttendanceOutcomeCode = (typeof ATTENDANCE_OUTCOMES)[number];
export const ATTENDANCE_SOURCES = ["MANAGER_RECORDED", "EMPLOYEE_REPORT_APPROVED", "EMPLOYEE_REPORT_CORRECTED"] as const;
export type AttendanceSourceCode = (typeof ATTENDANCE_SOURCES)[number];
export const CORRECTION_REASONS = ["DATA_ENTRY_ERROR", "LATE_INFORMATION", "TIMESHEET_RECONCILIATION", "EMPLOYEE_CLARIFICATION", "OTHER"] as const;
export type CorrectionReasonCode = (typeof CORRECTION_REASONS)[number];
export const WORK_REPORT_RETURN_REASONS = ["TIMES_UNCLEAR", "MISSING_BREAKS", "TRAVEL_UNCLEAR", "OTHER"] as const;
export type ReturnReasonCode = (typeof WORK_REPORT_RETURN_REASONS)[number];
/** A full or partial attendance closes the work as done; the others as not performed. */
export const attended = (outcome: AttendanceOutcomeCode): boolean => outcome === "FULL_ATTENDANCE" || outcome === "PARTIAL_ATTENDANCE";

/** LEGACY = existing task without a shift; SCHEDULED = assignment to a shift. */
export type AssignmentKind = "LEGACY" | "SCHEDULED";

/** Who performs a lifecycle action. Specialization and Team Lead never grant rights (D6). */
export type LifecycleActor = "ASSIGNEE" | "MANAGER";

export function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}
