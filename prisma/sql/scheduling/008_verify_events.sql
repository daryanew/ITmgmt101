-- =============================================================================
-- Event Management verification 008 - READ-ONLY, after 007
-- =============================================================================
-- Runs in a READ ONLY transaction, ends with ROLLBACK and raises ONE exception
-- listing every failed check. Repeatable.
-- =============================================================================

BEGIN TRANSACTION READ ONLY;

SET LOCAL statement_timeout = '60s';
SET LOCAL search_path = public;

DO $verify$
DECLARE
  failures text[] := ARRAY[]::text[];
  rec  record;
  r    text;
  p    text;
  item text;
  rel  regclass := to_regclass('public."Event"');
  n    bigint;
  privs text[] := ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'];
BEGIN
  IF current_setting('server_version_num')::int >= 170000 THEN
    privs := array_append(privs, 'MAINTAIN');
  END IF;

  FOR rec IN SELECT * FROM (VALUES
      ('EventType', ARRAY['CORPORATE_EVENT','CONCERT','CONFERENCE','PRIVATE_EVENT','EXHIBITION','OTHER']),
      ('EventStatus', ARRAY['DRAFT','CONFIRMED','IN_PROGRESS','COMPLETED','CANCELLED'])
    ) AS v(type_name, labels)
  LOOP
    IF (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder)
        FROM pg_type ty JOIN pg_namespace ns ON ns.oid = ty.typnamespace JOIN pg_enum e ON e.enumtypid = ty.oid
        WHERE ns.nspname = 'public' AND ty.typname = rec.type_name) IS DISTINCT FROM rec.labels THEN
      failures := array_append(failures, format('enum %s labels differ', rec.type_name));
    END IF;
  END LOOP;

  SELECT count(*) INTO n FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'Shift' AND column_name = 'eventId'
    AND udt_name = 'text' AND is_nullable = 'YES' AND column_default IS NULL;
  IF n <> 1 THEN failures := array_append(failures, 'Shift.eventId is not a nullable text without default'); END IF;

  IF rel IS NULL THEN
    failures := array_append(failures, 'table Event missing'::text);
  ELSE
    FOR rec IN SELECT * FROM (VALUES
        ('id','text',false), ('name','text',false), ('type','EventType',false), ('status','EventStatus',false),
        ('clientName','text',true), ('clientContact','text',true), ('venue','text',false), ('address','text',true),
        ('plannedStartAt','timestamptz',false), ('plannedEndAt','timestamptz',false), ('managerId','text',false),
        ('description','text',true), ('technicalRequirements','text',true), ('internalNotes','text',true),
        ('cancelledAt','timestamptz',true), ('cancelledById','text',true), ('cancelReason','text',true),
        ('version','int4',false), ('createdById','text',false), ('createdAt','timestamp',false), ('updatedAt','timestamp',false)
      ) AS v(col, udt, nullable)
    LOOP
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'Event' AND column_name = rec.col
                       AND udt_name = rec.udt AND (is_nullable = 'YES') = rec.nullable) THEN
        failures := array_append(failures, format('column Event.%s differs', rec.col));
      END IF;
    END LOOP;
    SELECT count(*) INTO n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'Event';
    IF n <> 21 THEN failures := array_append(failures, format('Event has %s columns, expected 21', n)); END IF;

    IF NOT (SELECT relrowsecurity AND NOT relforcerowsecurity AND pg_get_userbyid(relowner) = 'postgres' FROM pg_class WHERE oid = rel)
       OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = rel)
       OR EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = rel AND a.grantee = 0) THEN
      failures := array_append(failures, 'Event: RLS, owner, policy or PUBLIC privilege wrong'::text);
    END IF;
    FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      FOREACH p IN ARRAY privs LOOP
        IF has_table_privilege(r, rel, p) THEN failures := array_append(failures, format('%s has %s on Event', r, p)); END IF;
      END LOOP;
      IF has_any_column_privilege(r, rel, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        failures := array_append(failures, format('%s has a column privilege on Event', r));
      END IF;
    END LOOP;
  END IF;

  FOREACH item IN ARRAY ARRAY['Event.Event_name_chk','Event.Event_venue_chk','Event.Event_text_chk','Event.Event_interval_chk','Event.Event_version_chk','Event.Event_cancellation_chk'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = to_regclass(format('public.%I', split_part(item, '.', 1)))
                     AND conname = split_part(item, '.', 2) AND contype = 'c' AND convalidated) THEN
      failures := array_append(failures, format('CHECK %s missing', item));
    END IF;
  END LOOP;
  FOREACH item IN ARRAY ARRAY['Shift.Shift_eventId_fkey','Event.Event_managerId_fkey','Event.Event_createdById_fkey','Event.Event_cancelledById_fkey'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = to_regclass(format('public.%I', split_part(item, '.', 1)))
                     AND conname = split_part(item, '.', 2) AND contype = 'f' AND confdeltype = 'r' AND confupdtype = 'r') THEN
      failures := array_append(failures, format('foreign key %s missing or not RESTRICT', item));
    END IF;
  END LOOP;
  FOREACH item IN ARRAY ARRAY['Event_pkey','Event_plannedStartAt_idx','Event_status_plannedStartAt_idx','Event_managerId_idx','Event_createdById_idx','Event_cancelledById_idx','Shift_eventId_startsAt_idx'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass(format('public.%I', item)) AND indisvalid) THEN
      failures := array_append(failures, format('index %s missing', item));
    END IF;
  END LOOP;

  IF cardinality(failures) > 0 THEN
    RAISE EXCEPTION 'event verification failed: %', array_to_string(failures, '; ');
  END IF;
END
$verify$;

ROLLBACK;
