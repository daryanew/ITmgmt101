-- =============================================================================
-- Event Management migration 007 - table, integrity and security (ONE transaction)
-- =============================================================================
-- Target:   PERSONAL development database only. Never the shared team database,
--           never production.
-- Status:   PREPARED, NOT AUTHORIZED FOR EXECUTION. Needs SQL approval, a fresh
--           verified backup and the target guard (runbook section 14).
-- Requires: 005 committed.
--
-- Changes: 2 enum types, 1 new table ("Event"), one nullable column
-- ("Shift"."eventId") with its foreign key and index, constraints, indexes, RLS
-- and privilege revocations. No existing row is updated or deleted and no
-- existing object is replaced or dropped.
-- Locks: brief ACCESS EXCLUSIVE on "Shift" and SHARE ROW EXCLUSIVE on "User";
-- lock_timeout fails fast. Stop the local dev server first. One-time script; on
-- failure nothing is committed.
-- Compensation (only while nothing uses the new objects):
--   rollback/007_compensate_events.sql
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';
SET LOCAL idle_in_transaction_session_timeout = '60s';
SET LOCAL search_path = public;
SET LOCAL TimeZone = 'UTC';

CREATE TEMP TABLE event_007_baseline (kind text NOT NULL, name text NOT NULL, value text) ON COMMIT DROP;

DO $pre$
DECLARE
  t text;
  n bigint;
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
  IF to_regclass('public."AttendanceRecord"') IS NULL THEN
    RAISE EXCEPTION 'precondition failed: the attendance migrations (005) are not applied';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_type ty JOIN pg_namespace ns ON ns.oid = ty.typnamespace
             WHERE ns.nspname = 'public' AND ty.typname = ANY (ARRAY['EventType','EventStatus'])) THEN
    RAISE EXCEPTION 'precondition failed: event enum types already exist';
  END IF;
  IF to_regclass('public."Event"') IS NOT NULL THEN
    RAISE EXCEPTION 'precondition failed: relation public."Event" already exists';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public."Shift"'::regclass AND attname = 'eventId' AND NOT attisdropped) THEN
    RAISE EXCEPTION 'precondition failed: Shift.eventId already exists';
  END IF;
  SELECT count(*) INTO n FROM pg_attribute
  WHERE attrelid = 'public."Shift"'::regclass AND attnum > 0 AND NOT attisdropped;
  IF n <> 22 THEN
    RAISE EXCEPTION 'precondition failed: Shift has % columns, expected 22 (002)', n;
  END IF;

  -- Baseline of the existing tables: ACL, RLS, owner, constraints, row counts.
  FOREACH t IN ARRAY ARRAY['User','AuthSession','AuditEvent','EmployeeProfile','Assignment','Shift','ShiftRequirement','SchedulingOverride','EmployeeUnavailability','WorkReport','AttendanceRecord','AttendanceRevision'] LOOP
    INSERT INTO event_007_baseline
    SELECT 'table', t, concat_ws('|', coalesce(c.relacl::text, '<null>'), c.relrowsecurity::text,
                                 c.relforcerowsecurity::text, pg_get_userbyid(c.relowner))
    FROM pg_class c WHERE c.oid = to_regclass(format('public.%I', t));
    INSERT INTO event_007_baseline
    SELECT 'constraint', t || '.' || conname, pg_get_constraintdef(oid)
    FROM pg_constraint WHERE conrelid = to_regclass(format('public.%I', t));
    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    INSERT INTO event_007_baseline VALUES ('rows', t, n::text);
  END LOOP;
END
$pre$;

-- ---------------------------------------------------------------------------
-- 1. Prisma-managed DDL (offline `prisma migrate diff`). Keep identical to it.
-- ---------------------------------------------------------------------------

-- CreateEnum
CREATE TYPE "EventType" AS ENUM ('CORPORATE_EVENT', 'CONCERT', 'CONFERENCE', 'PRIVATE_EVENT', 'EXHIBITION', 'OTHER');

-- CreateEnum
CREATE TYPE "EventStatus" AS ENUM ('DRAFT', 'CONFIRMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED');

-- AlterTable
ALTER TABLE "Shift" ADD COLUMN     "eventId" TEXT;

-- CreateTable
CREATE TABLE "Event" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "EventType" NOT NULL,
    "status" "EventStatus" NOT NULL DEFAULT 'DRAFT',
    "clientName" TEXT,
    "clientContact" TEXT,
    "venue" TEXT NOT NULL,
    "address" TEXT,
    "plannedStartAt" TIMESTAMPTZ(3) NOT NULL,
    "plannedEndAt" TIMESTAMPTZ(3) NOT NULL,
    "managerId" TEXT NOT NULL,
    "description" TEXT,
    "technicalRequirements" TEXT,
    "internalNotes" TEXT,
    "cancelledAt" TIMESTAMPTZ(3),
    "cancelledById" TEXT,
    "cancelReason" TEXT,
    "version" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Event_pkey" PRIMARY KEY ("id")
);

-- Security first: the new table is locked down inside this same transaction.
ALTER TABLE public."Event" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public."Event" FROM anon, authenticated, service_role, PUBLIC;

-- CreateIndex
CREATE INDEX "Event_plannedStartAt_idx" ON "Event"("plannedStartAt");

-- CreateIndex
CREATE INDEX "Event_status_plannedStartAt_idx" ON "Event"("status", "plannedStartAt");

-- CreateIndex
CREATE INDEX "Event_managerId_idx" ON "Event"("managerId");

-- CreateIndex
CREATE INDEX "Event_createdById_idx" ON "Event"("createdById");

-- CreateIndex
CREATE INDEX "Event_cancelledById_idx" ON "Event"("cancelledById");

-- CreateIndex
CREATE INDEX "Shift_eventId_startsAt_idx" ON "Shift"("eventId", "startsAt");

-- AddForeignKey
ALTER TABLE "Shift" ADD CONSTRAINT "Shift_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Event" ADD CONSTRAINT "Event_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Event" ADD CONSTRAINT "Event_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- AddForeignKey
ALTER TABLE "Event" ADD CONSTRAINT "Event_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ---------------------------------------------------------------------------
-- 2. Manually managed integrity (Prisma cannot model these). Lifecycle
--    transitions and manager eligibility are service rules, not constraints.
-- ---------------------------------------------------------------------------
ALTER TABLE public."Event"
  ADD CONSTRAINT "Event_name_chk" CHECK (name ~ '[^[:space:]]' AND char_length(name) <= 120),
  ADD CONSTRAINT "Event_venue_chk" CHECK (venue ~ '[^[:space:]]' AND char_length(venue) <= 120),
  -- Optional text is NULL or non-blank, never an empty string.
  ADD CONSTRAINT "Event_text_chk" CHECK (
    ("clientName" IS NULL OR ("clientName" ~ '[^[:space:]]' AND char_length("clientName") <= 120))
    AND ("clientContact" IS NULL OR ("clientContact" ~ '[^[:space:]]' AND char_length("clientContact") <= 200))
    AND (address IS NULL OR (address ~ '[^[:space:]]' AND char_length(address) <= 300))
    AND (description IS NULL OR (description ~ '[^[:space:]]' AND char_length(description) <= 2000))
    AND ("technicalRequirements" IS NULL OR ("technicalRequirements" ~ '[^[:space:]]' AND char_length("technicalRequirements") <= 2000))
    AND ("internalNotes" IS NULL OR ("internalNotes" ~ '[^[:space:]]' AND char_length("internalNotes") <= 2000))
  ),
  ADD CONSTRAINT "Event_interval_chk" CHECK (
    "plannedEndAt" > "plannedStartAt"
    AND "plannedStartAt" >= TIMESTAMPTZ '2000-01-01 00:00:00+05'
    AND "plannedEndAt" <= TIMESTAMPTZ '2100-01-01 00:00:00+05'
  ),
  ADD CONSTRAINT "Event_version_chk" CHECK (version >= 0),
  ADD CONSTRAINT "Event_cancellation_chk" CHECK (
    (status = 'CANCELLED') = ("cancelledAt" IS NOT NULL)
    AND (status = 'CANCELLED') = ("cancelledById" IS NOT NULL)
    AND (status = 'CANCELLED') = ("cancelReason" IS NOT NULL)
    AND ("cancelReason" IS NULL OR ("cancelReason" ~ '[^[:space:]]' AND char_length("cancelReason") <= 500))
  );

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
  rel     regclass := to_regclass('public."Event"');
  missing text[] := ARRAY[]::text[];
  privs   text[] := ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'];
BEGIN
  IF current_setting('server_version_num')::int >= 170000 THEN
    privs := array_append(privs, 'MAINTAIN');
  END IF;

  IF rel IS NULL THEN
    RAISE EXCEPTION 'postcondition failed: table public."Event" missing';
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

  FOREACH item IN ARRAY ARRAY['Event.Event_name_chk','Event.Event_venue_chk','Event.Event_text_chk','Event.Event_interval_chk','Event.Event_version_chk','Event.Event_cancellation_chk'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = to_regclass(format('public.%I', split_part(item, '.', 1)))
                     AND conname = split_part(item, '.', 2) AND contype = 'c' AND convalidated) THEN
      missing := array_append(missing, item);
    END IF;
  END LOOP;
  FOREACH item IN ARRAY ARRAY['Shift.Shift_eventId_fkey','Event.Event_managerId_fkey','Event.Event_createdById_fkey','Event.Event_cancelledById_fkey'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = to_regclass(format('public.%I', split_part(item, '.', 1)))
                     AND conname = split_part(item, '.', 2) AND contype = 'f'
                     AND confdeltype = 'r' AND confupdtype = 'r' AND convalidated) THEN
      missing := array_append(missing, item);
    END IF;
  END LOOP;
  FOREACH item IN ARRAY ARRAY['Event_pkey','Event_plannedStartAt_idx','Event_status_plannedStartAt_idx','Event_managerId_idx','Event_createdById_idx','Event_cancelledById_idx','Shift_eventId_startsAt_idx'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass(format('public.%I', item)) AND indisvalid) THEN
      missing := array_append(missing, item);
    END IF;
  END LOOP;
  IF cardinality(missing) > 0 THEN
    RAISE EXCEPTION 'postcondition failed: missing or wrong: %', missing;
  END IF;

  SELECT count(*) INTO n FROM pg_attribute
  WHERE attrelid = 'public."Shift"'::regclass AND attnum > 0 AND NOT attisdropped;
  IF n <> 23 THEN
    RAISE EXCEPTION 'postcondition failed: Shift has % columns, expected 23', n;
  END IF;
  SELECT count(*) INTO n FROM public."Shift" WHERE "eventId" IS NOT NULL;
  IF n <> 0 THEN
    RAISE EXCEPTION 'postcondition failed: % existing shifts were linked to an event', n;
  END IF;

  -- Existing tables unchanged: nothing lost or altered ("Shift" only gains one foreign key).
  FOREACH t IN ARRAY ARRAY['User','AuthSession','AuditEvent','EmployeeProfile','Assignment','Shift','ShiftRequirement','SchedulingOverride','EmployeeUnavailability','WorkReport','AttendanceRecord','AttendanceRevision'] LOOP
    IF (SELECT value FROM event_007_baseline WHERE kind = 'table' AND name = t) IS DISTINCT FROM (
        SELECT concat_ws('|', coalesce(c.relacl::text, '<null>'), c.relrowsecurity::text,
                         c.relforcerowsecurity::text, pg_get_userbyid(c.relowner))
        FROM pg_class c WHERE c.oid = to_regclass(format('public.%I', t))) THEN
      RAISE EXCEPTION 'postcondition failed: privileges, RLS or owner of existing table % changed', t;
    END IF;
    IF EXISTS (SELECT 1 FROM event_007_baseline b
               WHERE b.kind = 'constraint' AND split_part(b.name, '.', 1) = t
                 AND b.value IS DISTINCT FROM (
                   SELECT pg_get_constraintdef(c.oid) FROM pg_constraint c
                   WHERE c.conrelid = to_regclass(format('public.%I', t)) AND c.conname = substr(b.name, length(t) + 2))) THEN
      RAISE EXCEPTION 'postcondition failed: an existing constraint of % changed or disappeared', t;
    END IF;
    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    IF (SELECT value FROM event_007_baseline WHERE kind = 'rows' AND name = t) IS DISTINCT FROM n::text THEN
      RAISE EXCEPTION 'postcondition failed: row count of % changed', t;
    END IF;
  END LOOP;
END
$post$;

COMMIT;
