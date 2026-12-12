-- =============================================================================
-- Scheduling migration 001 — add CANCELLED to "AssignmentStatus"
-- =============================================================================
-- Target:   PERSONAL development database only (Supabase project iosis-employee-dev).
--           Never the shared team database, never production.
-- Status:   PREPARED, NOT AUTHORIZED FOR EXECUTION. Running it requires the
--           Stage 2C approval, a verified backup and the target guard.
-- Run with: node --env-file=.env scripts/db-scheduling-run.mjs --expect-ref <ref>
--             --file 001_assignment_status_cancelled.sql --execute
--           (see docs/operations/SCHEDULING_DATABASE_RUNBOOK.md)
--
-- Why a separate file: PostgreSQL does not allow a value added with
-- ALTER TYPE ... ADD VALUE to be used in the same transaction. Migration 002
-- uses 'CANCELLED' in CHECK constraints and partial indexes, so this file must
-- be COMMITTED before 002 starts.
--
-- One-time script (not repeatable). If CANCELLED already exists the
-- precondition fails with "already applied": skip to 002 after checking that
-- the labels are exactly TODO, IN_PROGRESS, DONE, CANCELLED.
--
-- Rollback: NONE. PostgreSQL cannot drop an enum value. An unused CANCELLED
-- value is harmless to the existing application (it never writes it). Removing
-- it would require recreating the type and rewriting every column that uses it,
-- which is a separate, destructive operation needing its own approval (or a
-- restore from the pre-migration backup).
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SET LOCAL search_path = public;

-- ---------------------------------------------------------------------------
-- Preconditions
-- ---------------------------------------------------------------------------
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

  IF current_setting('server_version_num')::int < 150000 THEN
    RAISE EXCEPTION 'precondition failed: PostgreSQL 15+ expected (found %)', current_setting('server_version');
  END IF;

  SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) INTO labels
  FROM pg_type t
  JOIN pg_namespace n ON n.oid = t.typnamespace
  JOIN pg_enum e ON e.enumtypid = t.oid
  WHERE n.nspname = 'public' AND t.typname = 'AssignmentStatus';

  IF labels IS NULL THEN
    RAISE EXCEPTION 'precondition failed: enum public."AssignmentStatus" not found';
  END IF;
  IF labels = ARRAY['TODO','IN_PROGRESS','DONE','CANCELLED'] THEN
    RAISE EXCEPTION 'already applied: AssignmentStatus already contains CANCELLED; skip 001 and continue with 002';
  END IF;
  IF labels <> ARRAY['TODO','IN_PROGRESS','DONE'] THEN
    RAISE EXCEPTION 'precondition failed: unexpected AssignmentStatus labels %', labels;
  END IF;

  IF to_regclass('public."Assignment"') IS NULL THEN
    RAISE EXCEPTION 'precondition failed: table public."Assignment" not found';
  END IF;
END
$pre$;

-- ---------------------------------------------------------------------------
-- Change
-- ---------------------------------------------------------------------------
ALTER TYPE public."AssignmentStatus" ADD VALUE 'CANCELLED' AFTER 'DONE';

-- ---------------------------------------------------------------------------
-- Postconditions (catalog only: the new value is not used in this transaction)
-- ---------------------------------------------------------------------------
DO $post$
DECLARE
  labels text[];
BEGIN
  SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) INTO labels
  FROM pg_type t
  JOIN pg_namespace n ON n.oid = t.typnamespace
  JOIN pg_enum e ON e.enumtypid = t.oid
  WHERE n.nspname = 'public' AND t.typname = 'AssignmentStatus';

  IF labels IS DISTINCT FROM ARRAY['TODO','IN_PROGRESS','DONE','CANCELLED'] THEN
    RAISE EXCEPTION 'postcondition failed: AssignmentStatus labels are %', labels;
  END IF;
END
$post$;

COMMIT;
