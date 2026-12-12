-- =============================================================================
-- Compensating script for migration 002 — DESTRUCTIVE to the new Stage 2 objects
-- =============================================================================
-- Target:   PERSONAL development database only. Status: PREPARED, not executed.
--           NOT a routine operation. Requires explicit operator approval.
--
-- What it does: removes everything migration 002 created (4 tables, 25 Assignment
-- columns, 9 enum types, CHECK constraints, indexes, foreign keys) in ONE
-- transaction, and only while those objects hold no data:
--   - the four new tables are empty, and
--   - every Assignment row still has the legacy defaults in all 25 new columns.
-- If any scheduling data exists, it refuses. Then the only safe recovery is a
-- restore from the pre-migration backup (see the runbook), never this script.
--
-- What it does NOT do:
--   - It does not remove 'CANCELLED' from "AssignmentStatus" (PostgreSQL cannot
--     drop an enum value; see 001). The unused value is harmless.
--   - It never disables RLS or re-grants privileges while the new tables exist.
--     The tables are dropped, not opened up.
--   - It never touches existing rows, existing columns, existing privileges or
--     existing constraints, and uses no CASCADE (unexpected dependencies fail).
--
-- Confirmation: the script refuses unless the session setting
--   iosis.confirm_compensate_002 = 'DROP-NEW-SCHEDULING-OBJECTS'
-- is present. scripts/db-scheduling-run.mjs sets it only when called with
-- --confirm-destructive-rollback, by prefixing exactly that one SET statement.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SET LOCAL search_path = public;

CREATE TEMP TABLE scheduling_c002_baseline (kind text NOT NULL, name text NOT NULL, value text) ON COMMIT DROP;

DO $pre$
DECLARE
  t text;
  n bigint;
BEGIN
  IF current_setting('iosis.confirm_compensate_002', true) IS DISTINCT FROM 'DROP-NEW-SCHEDULING-OBJECTS' THEN
    RAISE EXCEPTION 'refused: explicit operator confirmation missing (see header)';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'precondition failed: must run as postgres (current_user = %)', current_user;
  END IF;

  FOREACH t IN ARRAY ARRAY['Shift','ShiftRequirement','SchedulingOverride','EmployeeUnavailability'] LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE EXCEPTION 'precondition failed: % does not exist; 002 is not (fully) applied', t;
    END IF;
    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    IF n <> 0 THEN
      RAISE EXCEPTION 'refused: % contains % rows; restore from backup instead', t, n;
    END IF;
  END LOOP;

  SELECT count(*) INTO n FROM public."Assignment"
  WHERE "shiftId" IS NOT NULL OR "timingMode" <> 'INHERIT' OR "startOffsetMinutes" <> 0 OR "endOffsetMinutes" <> 0
     OR "plannedStartAt" IS NOT NULL OR "plannedEndAt" IS NOT NULL
     OR "travelBeforeMinutes" <> 0 OR "travelAfterMinutes" <> 0
     OR "travelBeforeCoveredById" IS NOT NULL OR "travelAfterCoveredById" IS NOT NULL
     OR "dutySpecialization" IS NOT NULL OR "isTeamLead"
     OR "responseStatus" <> 'NOT_REQUIRED' OR "responseSource" IS NOT NULL
     OR "respondedAt" IS NOT NULL OR "respondedById" IS NOT NULL
     OR "lateAcceptance" OR "lateWithdrawal"
     OR "declineReasonCode" IS NOT NULL OR "declineComment" IS NOT NULL
     OR "cancelledAt" IS NOT NULL OR "cancelledById" IS NOT NULL OR "cancelReason" IS NOT NULL
     OR "replacesAssignmentId" IS NOT NULL OR version <> 0 OR status = 'CANCELLED';
  IF n <> 0 THEN
    RAISE EXCEPTION 'refused: % Assignment rows contain Stage 2 data; restore from backup instead', n;
  END IF;

  FOREACH t IN ARRAY ARRAY['User','AuthSession','AuditEvent','EmployeeProfile','Assignment'] LOOP
    INSERT INTO scheduling_c002_baseline
    SELECT 'table', t, concat_ws('|', coalesce(relacl::text, '<null>'), relrowsecurity::text, relforcerowsecurity::text)
    FROM pg_class WHERE oid = to_regclass(format('public.%I', t));
    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    INSERT INTO scheduling_c002_baseline VALUES ('rows', t, n::text);
  END LOOP;
END
$pre$;

-- Tables that reference Assignment first.
DROP TABLE public."SchedulingOverride";

ALTER TABLE public."Assignment"
  DROP CONSTRAINT "Assignment_schedule_kind_chk",
  DROP CONSTRAINT "Assignment_planned_interval_chk",
  DROP CONSTRAINT "Assignment_legacy_fields_chk",
  DROP CONSTRAINT "Assignment_timing_chk",
  DROP CONSTRAINT "Assignment_travel_chk",
  DROP CONSTRAINT "Assignment_lifecycle_chk",
  DROP CONSTRAINT "Assignment_response_meta_chk",
  DROP CONSTRAINT "Assignment_response_actor_chk",
  DROP CONSTRAINT "Assignment_decline_chk",
  DROP CONSTRAINT "Assignment_flags_chk",
  DROP CONSTRAINT "Assignment_cancellation_chk",
  DROP CONSTRAINT "Assignment_cover_links_chk",
  DROP CONSTRAINT "Assignment_replaces_chk",
  DROP CONSTRAINT "Assignment_version_chk",
  DROP CONSTRAINT "Assignment_shiftId_fkey",
  DROP CONSTRAINT "Assignment_shiftId_dutySpecialization_fkey",
  DROP CONSTRAINT "Assignment_respondedById_fkey",
  DROP CONSTRAINT "Assignment_cancelledById_fkey",
  DROP CONSTRAINT "Assignment_replacesAssignmentId_fkey",
  DROP CONSTRAINT "Assignment_travelBeforeCoveredById_assigneeId_fkey",
  DROP CONSTRAINT "Assignment_travelAfterCoveredById_assigneeId_fkey";

DROP INDEX public."Assignment_active_shift_assignee";
DROP INDEX public."Assignment_active_team_lead";
DROP INDEX public."Assignment_replacesAssignmentId_key";
DROP INDEX public."Assignment_id_assigneeId_key";
DROP INDEX public."Assignment_assigneeId_plannedStartAt_idx";
DROP INDEX public."Assignment_shiftId_idx";
DROP INDEX public."Assignment_responseStatus_plannedStartAt_idx";
DROP INDEX public."Assignment_travelBeforeCoveredById_idx";
DROP INDEX public."Assignment_travelAfterCoveredById_idx";

ALTER TABLE public."Assignment"
  DROP COLUMN "cancelReason",
  DROP COLUMN "cancelledAt",
  DROP COLUMN "cancelledById",
  DROP COLUMN "declineComment",
  DROP COLUMN "declineReasonCode",
  DROP COLUMN "dutySpecialization",
  DROP COLUMN "endOffsetMinutes",
  DROP COLUMN "isTeamLead",
  DROP COLUMN "lateAcceptance",
  DROP COLUMN "lateWithdrawal",
  DROP COLUMN "plannedEndAt",
  DROP COLUMN "plannedStartAt",
  DROP COLUMN "replacesAssignmentId",
  DROP COLUMN "respondedAt",
  DROP COLUMN "respondedById",
  DROP COLUMN "responseSource",
  DROP COLUMN "responseStatus",
  DROP COLUMN "shiftId",
  DROP COLUMN "startOffsetMinutes",
  DROP COLUMN "timingMode",
  DROP COLUMN "travelAfterCoveredById",
  DROP COLUMN "travelAfterMinutes",
  DROP COLUMN "travelBeforeCoveredById",
  DROP COLUMN "travelBeforeMinutes",
  DROP COLUMN "version";

DROP TABLE public."EmployeeUnavailability";
DROP TABLE public."ShiftRequirement";
DROP TABLE public."Shift";

DROP TYPE public."AssignmentResponse";
DROP TYPE public."ResponseSource";
DROP TYPE public."DeclineReason";
DROP TYPE public."ShiftKind";
DROP TYPE public."ShiftStatus";
DROP TYPE public."Complexity";
DROP TYPE public."TimingMode";
DROP TYPE public."SchedulingWarning";
DROP TYPE public."UnavailabilityReason";

DO $post$
DECLARE
  t text;
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM pg_attribute
  WHERE attrelid = 'public."Assignment"'::regclass AND attnum > 0 AND NOT attisdropped;
  IF n <> 9 THEN
    RAISE EXCEPTION 'postcondition failed: Assignment has % columns, expected 9', n;
  END IF;
  FOREACH t IN ARRAY ARRAY['User','AuthSession','AuditEvent','EmployeeProfile','Assignment'] LOOP
    IF (SELECT value FROM scheduling_c002_baseline WHERE kind = 'table' AND name = t) IS DISTINCT FROM (
        SELECT concat_ws('|', coalesce(relacl::text, '<null>'), relrowsecurity::text, relforcerowsecurity::text)
        FROM pg_class WHERE oid = to_regclass(format('public.%I', t))) THEN
      RAISE EXCEPTION 'postcondition failed: privileges or RLS of % changed', t;
    END IF;
    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    IF (SELECT value FROM scheduling_c002_baseline WHERE kind = 'rows' AND name = t) IS DISTINCT FROM n::text THEN
      RAISE EXCEPTION 'postcondition failed: row count of % changed', t;
    END IF;
  END LOOP;
END
$post$;

COMMIT;
