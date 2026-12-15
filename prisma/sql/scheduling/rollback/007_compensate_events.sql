-- =============================================================================
-- Compensating script for migration 007 - DESTRUCTIVE to the event objects
-- =============================================================================
-- Target:   PERSONAL development database only. NOT routine; needs approval.
--
-- Removes what 007 created, in ONE transaction, and only while nothing uses it:
-- the "Event" table is empty and no shift is linked. Otherwise it refuses, and
-- the only safe recovery is the pre-migration backup.
-- The tables are locked BEFORE the emptiness checks and stay locked until the
-- commit, so no write can slip in between a check and the drop. Lock order as in
-- the application (Event, Shift, User). A lock not granted in 5s aborts.
-- It replaces nothing, never disables RLS, never grants and uses no CASCADE.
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
  n bigint;
BEGIN
  IF current_setting('iosis.confirm_compensate_007', true) IS DISTINCT FROM 'DROP-EVENT-OBJECTS' THEN
    RAISE EXCEPTION 'refused: explicit operator confirmation missing (see header)';
  END IF;
  IF current_user <> 'postgres' THEN
    RAISE EXCEPTION 'precondition failed: must run as postgres (current_user = %)', current_user;
  END IF;
  IF to_regclass('public."Event"') IS NULL THEN
    RAISE EXCEPTION 'precondition failed: "Event" does not exist; 007 is not applied';
  END IF;

  -- Dropping the foreign keys needs "User" anyway.
  LOCK TABLE public."Event", public."Shift", public."User" IN ACCESS EXCLUSIVE MODE;

  SELECT count(*) INTO n FROM public."Event";
  IF n <> 0 THEN
    RAISE EXCEPTION 'refused: Event contains % rows; restore from backup instead', n;
  END IF;
  SELECT count(*) INTO n FROM public."Shift" WHERE "eventId" IS NOT NULL;
  IF n <> 0 THEN
    RAISE EXCEPTION 'refused: % shifts are linked to an event', n;
  END IF;
END
$pre$;

ALTER TABLE public."Shift" DROP CONSTRAINT "Shift_eventId_fkey";
DROP INDEX public."Shift_eventId_startsAt_idx";
ALTER TABLE public."Shift" DROP COLUMN "eventId";

DROP TABLE public."Event";

DROP TYPE public."EventType";
DROP TYPE public."EventStatus";

DO $post$
DECLARE
  n bigint;
BEGIN
  -- A dropped column stays in the catalog, so only live columns are counted.
  SELECT count(*) INTO n FROM pg_attribute
  WHERE attrelid = 'public."Shift"'::regclass AND attnum > 0 AND NOT attisdropped;
  IF n <> 22 THEN
    RAISE EXCEPTION 'postcondition failed: Shift has % columns, expected 22', n;
  END IF;
END
$post$;

COMMIT;
