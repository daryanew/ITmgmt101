-- =============================================================================
-- Attendance verification 006 - READ-ONLY, after 005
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
  t    text;
  r    text;
  p    text;
  item text;
  rel  regclass;
  n    bigint;
  privs text[] := ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'];
BEGIN
  IF current_setting('server_version_num')::int >= 170000 THEN
    privs := array_append(privs, 'MAINTAIN');
  END IF;

  FOR rec IN SELECT * FROM (VALUES
      ('AssignmentStatus', ARRAY['TODO','IN_PROGRESS','DONE','CANCELLED','NOT_PERFORMED']),
      ('AttendanceOutcome', ARRAY['FULL_ATTENDANCE','PARTIAL_ATTENDANCE','NO_SHOW','EXCUSED_ABSENCE']),
      ('AttendanceSource', ARRAY['MANAGER_RECORDED','EMPLOYEE_REPORT_APPROVED','EMPLOYEE_REPORT_CORRECTED']),
      ('AttendanceCorrectionReason', ARRAY['DATA_ENTRY_ERROR','LATE_INFORMATION','TIMESHEET_RECONCILIATION','EMPLOYEE_CLARIFICATION','OTHER']),
      ('WorkReportStatus', ARRAY['SUBMITTED','RETURNED','SUPERSEDED','APPROVED','CORRECTED']),
      ('WorkReportReturnReason', ARRAY['TIMES_UNCLEAR','MISSING_BREAKS','TRAVEL_UNCLEAR','OTHER'])
    ) AS v(type_name, labels)
  LOOP
    IF (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder)
        FROM pg_type ty JOIN pg_namespace ns ON ns.oid = ty.typnamespace JOIN pg_enum e ON e.enumtypid = ty.oid
        WHERE ns.nspname = 'public' AND ty.typname = rec.type_name) IS DISTINCT FROM rec.labels THEN
      failures := array_append(failures, format('enum %s labels differ', rec.type_name));
    END IF;
  END LOOP;

  SELECT count(*) INTO n FROM information_schema.columns
  WHERE table_schema = 'public' AND table_name = 'Assignment' AND column_name = 'withdrawal'
    AND udt_name = 'bool' AND is_nullable = 'YES' AND column_default IS NULL;
  IF n <> 1 THEN failures := array_append(failures, 'Assignment.withdrawal is not a nullable boolean without default'); END IF;

  FOREACH t IN ARRAY ARRAY['WorkReport','AttendanceRecord','AttendanceRevision'] LOOP
    rel := to_regclass(format('public.%I', t));
    IF rel IS NULL THEN
      failures := array_append(failures, format('table %s missing', t));
      CONTINUE;
    END IF;
    IF NOT (SELECT relrowsecurity AND NOT relforcerowsecurity AND pg_get_userbyid(relowner) = 'postgres' FROM pg_class WHERE oid = rel)
       OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = rel)
       OR EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a WHERE c.oid = rel AND a.grantee = 0) THEN
      failures := array_append(failures, format('%s: RLS, owner, policy or PUBLIC privilege wrong', t));
    END IF;
    FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      FOREACH p IN ARRAY privs LOOP
        IF has_table_privilege(r, rel, p) THEN failures := array_append(failures, format('%s has %s on %s', r, p, t)); END IF;
      END LOOP;
      IF has_any_column_privilege(r, rel, 'SELECT, INSERT, UPDATE, REFERENCES') THEN
        failures := array_append(failures, format('%s has a column privilege on %s', r, t));
      END IF;
    END LOOP;
  END LOOP;

  FOREACH item IN ARRAY ARRAY['Assignment.Assignment_lifecycle_chk','Assignment.Assignment_withdrawal_chk','WorkReport.WorkReport_version_chk','WorkReport.WorkReport_interval_chk','WorkReport.WorkReport_minutes_chk','WorkReport.WorkReport_text_chk','WorkReport.WorkReport_review_chk','WorkReport.WorkReport_return_chk','AttendanceRecord.AttendanceRecord_outcome_chk','AttendanceRecord.AttendanceRecord_minutes_chk','AttendanceRecord.AttendanceRecord_source_chk','AttendanceRevision.AttendanceRevision_revision_chk','AttendanceRevision.AttendanceRevision_reason_chk','AttendanceRevision.AttendanceRevision_snapshot_chk'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = to_regclass(format('public.%I', split_part(item, '.', 1)))
                     AND conname = split_part(item, '.', 2) AND contype = 'c' AND convalidated) THEN
      failures := array_append(failures, format('CHECK %s missing', item));
    END IF;
  END LOOP;
  FOREACH item IN ARRAY ARRAY['WorkReport.WorkReport_assignmentId_fkey','WorkReport.WorkReport_submittedById_fkey','WorkReport.WorkReport_reviewedById_fkey','AttendanceRecord.AttendanceRecord_assignmentId_fkey','AttendanceRecord.AttendanceRecord_sourceReportId_assignmentId_fkey','AttendanceRecord.AttendanceRecord_confirmedById_fkey','AttendanceRecord.AttendanceRecord_createdById_fkey','AttendanceRevision.AttendanceRevision_attendanceRecordId_fkey','AttendanceRevision.AttendanceRevision_actorId_fkey'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = to_regclass(format('public.%I', split_part(item, '.', 1)))
                     AND conname = split_part(item, '.', 2) AND contype = 'f' AND confdeltype = 'r' AND confupdtype = 'r') THEN
      failures := array_append(failures, format('foreign key %s missing or not RESTRICT', item));
    END IF;
  END LOOP;
  FOREACH item IN ARRAY ARRAY['WorkReport_status_submittedAt_idx','WorkReport_submittedById_idx','WorkReport_reviewedById_idx','WorkReport_assignmentId_version_key','WorkReport_id_assignmentId_key','AttendanceRecord_assignmentId_key','AttendanceRecord_actualStartAt_idx','AttendanceRecord_sourceReportId_assignmentId_idx','AttendanceRecord_confirmedById_idx','AttendanceRecord_createdById_idx','AttendanceRevision_actorId_idx','AttendanceRevision_attendanceRecordId_revision_key','WorkReport_one_submitted'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass(format('public.%I', item)) AND indisvalid) THEN
      failures := array_append(failures, format('index %s missing', item));
    END IF;
  END LOOP;
  IF to_regclass('public."Assignment_active_team_lead"') IS NULL
     OR position('NOT_PERFORMED' IN pg_get_indexdef('public."Assignment_active_team_lead"'::regclass)) = 0 THEN
    failures := array_append(failures, 'Team Lead index does not release NOT_PERFORMED rows');
  END IF;
  IF to_regclass('public."Assignment_active_shift_assignee"') IS NULL
     OR position('NOT_PERFORMED' IN pg_get_indexdef('public."Assignment_active_shift_assignee"'::regclass)) <> 0 THEN
    failures := array_append(failures, 'the one-assignment-per-person index changed');
  END IF;

  -- A rule across two tables, which no constraint can express.
  SELECT count(*) INTO n FROM public."Assignment" a
  WHERE a.status = 'NOT_PERFORMED' AND NOT EXISTS (
    SELECT 1 FROM public."AttendanceRecord" x WHERE x."assignmentId" = a.id AND x.outcome IN ('NO_SHOW', 'EXCUSED_ABSENCE'));
  IF n <> 0 THEN failures := array_append(failures, format('%s NOT_PERFORMED assignments without an absence record', n)); END IF;

  IF cardinality(failures) > 0 THEN
    RAISE EXCEPTION 'attendance verification failed: %', array_to_string(failures, '; ');
  END IF;
END
$verify$;

ROLLBACK;
