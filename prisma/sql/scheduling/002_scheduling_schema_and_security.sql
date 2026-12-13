-- =============================================================================
-- Scheduling migration 002 — schema, integrity and security (ONE atomic transaction)
-- =============================================================================
-- Target:   PERSONAL development database only (Supabase project iosis-employee-dev).
--           Never the shared team database, never production.
-- Status:   PREPARED, NOT AUTHORIZED FOR EXECUTION. Running it requires the
--           Stage 2C approval, a verified backup and the target guard.
-- Run with: node --env-file=.env scripts/db-scheduling-run.mjs --expect-ref <ref>
--             --file 002_scheduling_schema_and_security.sql --execute
--           (see docs/operations/SCHEDULING_DATABASE_RUNBOOK.md)
-- Requires: 001_assignment_status_cancelled.sql committed first.
--
-- What it does (approved decisions D1-D15, N1-N11, R1-R5, M1-M10):
--   1. 9 new enum types, 4 new tables, 25 additive Assignment columns, indexes and
--      foreign keys. This part is the reviewed output of an offline
--      `prisma migrate diff` (schema file -> schema file) and must stay identical to
--      it (checked by scripts/verify-scheduling-sql.mjs).
--   2. Manually managed objects Prisma cannot model: CHECK constraints and partial
--      unique indexes.
--   3. Security (M2): RLS enabled on the 4 new tables, no policies, and every table
--      privilege revoked from anon, authenticated, service_role and PUBLIC.
--   4. Mandatory postconditions. Any failure raises an exception, which aborts the
--      whole transaction: the new tables are never committed without RLS and the
--      privilege revocations (M10, no exposure window).
--
-- Existing data: no UPDATE, DELETE, TRUNCATE or DROP. Every new Assignment column
-- is nullable or has a constant default, so PostgreSQL adds them without rewriting
-- the table; every existing row becomes a valid legacy assignment
-- (shiftId NULL, responseStatus NOT_REQUIRED, travel 0, INHERIT, offsets 0).
-- Existing tables keep their privileges, RLS settings and foreign keys.
--
-- Locks: brief ACCESS EXCLUSIVE on "Assignment" (ADD COLUMN, ADD CONSTRAINT scan),
-- SHARE ROW EXCLUSIVE on "User" and "Assignment" while foreign keys are added.
-- lock_timeout makes the script fail fast instead of queueing behind the app.
-- Stop the local dev server before running.
--
-- One-time script (not repeatable): the preconditions fail if any object already
-- exists. No IF NOT EXISTS is used, so unexpected differences are never hidden.
-- If it fails, nothing is committed; fix the cause and run it again.
--
-- Compensation (only while the new objects hold no data):
--   rollback/002_compensate_scheduling_schema.sql
-- There is deliberately no script that disables RLS or restores privileges.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SET LOCAL search_path = public;
SET LOCAL TimeZone = 'UTC';

-- ---------------------------------------------------------------------------
-- 0. Preconditions and baseline snapshot of the existing tables
-- ---------------------------------------------------------------------------
CREATE TEMP TABLE scheduling_002_baseline (
  kind  text NOT NULL,   -- 'table' | 'constraint' | 'rows'
  name  text NOT NULL,
  value text
) ON COMMIT DROP;

DO $pre$
DECLARE
  labels      text[];
  t           text;
  n           bigint;
  found_names text[];
  expected_assignment_columns text[] := ARRAY[
    'id','title','description','status','dueAt','assigneeId','createdById','createdAt','updatedAt'];
  existing_tables text[] := ARRAY['User','AuthSession','AuditEvent','EmployeeProfile','Assignment'];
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

  -- 001 must be committed.
  SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) INTO labels
  FROM pg_type ty JOIN pg_namespace ns ON ns.oid = ty.typnamespace JOIN pg_enum e ON e.enumtypid = ty.oid
  WHERE ns.nspname = 'public' AND ty.typname = 'AssignmentStatus';
  IF labels IS DISTINCT FROM ARRAY['TODO','IN_PROGRESS','DONE','CANCELLED'] THEN
    RAISE EXCEPTION 'precondition failed: AssignmentStatus labels are % (run and commit 001 first)', labels;
  END IF;

  -- Existing application tables present, RLS enabled (unchanged from Stage 2A).
  FOREACH t IN ARRAY existing_tables LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE EXCEPTION 'precondition failed: existing table public.% not found', quote_ident(t);
    END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass(format('public.%I', t))) THEN
      RAISE EXCEPTION 'precondition failed: RLS is not enabled on existing table public.%', quote_ident(t);
    END IF;
  END LOOP;

  -- No new object may exist yet.
  SELECT array_agg(typname::text ORDER BY typname) INTO found_names
  FROM pg_type ty JOIN pg_namespace ns ON ns.oid = ty.typnamespace
  WHERE ns.nspname = 'public' AND ty.typname IN (
    'AssignmentResponse','ResponseSource','DeclineReason','ShiftKind','ShiftStatus',
    'Complexity','TimingMode','SchedulingWarning','UnavailabilityReason');
  IF found_names IS NOT NULL THEN
    RAISE EXCEPTION 'precondition failed: enum types already exist: %', found_names;
  END IF;

  FOREACH t IN ARRAY ARRAY['Shift','ShiftRequirement','SchedulingOverride','EmployeeUnavailability'] LOOP
    IF to_regclass(format('public.%I', t)) IS NOT NULL THEN
      RAISE EXCEPTION 'precondition failed: relation public.% already exists', quote_ident(t);
    END IF;
  END LOOP;

  -- Assignment has exactly its pre-Stage-2 columns.
  SELECT array_agg(attname::text ORDER BY attname::text COLLATE "C") INTO found_names
  FROM pg_attribute WHERE attrelid = 'public."Assignment"'::regclass AND attnum > 0 AND NOT attisdropped;
  IF found_names IS DISTINCT FROM (
       SELECT array_agg(x ORDER BY x COLLATE "C") FROM unnest(expected_assignment_columns) AS u(x)) THEN
    RAISE EXCEPTION 'precondition failed: unexpected Assignment columns %', found_names;
  END IF;

  -- No CANCELLED rows can exist yet (nothing writes them before Stage 3).
  SELECT count(*) INTO n FROM public."Assignment" WHERE status = 'CANCELLED';
  IF n <> 0 THEN
    RAISE EXCEPTION 'precondition failed: % Assignment rows already have status CANCELLED; review them first', n;
  END IF;

  -- No object with one of the new constraint or index names may exist.
  SELECT array_agg(conname::text) INTO found_names FROM pg_constraint c
  JOIN pg_namespace ns ON ns.oid = c.connamespace
  WHERE ns.nspname = 'public' AND (conname LIKE 'Assignment\_%\_chk' OR conname LIKE 'Shift%\_chk'
    OR conname LIKE 'SchedulingOverride\_%' OR conname LIKE 'EmployeeUnavailability\_%'
    OR conname LIKE 'ShiftRequirement\_%' OR conname LIKE 'Shift\_%');
  IF found_names IS NOT NULL THEN
    RAISE EXCEPTION 'precondition failed: constraints already exist: %', found_names;
  END IF;
  IF to_regclass('public."Assignment_active_shift_assignee"') IS NOT NULL
     OR to_regclass('public."Assignment_active_team_lead"') IS NOT NULL
     OR to_regclass('public."Assignment_id_assigneeId_key"') IS NOT NULL THEN
    RAISE EXCEPTION 'precondition failed: Stage 2 indexes already exist';
  END IF;

  -- Baseline of the existing tables: ACL, RLS, owner, constraints, row counts.
  FOREACH t IN ARRAY existing_tables LOOP
    INSERT INTO scheduling_002_baseline (kind, name, value)
    SELECT 'table', t, concat_ws('|', coalesce(c.relacl::text, '<null>'), c.relrowsecurity::text,
                                 c.relforcerowsecurity::text, pg_get_userbyid(c.relowner))
    FROM pg_class c WHERE c.oid = to_regclass(format('public.%I', t));

    INSERT INTO scheduling_002_baseline (kind, name, value)
    SELECT 'constraint', t || '.' || conname, pg_get_constraintdef(oid)
    FROM pg_constraint WHERE conrelid = to_regclass(format('public.%I', t));

    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    INSERT INTO scheduling_002_baseline (kind, name, value) VALUES ('rows', t, n::text);
  END LOOP;
END
$pre$;

-- ---------------------------------------------------------------------------
-- 1. Prisma-managed DDL (reviewed offline `prisma migrate diff` output, without
--    the ALTER TYPE line, which is migration 001). Keep identical to the diff.
-- ---------------------------------------------------------------------------

-- CreateEnum
CREATE TYPE "AssignmentResponse" AS ENUM ('NOT_REQUIRED', 'PENDING', 'ACCEPTED', 'DECLINED');

-- CreateEnum
CREATE TYPE "ResponseSource" AS ENUM ('EMPLOYEE', 'MANAGER_ON_BEHALF');

-- CreateEnum
CREATE TYPE "DeclineReason" AS ENUM ('SCHEDULE_CONFLICT', 'ILLNESS', 'PERSONAL', 'LACKS_SKILL', 'TRAVEL', 'OTHER');

-- CreateEnum
CREATE TYPE "ShiftKind" AS ENUM ('SETUP', 'OPERATION', 'DISMANTLE', 'TRANSPORT', 'OTHER');

-- CreateEnum
CREATE TYPE "ShiftStatus" AS ENUM ('PLANNED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "Complexity" AS ENUM ('LOW', 'MEDIUM', 'HIGH');

-- CreateEnum
CREATE TYPE "TimingMode" AS ENUM ('INHERIT', 'OFFSET');

-- CreateEnum
CREATE TYPE "SchedulingWarning" AS ENUM ('OVERLAP', 'UNAVAILABLE', 'SPECIALIZATION_MISMATCH', 'LONG_DURATION', 'LONG_TRAVEL', 'TRAVEL_DUPLICATES_TRANSPORT', 'TRAVEL_COVER_INVALID');

-- CreateEnum
CREATE TYPE "UnavailabilityReason" AS ENUM ('TIME_OFF', 'SICK', 'OTHER_WORK', 'OTHER');

-- AlterTable
ALTER TABLE "Assignment" ADD COLUMN     "cancelReason" TEXT,
ADD COLUMN     "cancelledAt" TIMESTAMPTZ(3),
ADD COLUMN     "cancelledById" TEXT,
ADD COLUMN     "declineComment" TEXT,
ADD COLUMN     "declineReasonCode" "DeclineReason",
ADD COLUMN     "dutySpecialization" TEXT,
ADD COLUMN     "endOffsetMinutes" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "isTeamLead" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "lateAcceptance" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "lateWithdrawal" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "plannedEndAt" TIMESTAMPTZ(3),
ADD COLUMN     "plannedStartAt" TIMESTAMPTZ(3),
ADD COLUMN     "replacesAssignmentId" TEXT,
ADD COLUMN     "respondedAt" TIMESTAMPTZ(3),
ADD COLUMN     "respondedById" TEXT,
ADD COLUMN     "responseSource" "ResponseSource",
ADD COLUMN     "responseStatus" "AssignmentResponse" NOT NULL DEFAULT 'NOT_REQUIRED',
ADD COLUMN     "shiftId" TEXT,
ADD COLUMN     "startOffsetMinutes" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "timingMode" "TimingMode" NOT NULL DEFAULT 'INHERIT',
ADD COLUMN     "travelAfterCoveredById" TEXT,
ADD COLUMN     "travelAfterMinutes" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "travelBeforeCoveredById" TEXT,
ADD COLUMN     "travelBeforeMinutes" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "version" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "Shift" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "locationLabel" TEXT,
    "kind" "ShiftKind" NOT NULL DEFAULT 'OPERATION',
    "status" "ShiftStatus" NOT NULL DEFAULT 'PLANNED',
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "complexity" "Complexity" NOT NULL DEFAULT 'MEDIUM',
    "headcount" INTEGER,
    "notes" TEXT,
    "longDurationAckReason" TEXT,
    "longDurationAckById" TEXT,
    "longDurationAckAt" TIMESTAMPTZ(3),
    "longDurationAckStartsAt" TIMESTAMPTZ(3),
    "longDurationAckEndsAt" TIMESTAMPTZ(3),
    "cancelledAt" TIMESTAMPTZ(3),
    "cancelledById" TEXT,
    "cancelReason" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Shift_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ShiftRequirement" (
    "id" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "specialization" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,

    CONSTRAINT "ShiftRequirement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SchedulingOverride" (
    "id" TEXT NOT NULL,
    "assignmentId" TEXT NOT NULL,
    "warningType" "SchedulingWarning" NOT NULL,
    "relatedAssignmentId" TEXT,
    "relatedUnavailabilityId" TEXT,
    "factsFingerprint" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SchedulingOverride_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmployeeUnavailability" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "endsAt" TIMESTAMPTZ(3) NOT NULL,
    "reason" "UnavailabilityReason" NOT NULL,
    "note" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "EmployeeUnavailability_pkey" PRIMARY KEY ("id")
);

-- Security first (M2/M10): the new tables are locked down immediately after
-- creation, inside this same transaction, before any further step.
ALTER TABLE public."Shift"                  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."ShiftRequirement"       ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."SchedulingOverride"     ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."EmployeeUnavailability" ENABLE ROW LEVEL SECURITY;

-- REVOKE ALL also removes TRUNCATE, REFERENCES, TRIGGER and MAINTAIN, which RLS
-- does not cover. service_role is included: the application never uses it
-- (Prisma connects as postgres), so the inherited default "Dxtm" is removed.
REVOKE ALL ON TABLE public."Shift"                  FROM anon, authenticated, service_role, PUBLIC;
REVOKE ALL ON TABLE public."ShiftRequirement"       FROM anon, authenticated, service_role, PUBLIC;
REVOKE ALL ON TABLE public."SchedulingOverride"     FROM anon, authenticated, service_role, PUBLIC;
REVOKE ALL ON TABLE public."EmployeeUnavailability" FROM anon, authenticated, service_role, PUBLIC;

-- CreateIndex
CREATE INDEX "Shift_startsAt_idx" ON "Shift"("startsAt");

-- CreateIndex
CREATE UNIQUE INDEX "ShiftRequirement_shiftId_specialization_key" ON "ShiftRequirement"("shiftId", "specialization");

-- CreateIndex
CREATE INDEX "SchedulingOverride_assignmentId_idx" ON "SchedulingOverride"("assignmentId");

-- CreateIndex
CREATE INDEX "EmployeeUnavailability_userId_startsAt_idx" ON "EmployeeUnavailability"("userId", "startsAt");

-- CreateIndex
CREATE UNIQUE INDEX "Assignment_replacesAssignmentId_key" ON "Assignment"("replacesAssignmentId");

-- CreateIndex
CREATE INDEX "Assignment_assigneeId_plannedStartAt_idx" ON "Assignment"("assigneeId", "plannedStartAt");

-- CreateIndex
CREATE INDEX "Assignment_shiftId_idx" ON "Assignment"("shiftId");

-- CreateIndex
CREATE INDEX "Assignment_responseStatus_plannedStartAt_idx" ON "Assignment"("responseStatus", "plannedStartAt");

-- CreateIndex
CREATE INDEX "Assignment_travelBeforeCoveredById_idx" ON "Assignment"("travelBeforeCoveredById");

-- CreateIndex
CREATE INDEX "Assignment_travelAfterCoveredById_idx" ON "Assignment"("travelAfterCoveredById");

-- CreateIndex
CREATE UNIQUE INDEX "Assignment_id_assigneeId_key" ON "Assignment"("id", "assigneeId");

-- AddForeignKey
ALTER TABLE "Shift" ADD CONSTRAINT "Shift_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Shift" ADD CONSTRAINT "Shift_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Shift" ADD CONSTRAINT "Shift_longDurationAckById_fkey" FOREIGN KEY ("longDurationAckById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "ShiftRequirement" ADD CONSTRAINT "ShiftRequirement_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "Shift"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "Shift"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_shiftId_dutySpecialization_fkey" FOREIGN KEY ("shiftId", "dutySpecialization") REFERENCES "ShiftRequirement"("shiftId", "specialization") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_respondedById_fkey" FOREIGN KEY ("respondedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_replacesAssignmentId_fkey" FOREIGN KEY ("replacesAssignmentId") REFERENCES "Assignment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_travelBeforeCoveredById_assigneeId_fkey" FOREIGN KEY ("travelBeforeCoveredById", "assigneeId") REFERENCES "Assignment"("id", "assigneeId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_travelAfterCoveredById_assigneeId_fkey" FOREIGN KEY ("travelAfterCoveredById", "assigneeId") REFERENCES "Assignment"("id", "assigneeId") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "SchedulingOverride" ADD CONSTRAINT "SchedulingOverride_assignmentId_fkey" FOREIGN KEY ("assignmentId") REFERENCES "Assignment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "SchedulingOverride" ADD CONSTRAINT "SchedulingOverride_relatedAssignmentId_fkey" FOREIGN KEY ("relatedAssignmentId") REFERENCES "Assignment"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "SchedulingOverride" ADD CONSTRAINT "SchedulingOverride_relatedUnavailabilityId_fkey" FOREIGN KEY ("relatedUnavailabilityId") REFERENCES "EmployeeUnavailability"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "SchedulingOverride" ADD CONSTRAINT "SchedulingOverride_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "EmployeeUnavailability" ADD CONSTRAINT "EmployeeUnavailability_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "EmployeeUnavailability" ADD CONSTRAINT "EmployeeUnavailability_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 2. Manually managed integrity (Prisma cannot model these).
--    NULL safety: a CHECK passes when its expression is NULL, so every rule uses
--    IS [NOT] NULL, IS [NOT] DISTINCT FROM, equality of IS NULL tests, or
--    "x IS NOT NULL AND x ~ '[^[:space:]]'" for non-blank text.
--    Time bounds are constant timestamptz literals with an explicit +05 offset
--    (Asia/Tashkent business range 2000-01-01 .. 2100-01-01, half-open), so the
--    expressions are immutable and independent of the session TimeZone.
-- ---------------------------------------------------------------------------

ALTER TABLE public."Assignment"
  -- Legacy (no shift) has no planned times; scheduled has both.
  ADD CONSTRAINT "Assignment_schedule_kind_chk" CHECK (
    ("shiftId" IS NULL) = ("plannedStartAt" IS NULL)
    AND ("plannedStartAt" IS NULL) = ("plannedEndAt" IS NULL)
  ),
  -- Valid planned interval; the EFFECTIVE interval (travel included) stays inside
  -- the supported range, so a valid planned interval can never produce an
  -- unsupported effective interval. Durations > 24 h remain a warning (D8).
  ADD CONSTRAINT "Assignment_planned_interval_chk" CHECK (
    "plannedStartAt" IS NULL
    OR (
      "plannedEndAt" IS NOT NULL
      AND "plannedEndAt" > "plannedStartAt"
      AND ("plannedStartAt" - TIMESTAMPTZ '2000-01-01 00:00:00+05') >= ("travelBeforeMinutes" * INTERVAL '1 minute')
      AND (TIMESTAMPTZ '2100-01-01 00:00:00+05' - "plannedEndAt") >= ("travelAfterMinutes" * INTERVAL '1 minute')
    )
  ),
  -- Legacy rows carry no scheduling-only data.
  ADD CONSTRAINT "Assignment_legacy_fields_chk" CHECK (
    "shiftId" IS NOT NULL
    OR (
      "timingMode" = 'INHERIT'
      AND "startOffsetMinutes" = 0 AND "endOffsetMinutes" = 0
      AND "travelBeforeMinutes" = 0 AND "travelAfterMinutes" = 0
      AND "travelBeforeCoveredById" IS NULL AND "travelAfterCoveredById" IS NULL
      AND "dutySpecialization" IS NULL
      AND NOT "isTeamLead"
      AND NOT "lateAcceptance" AND NOT "lateWithdrawal"
      AND "replacesAssignmentId" IS NULL
    )
  ),
  -- N1: relative offsets only in OFFSET mode; technical limit 30 days (§9.2).
  ADD CONSTRAINT "Assignment_timing_chk" CHECK (
    "startOffsetMinutes" BETWEEN -43200 AND 43200
    AND "endOffsetMinutes" BETWEEN -43200 AND 43200
    AND ("timingMode" = 'OFFSET' OR ("startOffsetMinutes" = 0 AND "endOffsetMinutes" = 0))
  ),
  -- D13/N2: non-negative whole minutes; technical limit only (> 1440 is a warning).
  ADD CONSTRAINT "Assignment_travel_chk" CHECK (
    "travelBeforeMinutes" BETWEEN 0 AND 43200
    AND "travelAfterMinutes" BETWEEN 0 AND 43200
  ),
  -- §5 response x progress combinations.
  ADD CONSTRAINT "Assignment_lifecycle_chk" CHECK (
    ("shiftId" IS NULL AND "responseStatus" = 'NOT_REQUIRED')
    OR ("shiftId" IS NOT NULL AND (
          ("responseStatus" = 'PENDING' AND status IN ('TODO', 'CANCELLED'))
       OR "responseStatus" = 'ACCEPTED'
       OR ("responseStatus" = 'DECLINED' AND status = 'TODO')))
  ),
  -- D5: response metadata all present (ACCEPTED/DECLINED) or all absent.
  ADD CONSTRAINT "Assignment_response_meta_chk" CHECK (
    ("responseStatus" IN ('ACCEPTED', 'DECLINED')) = ("respondedAt" IS NOT NULL)
    AND ("respondedAt" IS NULL) = ("responseSource" IS NULL)
    AND ("respondedAt" IS NULL) = ("respondedById" IS NULL)
  ),
  -- M5: an EMPLOYEE response is by the assignee; an on-behalf response is not.
  ADD CONSTRAINT "Assignment_response_actor_chk" CHECK (
    ("responseSource" IS DISTINCT FROM 'EMPLOYEE' OR "respondedById" IS NOT DISTINCT FROM "assigneeId")
    AND ("responseSource" IS DISTINCT FROM 'MANAGER_ON_BEHALF' OR "respondedById" IS DISTINCT FROM "assigneeId")
  ),
  -- D4: reason code exactly when DECLINED; comment required (non-blank) for OTHER; max 500.
  ADD CONSTRAINT "Assignment_decline_chk" CHECK (
    ("responseStatus" = 'DECLINED') = ("declineReasonCode" IS NOT NULL)
    AND ("declineComment" IS NULL OR "declineReasonCode" IS NOT NULL)
    AND ("declineReasonCode" IS DISTINCT FROM 'OTHER'
         OR ("declineComment" IS NOT NULL AND "declineComment" ~ '[^[:space:]]'))
    AND ("declineComment" IS NULL OR char_length("declineComment") <= 500)
  ),
  -- D11/N10 informational flags (as approved in design §4.1).
  ADD CONSTRAINT "Assignment_flags_chk" CHECK (
    (NOT "lateWithdrawal" OR "responseStatus" = 'DECLINED')
    AND (NOT "lateAcceptance" OR "responseStatus" = 'ACCEPTED' OR status = 'CANCELLED')
  ),
  -- Cancellation metadata exactly when CANCELLED; non-blank reason, max 500.
  ADD CONSTRAINT "Assignment_cancellation_chk" CHECK (
    (status = 'CANCELLED') = ("cancelledAt" IS NOT NULL)
    AND (status = 'CANCELLED') = ("cancelledById" IS NOT NULL)
    AND (status = 'CANCELLED') = ("cancelReason" IS NOT NULL)
    AND ("cancelReason" IS NULL OR ("cancelReason" ~ '[^[:space:]]' AND char_length("cancelReason") <= 500))
  ),
  -- R2: no self-link; a link only on a side that has travel. Same-employee
  -- ownership is the composite foreign key; target kind is a Stage 3 rule.
  ADD CONSTRAINT "Assignment_cover_links_chk" CHECK (
    ("travelBeforeCoveredById" IS NULL OR ("travelBeforeMinutes" > 0 AND "travelBeforeCoveredById" <> id))
    AND ("travelAfterCoveredById" IS NULL OR ("travelAfterMinutes" > 0 AND "travelAfterCoveredById" <> id))
  ),
  -- Reassignment never points at itself (longer cycles: Stage 3 service rule).
  ADD CONSTRAINT "Assignment_replaces_chk" CHECK ("replacesAssignmentId" IS DISTINCT FROM id),
  ADD CONSTRAINT "Assignment_version_chk" CHECK (version >= 0);

ALTER TABLE public."Shift"
  ADD CONSTRAINT "Shift_interval_chk" CHECK (
    "endsAt" > "startsAt"
    AND "startsAt" >= TIMESTAMPTZ '2000-01-01 00:00:00+05'
    AND "endsAt" <= TIMESTAMPTZ '2100-01-01 00:00:00+05'
  ),
  ADD CONSTRAINT "Shift_title_chk" CHECK (title ~ '[^[:space:]]'),
  ADD CONSTRAINT "Shift_headcount_chk" CHECK (headcount IS NULL OR headcount > 0),
  ADD CONSTRAINT "Shift_version_chk" CHECK (version >= 0),
  ADD CONSTRAINT "Shift_cancellation_chk" CHECK (
    (status = 'CANCELLED') = ("cancelledAt" IS NOT NULL)
    AND (status = 'CANCELLED') = ("cancelledById" IS NOT NULL)
    AND (status = 'CANCELLED') = ("cancelReason" IS NOT NULL)
    AND ("cancelReason" IS NULL OR ("cancelReason" ~ '[^[:space:]]' AND char_length("cancelReason") <= 500))
  ),
  -- D8: acknowledgement bound to an exact interval, all five columns or none.
  ADD CONSTRAINT "Shift_long_duration_ack_chk" CHECK (
    num_nonnulls("longDurationAckReason", "longDurationAckById", "longDurationAckAt",
                 "longDurationAckStartsAt", "longDurationAckEndsAt") IN (0, 5)
    AND ("longDurationAckReason" IS NULL
         OR ("longDurationAckReason" ~ '[^[:space:]]'
             AND "longDurationAckEndsAt" > "longDurationAckStartsAt"))
  );

ALTER TABLE public."ShiftRequirement"
  ADD CONSTRAINT "ShiftRequirement_quantity_chk" CHECK (quantity > 0),
  ADD CONSTRAINT "ShiftRequirement_code_chk" CHECK (specialization ~ '^[A-Z][A-Z_]{0,63}$');

ALTER TABLE public."SchedulingOverride"
  ADD CONSTRAINT "SchedulingOverride_text_chk" CHECK (
    reason ~ '[^[:space:]]' AND char_length(reason) <= 500
    AND "factsFingerprint" ~ '[^[:space:]]'
  ),
  -- §7.3: related record exactly for the warning types that have one;
  -- TRAVEL_COVER_INVALID is informational and never overridden.
  ADD CONSTRAINT "SchedulingOverride_related_chk" CHECK (
    ("warningType" IN ('OVERLAP', 'TRAVEL_DUPLICATES_TRANSPORT')) = ("relatedAssignmentId" IS NOT NULL)
    AND ("warningType" = 'UNAVAILABLE') = ("relatedUnavailabilityId" IS NOT NULL)
    AND "warningType" <> 'TRAVEL_COVER_INVALID'
    AND "relatedAssignmentId" IS DISTINCT FROM "assignmentId"
  );

ALTER TABLE public."EmployeeUnavailability"
  ADD CONSTRAINT "EmployeeUnavailability_interval_chk" CHECK (
    "endsAt" > "startsAt"
    AND "startsAt" >= TIMESTAMPTZ '2000-01-01 00:00:00+05'
    AND "endsAt" <= TIMESTAMPTZ '2100-01-01 00:00:00+05'
  ),
  ADD CONSTRAINT "EmployeeUnavailability_note_chk" CHECK (note IS NULL OR note ~ '[^[:space:]]');

-- Partial unique indexes (design §4.2). DONE + ACCEPTED stays inside (the same
-- person is never added twice; a completed lead keeps the slot for history);
-- DECLINED and CANCELLED rows are history and do not block a new invitation.
CREATE UNIQUE INDEX "Assignment_active_shift_assignee"
  ON public."Assignment" ("shiftId", "assigneeId")
  WHERE "shiftId" IS NOT NULL AND status <> 'CANCELLED' AND "responseStatus" IN ('PENDING', 'ACCEPTED');

CREATE UNIQUE INDEX "Assignment_active_team_lead"
  ON public."Assignment" ("shiftId")
  WHERE "isTeamLead" AND status <> 'CANCELLED' AND "responseStatus" IN ('PENDING', 'ACCEPTED');

-- ---------------------------------------------------------------------------
-- 3. Mandatory postconditions. Any failure aborts the whole transaction.
-- ---------------------------------------------------------------------------
DO $post$
DECLARE
  t       text;
  r       text;
  p       text;
  n       bigint;
  rel     regclass;
  missing text[];
  privs   text[] := ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'];
  new_tables text[] := ARRAY['Shift','ShiftRequirement','SchedulingOverride','EmployeeUnavailability'];
  checks  text[] := ARRAY[
    'Assignment.Assignment_schedule_kind_chk', 'Assignment.Assignment_planned_interval_chk',
    'Assignment.Assignment_legacy_fields_chk', 'Assignment.Assignment_timing_chk',
    'Assignment.Assignment_travel_chk', 'Assignment.Assignment_lifecycle_chk',
    'Assignment.Assignment_response_meta_chk', 'Assignment.Assignment_response_actor_chk',
    'Assignment.Assignment_decline_chk', 'Assignment.Assignment_flags_chk',
    'Assignment.Assignment_cancellation_chk', 'Assignment.Assignment_cover_links_chk',
    'Assignment.Assignment_replaces_chk', 'Assignment.Assignment_version_chk',
    'Shift.Shift_interval_chk', 'Shift.Shift_title_chk', 'Shift.Shift_headcount_chk',
    'Shift.Shift_version_chk', 'Shift.Shift_cancellation_chk', 'Shift.Shift_long_duration_ack_chk',
    'ShiftRequirement.ShiftRequirement_quantity_chk', 'ShiftRequirement.ShiftRequirement_code_chk',
    'SchedulingOverride.SchedulingOverride_text_chk', 'SchedulingOverride.SchedulingOverride_related_chk',
    'EmployeeUnavailability.EmployeeUnavailability_interval_chk',
    'EmployeeUnavailability.EmployeeUnavailability_note_chk'];
  fkeys   text[] := ARRAY[
    'Shift.Shift_createdById_fkey', 'Shift.Shift_cancelledById_fkey', 'Shift.Shift_longDurationAckById_fkey',
    'ShiftRequirement.ShiftRequirement_shiftId_fkey',
    'Assignment.Assignment_shiftId_fkey', 'Assignment.Assignment_shiftId_dutySpecialization_fkey',
    'Assignment.Assignment_respondedById_fkey', 'Assignment.Assignment_cancelledById_fkey',
    'Assignment.Assignment_replacesAssignmentId_fkey',
    'Assignment.Assignment_travelBeforeCoveredById_assigneeId_fkey',
    'Assignment.Assignment_travelAfterCoveredById_assigneeId_fkey',
    'SchedulingOverride.SchedulingOverride_assignmentId_fkey',
    'SchedulingOverride.SchedulingOverride_relatedAssignmentId_fkey',
    'SchedulingOverride.SchedulingOverride_relatedUnavailabilityId_fkey',
    'SchedulingOverride.SchedulingOverride_createdById_fkey',
    'EmployeeUnavailability.EmployeeUnavailability_userId_fkey',
    'EmployeeUnavailability.EmployeeUnavailability_createdById_fkey'];
  partial text[] := ARRAY['Assignment_active_shift_assignee', 'Assignment_active_team_lead'];
  item    text;
BEGIN
  IF current_setting('server_version_num')::int >= 170000 THEN
    privs := array_append(privs, 'MAINTAIN');
  END IF;

  -- 3.1 Security of every new table.
  FOREACH t IN ARRAY new_tables LOOP
    rel := to_regclass(format('public.%I', t));
    IF rel IS NULL THEN
      RAISE EXCEPTION 'postcondition failed: table public.% missing', quote_ident(t);
    END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = rel) THEN
      RAISE EXCEPTION 'postcondition failed: RLS not enabled on %', rel;
    END IF;
    IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = rel) THEN
      RAISE EXCEPTION 'postcondition failed: FORCE RLS unexpectedly enabled on %', rel;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = rel) THEN
      RAISE EXCEPTION 'postcondition failed: unexpected RLS policy on %', rel;
    END IF;
    IF (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = rel) <> 'postgres' THEN
      RAISE EXCEPTION 'postcondition failed: % is not owned by postgres', rel;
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

  -- 3.2 CHECK constraints present and validated.
  missing := NULL;
  FOREACH item IN ARRAY checks LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = to_regclass(format('public.%I', split_part(item, '.', 1)))
        AND conname = split_part(item, '.', 2) AND contype = 'c' AND convalidated) THEN
      missing := array_append(missing, item);
    END IF;
  END LOOP;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'postcondition failed: CHECK constraints missing: %', missing;
  END IF;

  -- 3.3 New foreign keys present, ON DELETE RESTRICT ON UPDATE RESTRICT (M8).
  missing := NULL;
  FOREACH item IN ARRAY fkeys LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
      WHERE conrelid = to_regclass(format('public.%I', split_part(item, '.', 1)))
        AND conname = split_part(item, '.', 2) AND contype = 'f'
        AND confdeltype = 'r' AND confupdtype = 'r' AND convalidated) THEN
      missing := array_append(missing, item);
    END IF;
  END LOOP;
  IF missing IS NOT NULL THEN
    RAISE EXCEPTION 'postcondition failed: foreign keys missing or with wrong actions: %', missing;
  END IF;

  -- 3.4 Partial unique indexes present, unique, with a predicate.
  FOREACH item IN ARRAY partial LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_index i
      WHERE i.indexrelid = to_regclass(format('public.%I', item))
        AND i.indrelid = 'public."Assignment"'::regclass
        AND i.indisunique AND i.indisvalid AND i.indpred IS NOT NULL) THEN
      RAISE EXCEPTION 'postcondition failed: partial unique index % missing or invalid', item;
    END IF;
  END LOOP;
  IF to_regclass('public."Assignment_id_assigneeId_key"') IS NULL THEN
    RAISE EXCEPTION 'postcondition failed: Assignment_id_assigneeId_key missing (composite FK target)';
  END IF;

  -- 3.5 Assignment has 9 original + 25 new columns.
  SELECT count(*) INTO n FROM pg_attribute
  WHERE attrelid = 'public."Assignment"'::regclass AND attnum > 0 AND NOT attisdropped;
  IF n <> 34 THEN
    RAISE EXCEPTION 'postcondition failed: Assignment has % columns, expected 34', n;
  END IF;

  -- 3.6 Existing tables unchanged: ACL, RLS, FORCE, owner, constraints, row counts.
  FOREACH t IN ARRAY ARRAY['User','AuthSession','AuditEvent','EmployeeProfile','Assignment'] LOOP
    IF (SELECT value FROM scheduling_002_baseline WHERE kind = 'table' AND name = t) IS DISTINCT FROM (
        SELECT concat_ws('|', coalesce(c.relacl::text, '<null>'), c.relrowsecurity::text,
                         c.relforcerowsecurity::text, pg_get_userbyid(c.relowner))
        FROM pg_class c WHERE c.oid = to_regclass(format('public.%I', t))) THEN
      RAISE EXCEPTION 'postcondition failed: privileges, RLS or owner of existing table % changed', t;
    END IF;

    IF EXISTS (
      SELECT 1 FROM scheduling_002_baseline b
      WHERE b.kind = 'constraint' AND split_part(b.name, '.', 1) = t
        AND b.value IS DISTINCT FROM (
          SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
          WHERE c.conrelid = to_regclass(format('public.%I', t))
            AND c.conname = substr(b.name, length(t) + 2))) THEN
      RAISE EXCEPTION 'postcondition failed: an existing constraint of % changed or disappeared', t;
    END IF;

    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    IF (SELECT value FROM scheduling_002_baseline WHERE kind = 'rows' AND name = t) IS DISTINCT FROM n::text THEN
      RAISE EXCEPTION 'postcondition failed: row count of % changed', t;
    END IF;
  END LOOP;

  -- 3.7 Every existing assignment is a valid legacy assignment.
  SELECT count(*) INTO n FROM public."Assignment"
  WHERE "shiftId" IS NOT NULL OR "responseStatus" <> 'NOT_REQUIRED' OR status = 'CANCELLED';
  IF n <> 0 THEN
    RAISE EXCEPTION 'postcondition failed: % assignments are not plain legacy rows', n;
  END IF;

  -- 3.8 Default privileges and other schemas were not touched by this script
  --     (it contains no ALTER DEFAULT PRIVILEGES and no GRANT); nothing to check here.
END
$post$;

COMMIT;
