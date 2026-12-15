-- =============================================================================
-- Attendance migration 005 - tables, integrity and security (ONE transaction)
-- =============================================================================
-- Target:   PERSONAL development database only. Never the shared team database,
--           never production.
-- Status:   PREPARED, NOT AUTHORIZED FOR EXECUTION. Needs SQL approval, a fresh
--           verified backup and the target guard (runbook section 13).
-- Requires: 004 committed.
--
-- Changes: 5 enum types, 3 new tables, one nullable Assignment column, a replaced
-- lifecycle CHECK and Team Lead index, constraints, indexes, foreign keys, RLS
-- and privilege revocations. No existing row is updated or deleted.
-- Locks: brief ACCESS EXCLUSIVE on "Assignment"; lock_timeout fails fast. Stop
-- the local dev server first. One-time script; on failure nothing is committed.
-- Compensation (only while nothing uses the new objects):
--   rollback/005_compensate_attendance.sql
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SET LOCAL search_path = public;
SET LOCAL TimeZone = 'UTC';

CREATE TEMP TABLE attendance_005_baseline (kind text NOT NULL, name text NOT NULL, value text) ON COMMIT DROP;

DO $pre$
DECLARE
  labels text[];
  t      text;
  n      bigint;
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'precondition failed: must run as postgres (current_user = %)', current_user;
  END IF;
  IF current_setting('transaction_read_only') = 'on' THEN
    RAISE EXCEPTION 'precondition failed: session is read-only';
  END IF;
  IF current_setting('server_version_num')::int < 150000 THEN
    RAISE EXCEPTION 'precondition failed: PostgreSQL 15+ expected (found %)', current_setting('server_version');
  END IF;
  IF current_schema() IS DISTINCT FROM 'public' THEN
    RAISE EXCEPTION 'precondition failed: current_schema() is %, expected public', current_schema();
  END IF;
  SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) INTO labels
  FROM pg_type ty JOIN pg_namespace ns ON ns.oid = ty.typnamespace JOIN pg_enum e ON e.enumtypid = ty.oid
  WHERE ns.nspname = 'public' AND ty.typname = 'AssignmentStatus';
  IF labels IS DISTINCT FROM ARRAY['TODO','IN_PROGRESS','DONE','CANCELLED','NOT_PERFORMED'] THEN
    RAISE EXCEPTION 'precondition failed: AssignmentStatus labels are % (run and commit 004 first)', labels;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_type ty JOIN pg_namespace ns ON ns.oid = ty.typnamespace
             WHERE ns.nspname = 'public' AND ty.typname = ANY (ARRAY['AttendanceOutcome','AttendanceSource','AttendanceCorrectionReason','WorkReportStatus','WorkReportReturnReason'])) THEN
    RAISE EXCEPTION 'precondition failed: attendance enum types already exist';
  END IF;
  FOREACH t IN ARRAY ARRAY['WorkReport','AttendanceRecord','AttendanceRevision'] LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      RAISE EXCEPTION 'precondition failed: relation public.% already exists', quote_ident(t);
    END IF;
  END LOOP;
  SELECT count(*) INTO n FROM pg_attribute
  WHERE attrelid = 'public."Assignment"'::regclass AND attnum > 0 AND NOT attisdropped;
  IF n <> 34 THEN
    RAISE EXCEPTION 'precondition failed: Assignment has % columns, expected 34 (002)', n;
  END IF;
  IF to_regclass('public."Assignment_active_team_lead"') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public."Assignment"'::regclass AND conname = 'Assignment_lifecycle_chk') THEN
    RAISE EXCEPTION 'precondition failed: the objects of 002 to be replaced are missing';
  END IF;

  -- Baseline of the existing tables: ACL, RLS, owner, constraints, row counts.
  FOREACH t IN ARRAY ARRAY['User','AuthSession','AuditEvent','EmployeeProfile','Assignment','Shift','ShiftRequirement','SchedulingOverride','EmployeeUnavailability'] LOOP
    INSERT INTO attendance_005_baseline
    SELECT 'table', t, concat_ws('|', coalesce(c.relacl::text, '<null>'), c.relrowsecurity::text,
                                 c.relforcerowsecurity::text, pg_get_userbyid(c.relowner))
    FROM pg_class c WHERE c.oid = to_regclass(format('public.%I', t));
    INSERT INTO attendance_005_baseline
    SELECT 'constraint', t || '.' || conname, pg_get_constraintdef(oid)
    FROM pg_constraint WHERE conrelid = to_regclass(format('public.%I', t)) AND conname <> 'Assignment_lifecycle_chk';
    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    INSERT INTO attendance_005_baseline VALUES ('rows', t, n::text);
  END LOOP;
END
$pre$;

-- ---------------------------------------------------------------------------
-- 1. Prisma-managed DDL (offline `prisma migrate diff`, without the ALTER TYPE
--    line, which is migration 004). Keep identical to the diff.
-- ---------------------------------------------------------------------------

-- CreateEnum
CREATE TYPE "AttendanceOutcome" AS ENUM ('FULL_ATTENDANCE', 'PARTIAL_ATTENDANCE', 'NO_SHOW', 'EXCUSED_ABSENCE');

-- CreateEnum
CREATE TYPE "AttendanceSource" AS ENUM ('MANAGER_RECORDED', 'EMPLOYEE_REPORT_APPROVED', 'EMPLOYEE_REPORT_CORRECTED');

-- CreateEnum
CREATE TYPE "AttendanceCorrectionReason" AS ENUM ('DATA_ENTRY_ERROR', 'LATE_INFORMATION', 'TIMESHEET_RECONCILIATION', 'EMPLOYEE_CLARIFICATION', 'OTHER');

-- CreateEnum
CREATE TYPE "WorkReportStatus" AS ENUM ('SUBMITTED', 'RETURNED', 'SUPERSEDED', 'APPROVED', 'CORRECTED');

-- CreateEnum
CREATE TYPE "WorkReportReturnReason" AS ENUM ('TIMES_UNCLEAR', 'MISSING_BREAKS', 'TRAVEL_UNCLEAR', 'OTHER');

-- AlterTable
ALTER TABLE "Assignment" ADD COLUMN     "withdrawal" BOOLEAN;

-- CreateTable
CREATE TABLE "WorkReport" (
    "id" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "submittedById" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "WorkReportStatus" NOT NULL DEFAULT 'SUBMITTED',
    "actualStartAt" TIMESTAMPTZ(3) NOT NULL,
    "actualEndAt" TIMESTAMPTZ(3) NOT NULL,
    "breakMinutes" INTEGER NOT NULL DEFAULT 0,
    "actualTravelBeforeMinutes" INTEGER NOT NULL DEFAULT 0,
    "actualTravelAfterMinutes" INTEGER NOT NULL DEFAULT 0,
    "reportedWorkingMinutes" INTEGER NOT NULL,
    "comment" TEXT,
    "submittedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMPTZ(3),
    "returnReasonCode" "WorkReportReturnReason",
    "returnComment" TEXT,

    CONSTRAINT "WorkReport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttendanceRecord" (
    "id" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "outcome" "AttendanceOutcome" NOT NULL,
    "source" "AttendanceSource" NOT NULL,
    "sourceReportId" TEXT,
    "actualStartAt" TIMESTAMPTZ(3),
    "actualEndAt" TIMESTAMPTZ(3),
    "breakMinutes" INTEGER NOT NULL DEFAULT 0,
    "actualTravelBeforeMinutes" INTEGER NOT NULL DEFAULT 0,
    "actualTravelAfterMinutes" INTEGER NOT NULL DEFAULT 0,
    "actualWorkingMinutes" INTEGER NOT NULL,
    "confirmedById" TEXT NOT NULL,
    "confirmedAt" TIMESTAMPTZ(3) NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AttendanceRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AttendanceRevision" (
    "id" TEXT NOT NULL,
    "attendanceRecordId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "correctionReason" "AttendanceCorrectionReason",
    "correctionComment" TEXT,
    "actorId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttendanceRevision_pkey" PRIMARY KEY ("id")
);

-- Security first: the new tables are locked down inside this same transaction.
ALTER TABLE public."WorkReport" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."AttendanceRecord" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."AttendanceRevision" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public."WorkReport" FROM anon, authenticated, service_role, PUBLIC;
REVOKE ALL ON TABLE public."AttendanceRecord" FROM anon, authenticated, service_role, PUBLIC;
REVOKE ALL ON TABLE public."AttendanceRevision" FROM anon, authenticated, service_role, PUBLIC;

-- CreateIndex
CREATE INDEX "WorkReport_status_submittedAt_idx" ON "WorkReport"("status", "submittedAt");

-- CreateIndex
CREATE INDEX "WorkReport_submittedById_idx" ON "WorkReport"("submittedById");

-- CreateIndex
CREATE INDEX "WorkReport_reviewedById_idx" ON "WorkReport"("reviewedById");

-- CreateIndex
CREATE UNIQUE INDEX "WorkReport_assignmentId_version_key" ON "WorkReport"("assignmentId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "WorkReport_id_assignmentId_key" ON "WorkReport"("id", "assignmentId");

-- CreateIndex
CREATE UNIQUE INDEX "AttendanceRecord_assignmentId_key" ON "AttendanceRecord"("assignmentId");

-- CreateIndex
CREATE INDEX "AttendanceRecord_actualStartAt_idx" ON "AttendanceRecord"("actualStartAt");

-- CreateIndex
CREATE INDEX "AttendanceRecord_sourceReportId_assignmentId_idx" ON "AttendanceRecord"("sourceReportId", "assignmentId");

-- CreateIndex
CREATE INDEX "AttendanceRecord_confirmedById_idx" ON "AttendanceRecord"("confirmedById");

-- CreateIndex
CREATE INDEX "AttendanceRecord_createdById_idx" ON "AttendanceRecord"("createdById");

-- CreateIndex
CREATE INDEX "AttendanceRevision_actorId_idx" ON "AttendanceRevision"("actorId");

-- CreateIndex
CREATE UNIQUE INDEX "AttendanceRevision_attendanceRecordId_revision_key" ON "AttendanceRevision"("attendanceRecordId", "revision");

-- AddForeignKey
ALTER TABLE "WorkReport" ADD CONSTRAINT "WorkReport_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "Assignment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "WorkReport" ADD CONSTRAINT "WorkReport_submittedById_fkey" FOREIGN KEY ("submittedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "WorkReport" ADD CONSTRAINT "WorkReport_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "Assignment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_sourceReportId_assignmentId_fkey" FOREIGN KEY ("sourceReportId", "assignmentId") REFERENCES "WorkReport"("id", "assignmentId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_confirmedById_fkey" FOREIGN KEY ("confirmedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AttendanceRecord" ADD CONSTRAINT "AttendanceRecord_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AttendanceRevision" ADD CONSTRAINT "AttendanceRevision_attendanceRecordId_fkey" FOREIGN KEY ("attendanceRecordId") REFERENCES "AttendanceRecord"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "AttendanceRevision" ADD CONSTRAINT "AttendanceRevision_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 2. Manually managed integrity (Prisma cannot model these). NULL-safe: every
--    rule uses IS [NOT] NULL, IS [NOT] DISTINCT FROM or equality of IS NULL.
--    Times are whole minutes, so the stored totals can be checked exactly.
-- ---------------------------------------------------------------------------

-- 2.1 Lifecycle: NOT_PERFORMED only for scheduled, accepted work. Only the first
--     branch differs from 002 (it forbids NOT_PERFORMED on legacy rows).
ALTER TABLE public."Assignment" DROP CONSTRAINT "Assignment_lifecycle_chk";
ALTER TABLE public."Assignment"
  ADD CONSTRAINT "Assignment_lifecycle_chk" CHECK (
    ("shiftId" IS NULL AND "responseStatus" = 'NOT_REQUIRED' AND status <> 'NOT_PERFORMED')
    OR ("shiftId" IS NOT NULL AND (
          ("responseStatus" = 'PENDING' AND status IN ('TODO', 'CANCELLED'))
       OR "responseStatus" = 'ACCEPTED'
       OR ("responseStatus" = 'DECLINED' AND status = 'TODO')))
  ),
  -- Unknown (NULL) stays possible for rows declined before this column existed;
  -- a late decline is a withdrawal and can never be stored as a first answer.
  ADD CONSTRAINT "Assignment_withdrawal_chk" CHECK (
    (withdrawal IS NULL OR "responseStatus" = 'DECLINED')
    AND (NOT "lateWithdrawal" OR withdrawal IS DISTINCT FROM false)
  );

-- 2.2 A NOT_PERFORMED row releases the Team Lead slot and keeps its own flag as
--     history. "Assignment_active_shift_assignee" is unchanged: the same person
--     still cannot be added to the same shift twice.
DROP INDEX public."Assignment_active_team_lead";
CREATE UNIQUE INDEX "Assignment_active_team_lead"
  ON public."Assignment" ("shiftId")
  WHERE "isTeamLead" AND status NOT IN ('CANCELLED', 'NOT_PERFORMED') AND "responseStatus" IN ('PENDING', 'ACCEPTED');

-- 2.3 At most one report awaiting review per assignment.
CREATE UNIQUE INDEX "WorkReport_one_submitted"
  ON public."WorkReport" ("assignmentId")
  WHERE status = 'SUBMITTED';

ALTER TABLE public."WorkReport"
  ADD CONSTRAINT "WorkReport_version_chk" CHECK (version >= 1),
  ADD CONSTRAINT "WorkReport_interval_chk" CHECK (
    "actualEndAt" > "actualStartAt"
    AND "actualStartAt" >= TIMESTAMPTZ '2000-01-01 00:00:00+05'
    AND "actualEndAt" <= TIMESTAMPTZ '2100-01-01 00:00:00+05'
    AND "actualEndAt" - "actualStartAt" <= INTERVAL '43200 minutes'
    AND mod(EXTRACT(EPOCH FROM ("actualStartAt" - TIMESTAMPTZ '2000-01-01 00:00:00+05')), 60) = 0
    AND mod(EXTRACT(EPOCH FROM ("actualEndAt" - TIMESTAMPTZ '2000-01-01 00:00:00+05')), 60) = 0
  ),
  ADD CONSTRAINT "WorkReport_minutes_chk" CHECK (
    "breakMinutes" BETWEEN 0 AND 43200
    AND "actualTravelBeforeMinutes" BETWEEN 0 AND 43200
    AND "actualTravelAfterMinutes" BETWEEN 0 AND 43200
    AND "breakMinutes" * INTERVAL '1 minute' < "actualEndAt" - "actualStartAt"
    AND "reportedWorkingMinutes" = (EXTRACT(EPOCH FROM ("actualEndAt" - "actualStartAt")) / 60)::integer
        - "breakMinutes" + "actualTravelBeforeMinutes" + "actualTravelAfterMinutes"
  ),
  ADD CONSTRAINT "WorkReport_text_chk" CHECK (
    (comment IS NULL OR (comment ~ '[^[:space:]]' AND char_length(comment) <= 500))
    AND ("returnComment" IS NULL OR ("returnComment" ~ '[^[:space:]]' AND char_length("returnComment") <= 500))
  ),
  -- Reviewer and time exactly for a reviewed report. A returned report keeps
  -- them, with its return reason, after a resubmission supersedes it.
  ADD CONSTRAINT "WorkReport_review_chk" CHECK (
    ("reviewedAt" IS NOT NULL) = (status IN ('RETURNED', 'APPROVED', 'CORRECTED')
      OR (status = 'SUPERSEDED' AND "returnReasonCode" IS NOT NULL))
    AND ("reviewedAt" IS NULL) = ("reviewedById" IS NULL)
  ),
  ADD CONSTRAINT "WorkReport_return_chk" CHECK (
    (status <> 'RETURNED' OR "returnReasonCode" IS NOT NULL)
    AND ("returnReasonCode" IS NULL OR status IN ('RETURNED', 'SUPERSEDED'))
    AND ("returnComment" IS NULL OR "returnReasonCode" IS NOT NULL)
    AND ("returnReasonCode" IS DISTINCT FROM 'OTHER' OR "returnComment" IS NOT NULL)
  );

ALTER TABLE public."AttendanceRecord"
  -- Attended: both times and a positive total. Did not attend: no times, zero.
  ADD CONSTRAINT "AttendanceRecord_outcome_chk" CHECK (
    (outcome IN ('FULL_ATTENDANCE', 'PARTIAL_ATTENDANCE')
      AND "actualStartAt" IS NOT NULL AND "actualEndAt" IS NOT NULL
      AND "actualEndAt" > "actualStartAt"
      AND "actualStartAt" >= TIMESTAMPTZ '2000-01-01 00:00:00+05'
      AND "actualEndAt" <= TIMESTAMPTZ '2100-01-01 00:00:00+05'
      AND "actualEndAt" - "actualStartAt" <= INTERVAL '43200 minutes'
      AND mod(EXTRACT(EPOCH FROM ("actualStartAt" - TIMESTAMPTZ '2000-01-01 00:00:00+05')), 60) = 0
      AND mod(EXTRACT(EPOCH FROM ("actualEndAt" - TIMESTAMPTZ '2000-01-01 00:00:00+05')), 60) = 0
      AND "breakMinutes" * INTERVAL '1 minute' < "actualEndAt" - "actualStartAt"
      AND "actualWorkingMinutes" > 0
      AND "actualWorkingMinutes" = (EXTRACT(EPOCH FROM ("actualEndAt" - "actualStartAt")) / 60)::integer
          - "breakMinutes" + "actualTravelBeforeMinutes" + "actualTravelAfterMinutes")
    OR (outcome IN ('NO_SHOW', 'EXCUSED_ABSENCE')
      AND "actualStartAt" IS NULL AND "actualEndAt" IS NULL
      AND "breakMinutes" = 0 AND "actualTravelBeforeMinutes" = 0 AND "actualTravelAfterMinutes" = 0
      AND "actualWorkingMinutes" = 0)
  ),
  ADD CONSTRAINT "AttendanceRecord_minutes_chk" CHECK (
    "breakMinutes" BETWEEN 0 AND 43200
    AND "actualTravelBeforeMinutes" BETWEEN 0 AND 43200
    AND "actualTravelAfterMinutes" BETWEEN 0 AND 43200
    AND version >= 0
  ),
  -- A source report exactly when the values came from a report.
  ADD CONSTRAINT "AttendanceRecord_source_chk" CHECK (
    (source = 'MANAGER_RECORDED') = ("sourceReportId" IS NULL)
  );

ALTER TABLE public."AttendanceRevision"
  ADD CONSTRAINT "AttendanceRevision_revision_chk" CHECK (
    revision >= 1 AND (revision = 1 OR "correctionReason" IS NOT NULL)
  ),
  ADD CONSTRAINT "AttendanceRevision_reason_chk" CHECK (
    ("correctionComment" IS NULL OR ("correctionReason" IS NOT NULL
        AND "correctionComment" ~ '[^[:space:]]' AND char_length("correctionComment") <= 500))
    AND ("correctionReason" IS DISTINCT FROM 'OTHER' OR "correctionComment" IS NOT NULL)
  ),
  ADD CONSTRAINT "AttendanceRevision_snapshot_chk" CHECK (jsonb_typeof(snapshot) = 'object');

-- ---------------------------------------------------------------------------
-- 3. Mandatory postconditions. Any failure aborts the whole transaction.
-- ---------------------------------------------------------------------------
DO $post$
DECLARE
  t       text;
  r       text;
  p       text;
  item    text;
  n       bigint;
  rel     regclass;
  missing text[] := ARRAY[]::text[];
  privs   text[] := ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'];
BEGIN
  IF current_setting('server_version_num')::int >= 170000 THEN
    privs := array_append(privs, 'MAINTAIN');
  END IF;

  FOREACH t IN ARRAY ARRAY['WorkReport','AttendanceRecord','AttendanceRevision'] LOOP
    rel := to_regclass(format('public.%I', t));
    IF rel IS NULL THEN
      RAISE EXCEPTION 'postcondition failed: table public.% missing', quote_ident(t);
    END IF;
    IF NOT (SELECT relrowsecurity AND NOT relforcerowsecurity AND pg_get_userbyid(relowner) = 'postgres' FROM pg_class WHERE oid = rel) THEN
      RAISE EXCEPTION 'postcondition failed: RLS or owner of % is wrong', rel;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = rel) THEN
      RAISE EXCEPTION 'postcondition failed: unexpected RLS policy on %', rel;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = rel AND a.grantee = 0) THEN
      RAISE EXCEPTION 'postcondition failed: PUBLIC holds a privilege on %', rel;
    END IF;
    FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
        RAISE EXCEPTION 'postcondition failed: expected Supabase role % not found', r;
      END IF;
      FOREACH p IN ARRAY privs LOOP
        IF has_table_privilege(r, rel, p) THEN
          RAISE EXCEPTION 'postcondition failed: role % has % on %', r, p, rel;
        END IF;
      END LOOP;
      IF has_any_column_privilege(r, rel, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        RAISE EXCEPTION 'postcondition failed: role % has a column privilege on %', r, rel;
      END IF;
    END LOOP;
  END LOOP;

  FOREACH item IN ARRAY ARRAY['Assignment.Assignment_lifecycle_chk','Assignment.Assignment_withdrawal_chk','WorkReport.WorkReport_version_chk','WorkReport.WorkReport_interval_chk','WorkReport.WorkReport_minutes_chk','WorkReport.WorkReport_text_chk','WorkReport.WorkReport_review_chk','WorkReport.WorkReport_return_chk','AttendanceRecord.AttendanceRecord_outcome_chk','AttendanceRecord.AttendanceRecord_minutes_chk','AttendanceRecord.AttendanceRecord_source_chk','AttendanceRevision.AttendanceRevision_revision_chk','AttendanceRevision.AttendanceRevision_reason_chk','AttendanceRevision.AttendanceRevision_snapshot_chk'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = to_regclass(format('public.%I', split_part(item, '.', 1)))
                     AND conname = split_part(item, '.', 2) AND contype = 'c' AND convalidated) THEN
      missing := array_append(missing, item);
    END IF;
  END LOOP;
  FOREACH item IN ARRAY ARRAY['WorkReport.WorkReport_assignmentId_fkey','WorkReport.WorkReport_submittedById_fkey','WorkReport.WorkReport_reviewedById_fkey','AttendanceRecord.AttendanceRecord_assignmentId_fkey','AttendanceRecord.AttendanceRecord_sourceReportId_assignmentId_fkey','AttendanceRecord.AttendanceRecord_confirmedById_fkey','AttendanceRecord.AttendanceRecord_createdById_fkey','AttendanceRevision.AttendanceRevision_attendanceRecordId_fkey','AttendanceRevision.AttendanceRevision_actorId_fkey'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = to_regclass(format('public.%I', split_part(item, '.', 1)))
                     AND conname = split_part(item, '.', 2) AND contype = 'f'
                     AND confdeltype = 'r' AND confupdtype = 'r' AND convalidated) THEN
      missing := array_append(missing, item);
    END IF;
  END LOOP;
  FOREACH item IN ARRAY ARRAY['WorkReport_status_submittedAt_idx','WorkReport_submittedById_idx','WorkReport_reviewedById_idx','WorkReport_assignmentId_version_key','WorkReport_id_assignmentId_key','AttendanceRecord_assignmentId_key','AttendanceRecord_actualStartAt_idx','AttendanceRecord_sourceReportId_assignmentId_idx','AttendanceRecord_confirmedById_idx','AttendanceRecord_createdById_idx','AttendanceRevision_actorId_idx','AttendanceRevision_attendanceRecordId_revision_key','WorkReport_one_submitted','Assignment_active_team_lead','Assignment_active_shift_assignee'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass(format('public.%I', item)) AND indisvalid) THEN
      missing := array_append(missing, item);
    END IF;
  END LOOP;
  IF cardinality(missing) > 0 THEN
    RAISE EXCEPTION 'postcondition failed: missing or wrong: %', missing;
  END IF;
  IF position('NOT_PERFORMED' IN pg_get_indexdef('public."Assignment_active_team_lead"'::regclass)) = 0 THEN
    RAISE EXCEPTION 'postcondition failed: the Team Lead index does not release NOT_PERFORMED rows';
  END IF;

  SELECT count(*) INTO n FROM pg_attribute
  WHERE attrelid = 'public."Assignment"'::regclass AND attnum > 0 AND NOT attisdropped;
  IF n <> 35 THEN
    RAISE EXCEPTION 'postcondition failed: Assignment has % columns, expected 35', n;
  END IF;
  SELECT count(*) INTO n FROM public."Assignment" WHERE withdrawal IS NOT NULL OR status = 'NOT_PERFORMED';
  IF n <> 0 THEN
    RAISE EXCEPTION 'postcondition failed: % existing assignments were classified or closed', n;
  END IF;

  -- Existing tables unchanged apart from the replaced lifecycle constraint.
  FOREACH t IN ARRAY ARRAY['User','AuthSession','AuditEvent','EmployeeProfile','Assignment','Shift','ShiftRequirement','SchedulingOverride','EmployeeUnavailability'] LOOP
    IF (SELECT value FROM attendance_005_baseline WHERE kind = 'table' AND name = t) IS DISTINCT FROM (
        SELECT concat_ws('|', coalesce(c.relacl::text, '<null>'), c.relrowsecurity::text,
                         c.relforcerowsecurity::text, pg_get_userbyid(c.relowner))
        FROM pg_class c WHERE c.oid = to_regclass(format('public.%I', t))) THEN
      RAISE EXCEPTION 'postcondition failed: privileges, RLS or owner of existing table % changed', t;
    END IF;
    IF EXISTS (SELECT 1 FROM attendance_005_baseline b
               WHERE b.kind = 'constraint' AND split_part(b.name, '.', 1) = t
                 AND b.value IS DISTINCT FROM (
                   SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
                   WHERE c.conrelid = to_regclass(format('public.%I', t)) AND c.conname = substr(b.name, length(t) + 2))) THEN
      RAISE EXCEPTION 'postcondition failed: an existing constraint of % changed or disappeared', t;
    END IF;
    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    IF (SELECT value FROM attendance_005_baseline WHERE kind = 'rows' AND name = t) IS DISTINCT FROM n::text THEN
      RAISE EXCEPTION 'postcondition failed: row count of % changed', t;
    END IF;
  END LOOP;
END
$post$;

COMMIT;
