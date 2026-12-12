// Expected database objects of the Attendance migrations (004 and 005 in
// prisma/sql/scheduling). Used by verify-scheduling-sql.mjs (files),
// verify-db-scheduling.mjs (database) and rehearse-attendance.mjs.
//
// Plain data, no side effects, no secrets.

export const STATUS_AFTER_004 = ["TODO", "IN_PROGRESS", "DONE", "CANCELLED", "NOT_PERFORMED"];

export const ATTENDANCE_ENUMS = {
  AttendanceOutcome: ["FULL_ATTENDANCE", "PARTIAL_ATTENDANCE", "NO_SHOW", "EXCUSED_ABSENCE"],
  AttendanceSource: ["MANAGER_RECORDED", "EMPLOYEE_REPORT_APPROVED", "EMPLOYEE_REPORT_CORRECTED"],
  AttendanceCorrectionReason: ["DATA_ENTRY_ERROR", "LATE_INFORMATION", "TIMESHEET_RECONCILIATION", "EMPLOYEE_CLARIFICATION", "OTHER"],
  WorkReportStatus: ["SUBMITTED", "RETURNED", "SUPERSEDED", "APPROVED", "CORRECTED"],
  WorkReportReturnReason: ["TIMES_UNCLEAR", "MISSING_BREAKS", "TRAVEL_UNCLEAR", "OTHER"],
};

export const ATTENDANCE_TABLES = ["WorkReport", "AttendanceRecord", "AttendanceRevision"];
export const ASSIGNMENT_ADDED_COLUMN = "withdrawal";

export const ATTENDANCE_CHECKS = {
  Assignment: ["Assignment_lifecycle_chk", "Assignment_withdrawal_chk"],
  WorkReport: ["WorkReport_version_chk", "WorkReport_interval_chk", "WorkReport_minutes_chk", "WorkReport_text_chk", "WorkReport_review_chk", "WorkReport_return_chk"],
  AttendanceRecord: ["AttendanceRecord_outcome_chk", "AttendanceRecord_minutes_chk", "AttendanceRecord_source_chk"],
  AttendanceRevision: ["AttendanceRevision_revision_chk", "AttendanceRevision_reason_chk", "AttendanceRevision_snapshot_chk"],
};

export const ATTENDANCE_FOREIGN_KEYS = [
  ["WorkReport", "WorkReport_assignmentId_fkey"],
  ["WorkReport", "WorkReport_submittedById_fkey"],
  ["WorkReport", "WorkReport_reviewedById_fkey"],
  ["AttendanceRecord", "AttendanceRecord_assignmentId_fkey"],
  ["AttendanceRecord", "AttendanceRecord_sourceReportId_assignmentId_fkey"],
  ["AttendanceRecord", "AttendanceRecord_confirmedById_fkey"],
  ["AttendanceRecord", "AttendanceRecord_createdById_fkey"],
  ["AttendanceRevision", "AttendanceRevision_attendanceRecordId_fkey"],
  ["AttendanceRevision", "AttendanceRevision_actorId_fkey"],
];

export const ATTENDANCE_INDEXES = [
  ["WorkReport", "WorkReport_status_submittedAt_idx"],
  ["WorkReport", "WorkReport_submittedById_idx"],
  ["WorkReport", "WorkReport_reviewedById_idx"],
  ["WorkReport", "WorkReport_assignmentId_version_key"],
  ["WorkReport", "WorkReport_id_assignmentId_key"],
  ["WorkReport", "WorkReport_one_submitted"],
  ["AttendanceRecord", "AttendanceRecord_assignmentId_key"],
  ["AttendanceRecord", "AttendanceRecord_actualStartAt_idx"],
  ["AttendanceRecord", "AttendanceRecord_sourceReportId_assignmentId_idx"],
  ["AttendanceRecord", "AttendanceRecord_confirmedById_idx"],
  ["AttendanceRecord", "AttendanceRecord_createdById_idx"],
  ["AttendanceRevision", "AttendanceRevision_actorId_idx"],
  ["AttendanceRevision", "AttendanceRevision_attendanceRecordId_revision_key"],
];

export const ATTENDANCE_MIGRATION_FILES = [
  "004_assignment_status_not_performed.sql",
  "005_attendance_schema_and_security.sql",
  "006_verify_attendance.sql",
];
export const ATTENDANCE_ROLLBACK_FILE = "rollback/005_compensate_attendance.sql";
