-- =============================================================================
-- Compensating script for migration 005 - DESTRUCTIVE to the attendance objects
-- =============================================================================
-- Target:   PERSONAL development database only. NOT routine; needs approval.
--
-- Removes what 005 created and restores the two objects it replaced, in ONE
-- transaction, and only while nothing uses them: the three tables are empty, no
-- row is NOT_PERFORMED and no withdrawal flag is set. Otherwise it refuses, and
-- the only safe recovery is the pre-migration backup.
-- The tables are locked BEFORE the emptiness checks and stay locked until the
-- commit, so no write can slip in between a check and the drop. Lock order as in
-- the application (Shift, User, Assignment). A lock not granted in 5s aborts.
-- It does not remove NOT_PERFORMED from the enum (PostgreSQL cannot), never
-- disables RLS, never grants and uses no CASCADE.
--
-- scripts/db-scheduling-run.mjs sets the confirmation below only when called
-- with --confirm-destructive-rollback.
-- =============================================================================

-- Each check must see what was committed before its lock was granted.
BEGIN ISOLATION LEVEL READ COMMITTED;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SET LOCAL search_path = public;

DO $pre$
DECLARE
  t text;
  n bigint;
BEGIN
  IF current_setting('iosis.confirm_compensate_005', true) IS DISTINCT FROM 'DROP-ATTENDANCE-OBJECTS' THEN
    RAISE EXCEPTION 'refused: explicit operator confirmation missing (see header)';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'precondition failed: must run as postgres (current_user = %)', current_user;
  END IF;
  FOREACH t IN ARRAY ARRAY['WorkReport','AttendanceRecord','AttendanceRevision'] LOOP
    IF to_regclass(format('public.%I', t)) IS NULL THEN
      RAISE EXCEPTION 'precondition failed: % does not exist; 005 is not applied', t;
    END IF;
  END LOOP;

  -- Writers take row locks on Shift and User first; EXCLUSIVE and ACCESS
  -- EXCLUSIVE both block those. Dropping the foreign keys needs "User" anyway.
  LOCK TABLE public."Shift" IN EXCLUSIVE MODE;
  LOCK TABLE public."User", public."Assignment", public."WorkReport", public."AttendanceRecord", public."AttendanceRevision" IN ACCESS EXCLUSIVE MODE;

  FOREACH t IN ARRAY ARRAY['WorkReport','AttendanceRecord','AttendanceRevision'] LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    IF n <> 0 THEN
      RAISE EXCEPTION 'refused: % contains % rows; restore from backup instead', t, n;
    END IF;
  END LOOP;
  SELECT count(*) INTO n FROM public."Assignment" WHERE status = 'NOT_PERFORMED' OR withdrawal IS NOT NULL;
  IF n <> 0 THEN
    RAISE EXCEPTION 'refused: % Assignment rows contain attendance data', n;
  END IF;
END
$pre$;

DROP TABLE public."AttendanceRevision";
DROP TABLE public."AttendanceRecord";
DROP TABLE public."WorkReport";

DROP TYPE public."AttendanceOutcome";
DROP TYPE public."AttendanceSource";
DROP TYPE public."AttendanceCorrectionReason";
DROP TYPE public."WorkReportStatus";
DROP TYPE public."WorkReportReturnReason";

ALTER TABLE public."Assignment" DROP CONSTRAINT "Assignment_withdrawal_chk";
ALTER TABLE public."Assignment" DROP COLUMN "withdrawal";

-- The 002 definitions, verbatim.
ALTER TABLE public."Assignment" DROP CONSTRAINT "Assignment_lifecycle_chk";
ALTER TABLE public."Assignment"
  ADD CONSTRAINT "Assignment_lifecycle_chk" CHECK (
    ("shiftId" IS NULL AND "responseStatus" = 'NOT_REQUIRED')
    OR ("shiftId" IS NOT NULL AND (
          ("responseStatus" = 'PENDING' AND status IN ('TODO', 'CANCELLED'))
       OR "responseStatus" = 'ACCEPTED'
       OR ("responseStatus" = 'DECLINED' AND status = 'TODO')))
  );
DROP INDEX public."Assignment_active_team_lead";
CREATE UNIQUE INDEX "Assignment_active_team_lead"
  ON public."Assignment" ("shiftId")
  WHERE "isTeamLead" AND status <> 'CANCELLED' AND "responseStatus" IN ('PENDING', 'ACCEPTED');

DO $post$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM pg_attribute
  WHERE attrelid = 'public."Assignment"'::regclass AND attnum > 0 AND NOT attisdropped;
  IF n <> 34 THEN
    RAISE EXCEPTION 'postcondition failed: Assignment has % columns, expected 34', n;
  END IF;
END
$post$;

COMMIT;
