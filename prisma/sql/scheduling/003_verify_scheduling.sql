-- =============================================================================
-- Scheduling verification 003 — READ-ONLY post-migration verification
-- =============================================================================
-- Target:   PERSONAL development database only. Status: PREPARED, not executed.
-- Run with: node --env-file=.env scripts/db-scheduling-run.mjs --expect-ref <ref>
--             --file 003_verify_scheduling.sql --execute
--
-- Runs in a READ ONLY transaction and ends with ROLLBACK: it cannot change data
-- or schema. `prisma db execute` reports only success or failure, so this script
-- collects every failed check and raises ONE exception listing them all.
-- "Script executed successfully" therefore means every check passed; it never
-- treats an empty query result as success unless that is the defined expectation.
-- For a detailed report use: npm run db:scheduling:verify (scripts/verify-db-scheduling.mjs).
--
-- Repeatable: yes (read-only).
-- =============================================================================

BEGIN TRANSACTION READ ONLY;

SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = public;

DO $verify$
DECLARE
  failures text[] := ARRAY[]::text[];
  rec      record;
  t        text;
  r        text;
  p        text;
  rel      regclass;
  n        bigint;
  col_udt      text;
  col_nullable boolean;
  col_default  text;
  col_prec     int;
  privs    text[] := ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'];
BEGIN
  IF current_setting('server_version_num')::int >= 170000 THEN
    privs := array_append(privs, 'MAINTAIN');
  END IF;

  -- 1. Enums and labels (order matters).
  FOR rec IN
    SELECT * FROM (VALUES
      ('AssignmentStatus',     ARRAY['TODO','IN_PROGRESS','DONE','CANCELLED']),
      ('AssignmentResponse',   ARRAY['NOT_REQUIRED','PENDING','ACCEPTED','DECLINED']),
      ('ResponseSource',       ARRAY['EMPLOYEE','MANAGER_ON_BEHALF']),
      ('DeclineReason',        ARRAY['SCHEDULE_CONFLICT','ILLNESS','PERSONAL','LACKS_SKILL','TRAVEL','OTHER']),
      ('ShiftKind',            ARRAY['SETUP','OPERATION','DISMANTLE','TRANSPORT','OTHER']),
      ('ShiftStatus',          ARRAY['PLANNED','CANCELLED']),
      ('Complexity',           ARRAY['LOW','MEDIUM','HIGH']),
      ('TimingMode',           ARRAY['INHERIT','OFFSET']),
      ('SchedulingWarning',    ARRAY['OVERLAP','UNAVAILABLE','SPECIALIZATION_MISMATCH','LONG_DURATION',
                                     'LONG_TRAVEL','TRAVEL_DUPLICATES_TRANSPORT','TRAVEL_COVER_INVALID']),
      ('UnavailabilityReason', ARRAY['TIME_OFF','SICK','OTHER_WORK','OTHER']),
      ('UserRole',             ARRAY['MANAGER','WORKER'])
    ) AS v(type_name, labels)
  LOOP
    IF (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder)
        FROM pg_type ty JOIN pg_namespace ns ON ns.oid = ty.typnamespace JOIN pg_enum e ON e.enumtypid = ty.oid
        WHERE ns.nspname = 'public' AND ty.typname = rec.type_name) IS DISTINCT FROM rec.labels THEN
      failures := array_append(failures, format('enum %s labels differ', rec.type_name));
    END IF;
  END LOOP;

  -- 2. Columns: type, nullability, timestamptz precision, default presence.
  FOR rec IN
    SELECT * FROM (VALUES
      -- table, column, udt, nullable, default token ('' = no default)
      ('Shift','id','text',false,''), ('Shift','title','text',false,''), ('Shift','locationLabel','text',true,''),
      ('Shift','kind','ShiftKind',false,'''OPERATION'''), ('Shift','status','ShiftStatus',false,'''PLANNED'''),
      ('Shift','startsAt','timestamptz',false,''), ('Shift','endsAt','timestamptz',false,''),
      ('Shift','complexity','Complexity',false,'''MEDIUM'''), ('Shift','headcount','int4',true,''),
      ('Shift','notes','text',true,''), ('Shift','longDurationAckReason','text',true,''),
      ('Shift','longDurationAckById','text',true,''), ('Shift','longDurationAckAt','timestamptz',true,''),
      ('Shift','longDurationAckStartsAt','timestamptz',true,''), ('Shift','longDurationAckEndsAt','timestamptz',true,''),
      ('Shift','cancelledAt','timestamptz',true,''), ('Shift','cancelledById','text',true,''),
      ('Shift','cancelReason','text',true,''), ('Shift','version','int4',false,'0'),
      ('Shift','createdById','text',false,''), ('Shift','createdAt','timestamp',false,'CURRENT_TIMESTAMP'),
      ('Shift','updatedAt','timestamp',false,''),
      ('ShiftRequirement','id','text',false,''), ('ShiftRequirement','shiftId','text',false,''),
      ('ShiftRequirement','specialization','text',false,''), ('ShiftRequirement','quantity','int4',false,''),
      ('SchedulingOverride','id','text',false,''), ('SchedulingOverride','assignmentId','text',false,''),
      ('SchedulingOverride','warningType','SchedulingWarning',false,''),
      ('SchedulingOverride','relatedAssignmentId','text',true,''),
      ('SchedulingOverride','relatedUnavailabilityId','text',true,''),
      ('SchedulingOverride','factsFingerprint','text',false,''), ('SchedulingOverride','reason','text',false,''),
      ('SchedulingOverride','createdById','text',false,''),
      ('SchedulingOverride','createdAt','timestamp',false,'CURRENT_TIMESTAMP'),
      ('EmployeeUnavailability','id','text',false,''), ('EmployeeUnavailability','userId','text',false,''),
      ('EmployeeUnavailability','startsAt','timestamptz',false,''), ('EmployeeUnavailability','endsAt','timestamptz',false,''),
      ('EmployeeUnavailability','reason','UnavailabilityReason',false,''), ('EmployeeUnavailability','note','text',true,''),
      ('EmployeeUnavailability','createdById','text',false,''),
      ('EmployeeUnavailability','createdAt','timestamp',false,'CURRENT_TIMESTAMP'),
      ('EmployeeUnavailability','updatedAt','timestamp',false,''),
      ('Assignment','shiftId','text',true,''), ('Assignment','timingMode','TimingMode',false,'''INHERIT'''),
      ('Assignment','startOffsetMinutes','int4',false,'0'), ('Assignment','endOffsetMinutes','int4',false,'0'),
      ('Assignment','plannedStartAt','timestamptz',true,''), ('Assignment','plannedEndAt','timestamptz',true,''),
      ('Assignment','travelBeforeMinutes','int4',false,'0'), ('Assignment','travelAfterMinutes','int4',false,'0'),
      ('Assignment','travelBeforeCoveredById','text',true,''), ('Assignment','travelAfterCoveredById','text',true,''),
      ('Assignment','dutySpecialization','text',true,''), ('Assignment','isTeamLead','bool',false,'false'),
      ('Assignment','responseStatus','AssignmentResponse',false,'''NOT_REQUIRED'''),
      ('Assignment','responseSource','ResponseSource',true,''), ('Assignment','respondedAt','timestamptz',true,''),
      ('Assignment','respondedById','text',true,''), ('Assignment','lateAcceptance','bool',false,'false'),
      ('Assignment','declineReasonCode','DeclineReason',true,''), ('Assignment','declineComment','text',true,''),
      ('Assignment','lateWithdrawal','bool',false,'false'), ('Assignment','cancelledAt','timestamptz',true,''),
      ('Assignment','cancelledById','text',true,''), ('Assignment','cancelReason','text',true,''),
      ('Assignment','replacesAssignmentId','text',true,''), ('Assignment','version','int4',false,'0'),
      -- pre-Stage-2 Assignment columns must still exist unchanged
      ('Assignment','id','text',false,''), ('Assignment','title','text',false,''),
      ('Assignment','description','text',true,''), ('Assignment','status','AssignmentStatus',false,'''TODO'''),
      ('Assignment','dueAt','timestamp',true,''), ('Assignment','assigneeId','text',false,''),
      ('Assignment','createdById','text',false,''), ('Assignment','createdAt','timestamp',false,'CURRENT_TIMESTAMP'),
      ('Assignment','updatedAt','timestamp',false,'')
    ) AS v(tbl, col, udt, nullable, dflt)
  LOOP
    col_udt := NULL; col_nullable := NULL; col_default := NULL; col_prec := NULL;
    SELECT c.udt_name::text, (c.is_nullable = 'YES'), c.column_default::text, c.datetime_precision::int
      INTO col_udt, col_nullable, col_default, col_prec
      FROM information_schema.columns c
     WHERE c.table_schema = 'public' AND c.table_name = rec.tbl AND c.column_name = rec.col;
    IF col_udt IS NULL THEN
      failures := array_append(failures, format('column %s.%s missing', rec.tbl, rec.col));
      CONTINUE;
    END IF;
    IF col_udt <> rec.udt THEN
      failures := array_append(failures, format('column %s.%s has type %s, expected %s', rec.tbl, rec.col, col_udt, rec.udt));
    END IF;
    IF col_nullable IS DISTINCT FROM rec.nullable THEN
      failures := array_append(failures, format('column %s.%s nullability differs', rec.tbl, rec.col));
    END IF;
    IF rec.dflt = '' AND col_default IS NOT NULL THEN
      failures := array_append(failures, format('column %s.%s has an unexpected default', rec.tbl, rec.col));
    ELSIF rec.dflt <> '' AND (col_default IS NULL OR position(rec.dflt IN col_default) = 0) THEN
      failures := array_append(failures, format('column %s.%s default differs', rec.tbl, rec.col));
    END IF;
    IF rec.udt IN ('timestamptz', 'timestamp') AND col_prec IS DISTINCT FROM 3 THEN
      failures := array_append(failures, format('column %s.%s precision is %s, expected 3', rec.tbl, rec.col, col_prec));
    END IF;
  END LOOP;

  -- 3. CHECK constraints (manually managed) present and validated.
  FOR rec IN
    SELECT * FROM (VALUES
      ('Assignment','Assignment_schedule_kind_chk'), ('Assignment','Assignment_planned_interval_chk'),
      ('Assignment','Assignment_legacy_fields_chk'), ('Assignment','Assignment_timing_chk'),
      ('Assignment','Assignment_travel_chk'), ('Assignment','Assignment_lifecycle_chk'),
      ('Assignment','Assignment_response_meta_chk'), ('Assignment','Assignment_response_actor_chk'),
      ('Assignment','Assignment_decline_chk'), ('Assignment','Assignment_flags_chk'),
      ('Assignment','Assignment_cancellation_chk'), ('Assignment','Assignment_cover_links_chk'),
      ('Assignment','Assignment_replaces_chk'), ('Assignment','Assignment_version_chk'),
      ('Shift','Shift_interval_chk'), ('Shift','Shift_title_chk'), ('Shift','Shift_headcount_chk'),
      ('Shift','Shift_version_chk'), ('Shift','Shift_cancellation_chk'), ('Shift','Shift_long_duration_ack_chk'),
      ('ShiftRequirement','ShiftRequirement_quantity_chk'), ('ShiftRequirement','ShiftRequirement_code_chk'),
      ('SchedulingOverride','SchedulingOverride_text_chk'), ('SchedulingOverride','SchedulingOverride_related_chk'),
      ('EmployeeUnavailability','EmployeeUnavailability_interval_chk'),
      ('EmployeeUnavailability','EmployeeUnavailability_note_chk')
    ) AS v(tbl, name)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = to_regclass(format('public.%I', rec.tbl)) AND conname = rec.name
                     AND contype = 'c' AND convalidated) THEN
      failures := array_append(failures, format('CHECK %s missing or not validated', rec.name));
    END IF;
  END LOOP;

  -- 4. New foreign keys: RESTRICT / RESTRICT (M8). Existing FKs are not changed here.
  FOR rec IN
    SELECT * FROM (VALUES
      ('Shift','Shift_createdById_fkey'), ('Shift','Shift_cancelledById_fkey'),
      ('Shift','Shift_longDurationAckById_fkey'), ('ShiftRequirement','ShiftRequirement_shiftId_fkey'),
      ('Assignment','Assignment_shiftId_fkey'), ('Assignment','Assignment_shiftId_dutySpecialization_fkey'),
      ('Assignment','Assignment_respondedById_fkey'), ('Assignment','Assignment_cancelledById_fkey'),
      ('Assignment','Assignment_replacesAssignmentId_fkey'),
      ('Assignment','Assignment_travelBeforeCoveredById_assigneeId_fkey'),
      ('Assignment','Assignment_travelAfterCoveredById_assigneeId_fkey'),
      ('SchedulingOverride','SchedulingOverride_assignmentId_fkey'),
      ('SchedulingOverride','SchedulingOverride_relatedAssignmentId_fkey'),
      ('SchedulingOverride','SchedulingOverride_relatedUnavailabilityId_fkey'),
      ('SchedulingOverride','SchedulingOverride_createdById_fkey'),
      ('EmployeeUnavailability','EmployeeUnavailability_userId_fkey'),
      ('EmployeeUnavailability','EmployeeUnavailability_createdById_fkey')
    ) AS v(tbl, name)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = to_regclass(format('public.%I', rec.tbl)) AND conname = rec.name
                     AND contype = 'f' AND confdeltype = 'r' AND confupdtype = 'r' AND convalidated) THEN
      failures := array_append(failures, format('FK %s missing or not RESTRICT/RESTRICT', rec.name));
    END IF;
  END LOOP;

  -- 5. Indexes. partial = must be unique with a predicate.
  FOR rec IN
    SELECT * FROM (VALUES
      ('Shift_startsAt_idx', false, false), ('ShiftRequirement_shiftId_specialization_key', true, false),
      ('SchedulingOverride_assignmentId_idx', false, false),
      ('EmployeeUnavailability_userId_startsAt_idx', false, false),
      ('Assignment_replacesAssignmentId_key', true, false), ('Assignment_id_assigneeId_key', true, false),
      ('Assignment_assigneeId_plannedStartAt_idx', false, false), ('Assignment_shiftId_idx', false, false),
      ('Assignment_responseStatus_plannedStartAt_idx', false, false),
      ('Assignment_travelBeforeCoveredById_idx', false, false), ('Assignment_travelAfterCoveredById_idx', false, false),
      ('Assignment_active_shift_assignee', true, true), ('Assignment_active_team_lead', true, true)
    ) AS v(name, is_unique, is_partial)
  LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_index i
                   WHERE i.indexrelid = to_regclass(format('public.%I', rec.name)) AND i.indisvalid
                     AND i.indisunique = rec.is_unique AND (i.indpred IS NOT NULL) = rec.is_partial) THEN
      failures := array_append(failures, format('index %s missing or wrong kind', rec.name));
    END IF;
  END LOOP;

  -- 6. Security of the new tables (M2): RLS on, no FORCE, no policies, owner
  --    postgres, no privilege for anon / authenticated / service_role / PUBLIC.
  FOREACH t IN ARRAY ARRAY['Shift','ShiftRequirement','SchedulingOverride','EmployeeUnavailability'] LOOP
    rel := to_regclass(format('public.%I', t));
    IF rel IS NULL THEN
      failures := array_append(failures, format('table %s missing', t));
      CONTINUE;
    END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = rel) THEN
      failures := array_append(failures, format('RLS disabled on %s', t));
    END IF;
    IF (SELECT relforcerowsecurity FROM pg_class WHERE oid = rel) THEN
      failures := array_append(failures, format('FORCE RLS on %s (not expected)', t));
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = rel) THEN
      failures := array_append(failures, format('policy present on %s', t));
    END IF;
    IF (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = rel) <> 'postgres' THEN
      failures := array_append(failures, format('%s not owned by postgres', t));
    END IF;
    IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = rel AND a.grantee = 0) THEN
      failures := array_append(failures, format('PUBLIC holds a privilege on %s', t));
    END IF;
    FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      FOREACH p IN ARRAY privs LOOP
        IF has_table_privilege(r, rel, p) THEN
          failures := array_append(failures, format('%s has %s on %s', r, p, t));
        END IF;
      END LOOP;
      IF has_any_column_privilege(r, rel, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        failures := array_append(failures, format('%s has a column privilege on %s', r, t));
      END IF;
    END LOOP;
  END LOOP;

  -- 7. Existing tables: still RLS-enabled and closed to the Data API roles
  --    (unchanged by Stage 2; service_role keeps its pre-existing privileges).
  FOREACH t IN ARRAY ARRAY['User','AuthSession','AuditEvent','EmployeeProfile','Assignment'] LOOP
    rel := to_regclass(format('public.%I', t));
    IF rel IS NULL THEN
      failures := array_append(failures, format('existing table %s missing', t));
      CONTINUE;
    END IF;
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = rel) THEN
      failures := array_append(failures, format('RLS disabled on existing table %s', t));
    END IF;
    FOREACH r IN ARRAY ARRAY['anon','authenticated'] LOOP
      FOREACH p IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] LOOP
        IF has_table_privilege(r, rel, p) THEN
          failures := array_append(failures, format('%s has %s on existing table %s', r, p, t));
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;

  -- 8. Legacy compatibility indicators and absence of contradictory data.
  SELECT count(*) INTO n FROM public."Assignment"
  WHERE "shiftId" IS NULL AND ("responseStatus" <> 'NOT_REQUIRED' OR "travelBeforeMinutes" <> 0
        OR "travelAfterMinutes" <> 0 OR "timingMode" <> 'INHERIT' OR "isTeamLead");
  IF n <> 0 THEN
    failures := array_append(failures, format('%s legacy assignments carry scheduling data', n));
  END IF;

  -- 9. Session TimeZone: technical timestamp(3) defaults (CURRENT_TIMESTAMP) are
  --    written in the session TimeZone, which must be UTC (M4).
  IF current_setting('TimeZone') NOT IN ('UTC', 'Etc/UTC') THEN
    failures := array_append(failures, format('session TimeZone is %s, expected UTC', current_setting('TimeZone')));
  END IF;

  -- 10. No Prisma Migrate history table is expected (N6 option A, no baseline).
  IF to_regclass('public."_prisma_migrations"') IS NOT NULL THEN
    failures := array_append(failures, '_prisma_migrations exists (unexpected for option A)');
  END IF;

  IF cardinality(failures) > 0 THEN
    RAISE EXCEPTION 'scheduling verification failed (% problems): %', cardinality(failures),
      array_to_string(failures, '; ');
  END IF;
END
$verify$;

ROLLBACK;
