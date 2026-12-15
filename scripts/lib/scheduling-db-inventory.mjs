// Expected database objects of the Stage 2 scheduling migration
// (prisma/sql/scheduling/002_scheduling_schema_and_security.sql).
//
// Single source of truth for:
//  - scripts/verify-scheduling-sql.mjs        (offline: SQL files vs this list)
//  - scripts/verify-db-scheduling.mjs         (read-only database verification)
//  - scripts/verify-db-scheduling-integrity.mjs (controlled write tests)
//
// Plain data, no side effects, no secrets.

/** Values that AssignmentStatus must have after migration 001. */
export const ASSIGNMENT_STATUS_BEFORE = ["TODO", "IN_PROGRESS", "DONE"];
export const ASSIGNMENT_STATUS_AFTER = ["TODO", "IN_PROGRESS", "DONE", "CANCELLED"];

/** New enum types created by migration 002 (label order matters). */
export const NEW_ENUMS = {
  AssignmentResponse: ["NOT_REQUIRED", "PENDING", "ACCEPTED", "DECLINED"],
  ResponseSource: ["EMPLOYEE", "MANAGER_ON_BEHALF"],
  DeclineReason: ["SCHEDULE_CONFLICT", "ILLNESS", "PERSONAL", "LACKS_SKILL", "TRAVEL", "OTHER"],
  ShiftKind: ["SETUP", "OPERATION", "DISMANTLE", "TRANSPORT", "OTHER"],
  ShiftStatus: ["PLANNED", "CANCELLED"],
  Complexity: ["LOW", "MEDIUM", "HIGH"],
  TimingMode: ["INHERIT", "OFFSET"],
  SchedulingWarning: [
    "OVERLAP",
    "UNAVAILABLE",
    "SPECIALIZATION_MISMATCH",
    "LONG_DURATION",
    "LONG_TRAVEL",
    "TRAVEL_DUPLICATES_TRANSPORT",
    "TRAVEL_COVER_INVALID",
  ],
  UnavailabilityReason: ["TIME_OFF", "SICK", "OTHER_WORK", "OTHER"],
};

/** Existing application tables. Their privileges and RLS must not change. */
export const EXISTING_TABLES = ["User", "AuthSession", "AuditEvent", "EmployeeProfile", "Assignment"];

/** New application tables (RLS on, no policies, no Data API privileges). */
export const NEW_TABLES = ["Shift", "ShiftRequirement", "SchedulingOverride", "EmployeeUnavailability"];

/** Existing Assignment columns before Stage 2 (must still exist, unchanged). */
export const ASSIGNMENT_EXISTING_COLUMNS = [
  "id",
  "title",
  "description",
  "status",
  "dueAt",
  "assigneeId",
  "createdById",
  "createdAt",
  "updatedAt",
];

// Column spec: [name, udt_name, nullable, defaultToken | null]
// defaultToken: substring the column default must contain; null = no default.
// timestamptz columns must have precision 3 (checked separately).
const c = (name, udt, nullable, dflt = null) => ({ name, udt, nullable, default: dflt });

export const NEW_COLUMNS = {
  Shift: [
    c("id", "text", false),
    c("title", "text", false),
    c("locationLabel", "text", true),
    c("kind", "ShiftKind", false, "'OPERATION'"),
    c("status", "ShiftStatus", false, "'PLANNED'"),
    c("startsAt", "timestamptz", false),
    c("endsAt", "timestamptz", false),
    c("complexity", "Complexity", false, "'MEDIUM'"),
    c("headcount", "int4", true),
    c("notes", "text", true),
    c("longDurationAckReason", "text", true),
    c("longDurationAckById", "text", true),
    c("longDurationAckAt", "timestamptz", true),
    c("longDurationAckStartsAt", "timestamptz", true),
    c("longDurationAckEndsAt", "timestamptz", true),
    c("cancelledAt", "timestamptz", true),
    c("cancelledById", "text", true),
    c("cancelReason", "text", true),
    c("version", "int4", false, "0"),
    c("createdById", "text", false),
    c("createdAt", "timestamp", false, "CURRENT_TIMESTAMP"),
    c("updatedAt", "timestamp", false),
  ],
  ShiftRequirement: [
    c("id", "text", false),
    c("shiftId", "text", false),
    c("specialization", "text", false),
    c("quantity", "int4", false),
  ],
  SchedulingOverride: [
    c("id", "text", false),
    c("assignmentId", "text", false),
    c("warningType", "SchedulingWarning", false),
    c("relatedAssignmentId", "text", true),
    c("relatedUnavailabilityId", "text", true),
    c("factsFingerprint", "text", false),
    c("reason", "text", false),
    c("createdById", "text", false),
    c("createdAt", "timestamp", false, "CURRENT_TIMESTAMP"),
  ],
  EmployeeUnavailability: [
    c("id", "text", false),
    c("userId", "text", false),
    c("startsAt", "timestamptz", false),
    c("endsAt", "timestamptz", false),
    c("reason", "UnavailabilityReason", false),
    c("note", "text", true),
    c("createdById", "text", false),
    c("createdAt", "timestamp", false, "CURRENT_TIMESTAMP"),
    c("updatedAt", "timestamp", false),
  ],
};

/** Columns added to the existing Assignment table (all nullable or with a constant default). */
export const ASSIGNMENT_NEW_COLUMNS = [
  c("shiftId", "text", true),
  c("timingMode", "TimingMode", false, "'INHERIT'"),
  c("startOffsetMinutes", "int4", false, "0"),
  c("endOffsetMinutes", "int4", false, "0"),
  c("plannedStartAt", "timestamptz", true),
  c("plannedEndAt", "timestamptz", true),
  c("travelBeforeMinutes", "int4", false, "0"),
  c("travelAfterMinutes", "int4", false, "0"),
  c("travelBeforeCoveredById", "text", true),
  c("travelAfterCoveredById", "text", true),
  c("dutySpecialization", "text", true),
  c("isTeamLead", "bool", false, "false"),
  c("responseStatus", "AssignmentResponse", false, "'NOT_REQUIRED'"),
  c("responseSource", "ResponseSource", true),
  c("respondedAt", "timestamptz", true),
  c("respondedById", "text", true),
  c("lateAcceptance", "bool", false, "false"),
  c("declineReasonCode", "DeclineReason", true),
  c("declineComment", "text", true),
  c("lateWithdrawal", "bool", false, "false"),
  c("cancelledAt", "timestamptz", true),
  c("cancelledById", "text", true),
  c("cancelReason", "text", true),
  c("replacesAssignmentId", "text", true),
  c("version", "int4", false, "0"),
];

/** CHECK constraints added by migration 002 (manually managed: Prisma cannot model them). */
export const CHECK_CONSTRAINTS = {
  Assignment: [
    "Assignment_schedule_kind_chk",
    "Assignment_planned_interval_chk",
    "Assignment_legacy_fields_chk",
    "Assignment_timing_chk",
    "Assignment_travel_chk",
    "Assignment_lifecycle_chk",
    "Assignment_response_meta_chk",
    "Assignment_response_actor_chk",
    "Assignment_decline_chk",
    "Assignment_flags_chk",
    "Assignment_cancellation_chk",
    "Assignment_cover_links_chk",
    "Assignment_replaces_chk",
    "Assignment_version_chk",
  ],
  Shift: [
    "Shift_interval_chk",
    "Shift_title_chk",
    "Shift_headcount_chk",
    "Shift_version_chk",
    "Shift_cancellation_chk",
    "Shift_long_duration_ack_chk",
  ],
  ShiftRequirement: ["ShiftRequirement_quantity_chk", "ShiftRequirement_code_chk"],
  SchedulingOverride: ["SchedulingOverride_text_chk", "SchedulingOverride_related_chk"],
  EmployeeUnavailability: ["EmployeeUnavailability_interval_chk", "EmployeeUnavailability_note_chk"],
};

/**
 * Foreign keys added by migration 002 (Prisma-managed). All ON DELETE RESTRICT
 * ON UPDATE RESTRICT (M8). [table, name, columns, referencedTable, referencedColumns]
 */
export const FOREIGN_KEYS = [
  ["Shift", "Shift_createdById_fkey", ["createdById"], "User", ["id"]],
  ["Shift", "Shift_cancelledById_fkey", ["cancelledById"], "User", ["id"]],
  ["Shift", "Shift_longDurationAckById_fkey", ["longDurationAckById"], "User", ["id"]],
  ["ShiftRequirement", "ShiftRequirement_shiftId_fkey", ["shiftId"], "Shift", ["id"]],
  ["Assignment", "Assignment_shiftId_fkey", ["shiftId"], "Shift", ["id"]],
  [
    "Assignment",
    "Assignment_shiftId_dutySpecialization_fkey",
    ["shiftId", "dutySpecialization"],
    "ShiftRequirement",
    ["shiftId", "specialization"],
  ],
  ["Assignment", "Assignment_respondedById_fkey", ["respondedById"], "User", ["id"]],
  ["Assignment", "Assignment_cancelledById_fkey", ["cancelledById"], "User", ["id"]],
  ["Assignment", "Assignment_replacesAssignmentId_fkey", ["replacesAssignmentId"], "Assignment", ["id"]],
  [
    "Assignment",
    "Assignment_travelBeforeCoveredById_assigneeId_fkey",
    ["travelBeforeCoveredById", "assigneeId"],
    "Assignment",
    ["id", "assigneeId"],
  ],
  [
    "Assignment",
    "Assignment_travelAfterCoveredById_assigneeId_fkey",
    ["travelAfterCoveredById", "assigneeId"],
    "Assignment",
    ["id", "assigneeId"],
  ],
  ["SchedulingOverride", "SchedulingOverride_assignmentId_fkey", ["assignmentId"], "Assignment", ["id"]],
  ["SchedulingOverride", "SchedulingOverride_relatedAssignmentId_fkey", ["relatedAssignmentId"], "Assignment", ["id"]],
  [
    "SchedulingOverride",
    "SchedulingOverride_relatedUnavailabilityId_fkey",
    ["relatedUnavailabilityId"],
    "EmployeeUnavailability",
    ["id"],
  ],
  ["SchedulingOverride", "SchedulingOverride_createdById_fkey", ["createdById"], "User", ["id"]],
  ["EmployeeUnavailability", "EmployeeUnavailability_userId_fkey", ["userId"], "User", ["id"]],
  ["EmployeeUnavailability", "EmployeeUnavailability_createdById_fkey", ["createdById"], "User", ["id"]],
];

/**
 * Indexes added by migration 002. kind: "index" | "unique" | "partial-unique".
 * Partial unique indexes are manually managed (Prisma cannot model them).
 */
export const INDEXES = [
  { table: "Shift", name: "Shift_startsAt_idx", kind: "index" },
  { table: "ShiftRequirement", name: "ShiftRequirement_shiftId_specialization_key", kind: "unique" },
  { table: "SchedulingOverride", name: "SchedulingOverride_assignmentId_idx", kind: "index" },
  { table: "EmployeeUnavailability", name: "EmployeeUnavailability_userId_startsAt_idx", kind: "index" },
  { table: "Assignment", name: "Assignment_replacesAssignmentId_key", kind: "unique" },
  { table: "Assignment", name: "Assignment_id_assigneeId_key", kind: "unique" },
  { table: "Assignment", name: "Assignment_assigneeId_plannedStartAt_idx", kind: "index" },
  { table: "Assignment", name: "Assignment_shiftId_idx", kind: "index" },
  { table: "Assignment", name: "Assignment_responseStatus_plannedStartAt_idx", kind: "index" },
  { table: "Assignment", name: "Assignment_travelBeforeCoveredById_idx", kind: "index" },
  { table: "Assignment", name: "Assignment_travelAfterCoveredById_idx", kind: "index" },
  {
    table: "Assignment",
    name: "Assignment_active_shift_assignee",
    kind: "partial-unique",
    predicateIncludes: ["CANCELLED", "PENDING", "ACCEPTED"],
  },
  {
    table: "Assignment",
    name: "Assignment_active_team_lead",
    kind: "partial-unique",
    predicateIncludes: ["isTeamLead", "CANCELLED", "PENDING", "ACCEPTED"],
  },
];

/** Table privileges checked for the Data API roles and service_role (M2). */
export const TABLE_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
/** PostgreSQL 17+ only. */
export const TABLE_PRIVILEGES_PG17 = ["MAINTAIN"];
/** Roles that must hold no privilege on the new tables. */
export const DENIED_ROLES = ["anon", "authenticated", "service_role"];

/** Owner of every application table and the only role allowed to run the migrations. */
export const MIGRATION_ROLE = "postgres";

/** Supported scheduling range (business time Asia/Tashkent, UTC+5), half-open. */
export const SUPPORTED_RANGE = {
  start: "2000-01-01 00:00:00+05",
  end: "2100-01-01 00:00:00+05",
};

/** Technical limits (not business rules), design §9.2. */
export const TECHNICAL_MAX_TRAVEL_MINUTES = 43200;
export const TECHNICAL_MAX_OFFSET_MINUTES = 43200;
/** Approved maximum length of reasons and decline comments (M5). */
export const MAX_REASON_LENGTH = 500;

/** Migration files, in execution order. */
export const MIGRATION_FILES = [
  "001_assignment_status_cancelled.sql",
  "002_scheduling_schema_and_security.sql",
  "003_verify_scheduling.sql",
];
export const ROLLBACK_FILES = ["rollback/002_compensate_scheduling_schema.sql"];
