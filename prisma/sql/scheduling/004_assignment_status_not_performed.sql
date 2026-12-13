-- =============================================================================
-- Attendance migration 004 - add NOT_PERFORMED to "AssignmentStatus"
-- =============================================================================
-- Target:   PERSONAL development database only (Supabase project iosis-employee-dev).
--           Never the shared team database, never production.
-- Status:   PREPARED, NOT AUTHORIZED FOR EXECUTION. Needs SQL approval, a fresh
--           verified backup and the target guard (runbook section 13).
-- Requires: 001 and 002 applied.
--
-- A separate file because a new enum value must be COMMITTED before 005 can use
-- it. One-time script. Rollback: NONE - PostgreSQL cannot drop an enum value;
-- an unused NOT_PERFORMED is never written by the existing application.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SET LOCAL search_path = public;

DO $pre$
DECLARE
  labels text[];
BEGIN
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'precondition failed: must run as postgres (current_user = %)', current_user;
  END IF;
  IF current_setting('transaction_read_only') = 'on' THEN
    RAISE EXCEPTION 'precondition failed: session is read-only';
  END IF;
  SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) INTO labels
  FROM pg_type ty JOIN pg_namespace ns ON ns.oid = ty.typnamespace JOIN pg_enum e ON e.enumtypid = ty.oid
  WHERE ns.nspname = 'public' AND ty.typname = 'AssignmentStatus';
  IF labels = ARRAY['TODO','IN_PROGRESS','DONE','CANCELLED','NOT_PERFORMED'] THEN
    RAISE EXCEPTION 'already applied: AssignmentStatus already contains NOT_PERFORMED; continue with 005';
  END IF;
  IF labels IS DISTINCT FROM ARRAY['TODO','IN_PROGRESS','DONE','CANCELLED'] THEN
    RAISE EXCEPTION 'precondition failed: unexpected AssignmentStatus labels %', labels;
  END IF;
  IF to_regclass('public."Shift"') IS NULL THEN
    RAISE EXCEPTION 'precondition failed: scheduling migration 002 is not applied';
  END IF;
END
$pre$;

ALTER TYPE public."AssignmentStatus" ADD VALUE 'NOT_PERFORMED' AFTER 'CANCELLED';

DO $post$
DECLARE
  labels text[];
BEGIN
  SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) INTO labels
  FROM pg_type ty JOIN pg_namespace ns ON ns.oid = ty.typnamespace JOIN pg_enum e ON e.enumtypid = ty.oid
  WHERE ns.nspname = 'public' AND ty.typname = 'AssignmentStatus';
  IF labels IS DISTINCT FROM ARRAY['TODO','IN_PROGRESS','DONE','CANCELLED','NOT_PERFORMED'] THEN
    RAISE EXCEPTION 'postcondition failed: AssignmentStatus labels are %', labels;
  END IF;
END
$post$;

COMMIT;
