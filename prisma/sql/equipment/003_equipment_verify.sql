-- Read-only verification of the Equipment Management schema and security.
-- Run after 001_equipment_schema.sql and 002_equipment_security.sql commit.

BEGIN TRANSACTION READ ONLY;

-- Each row should show table_exists=true, rls_enabled=true, and all
-- *_no_*_privileges=true.
SELECT
  expected.table_name,
  table_class.oid IS NOT NULL AS table_exists,
  COALESCE(table_class.relrowsecurity, FALSE) AS rls_enabled,
  NOT EXISTS (
    SELECT 1
    FROM unnest(
      ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']::TEXT[]
      || CASE
           WHEN current_setting('server_version_num')::INTEGER >= 170000
             THEN ARRAY['MAINTAIN']::TEXT[]
           ELSE ARRAY[]::TEXT[]
         END
    ) AS p(privilege_name)
    WHERE has_table_privilege('anon', table_class.oid, p.privilege_name)
  ) AS anon_no_table_privileges,
  NOT has_any_column_privilege(
    'anon',
    table_class.oid,
    'SELECT,INSERT,UPDATE,REFERENCES'
  ) AS anon_no_column_privileges,
  NOT EXISTS (
    SELECT 1
    FROM unnest(
      ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']::TEXT[]
      || CASE
           WHEN current_setting('server_version_num')::INTEGER >= 170000
             THEN ARRAY['MAINTAIN']::TEXT[]
           ELSE ARRAY[]::TEXT[]
         END
    ) AS p(privilege_name)
    WHERE has_table_privilege(
      'authenticated',
      table_class.oid,
      p.privilege_name
    )
  ) AS authenticated_no_table_privileges,
  NOT has_any_column_privilege(
    'authenticated',
    table_class.oid,
    'SELECT,INSERT,UPDATE,REFERENCES'
  ) AS authenticated_no_column_privileges,
  NOT EXISTS (
    SELECT 1
    FROM unnest(
      ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']::TEXT[]
      || CASE
           WHEN current_setting('server_version_num')::INTEGER >= 170000
             THEN ARRAY['MAINTAIN']::TEXT[]
           ELSE ARRAY[]::TEXT[]
         END
    ) AS p(privilege_name)
    WHERE has_table_privilege('service_role', table_class.oid, p.privilege_name)
  ) AS service_role_no_table_privileges,
  NOT has_any_column_privilege(
    'service_role',
    table_class.oid,
    'SELECT,INSERT,UPDATE,REFERENCES'
  ) AS service_role_no_column_privileges
FROM (
  VALUES
    ('EquipmentLocation'),
    ('Equipment'),
    ('EquipmentAllocation'),
    ('EquipmentDamageReport'),
    ('EquipmentTransaction')
) AS expected(table_name)
LEFT JOIN pg_class AS table_class
  ON table_class.relnamespace = 'public'::regnamespace
 AND table_class.relname = expected.table_name
 AND table_class.relkind = 'r'
ORDER BY expected.table_name;

-- Review all columns, nullability, and defaults against schema.prisma.
SELECT
  table_name,
  column_name,
  data_type,
  is_nullable,
  column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN (
    'EquipmentLocation',
    'Equipment',
    'EquipmentAllocation',
    'EquipmentDamageReport',
    'EquipmentTransaction'
  )
ORDER BY table_name, ordinal_position;

-- Review primary keys, unique constraints, and foreign-key actions.
SELECT
  tc.table_name,
  tc.constraint_name,
  tc.constraint_type,
  rc.delete_rule,
  rc.update_rule,
  pg_get_constraintdef(pc.oid, TRUE) AS constraint_definition,
  pc.convalidated AS constraint_validated
FROM information_schema.table_constraints AS tc
LEFT JOIN information_schema.referential_constraints AS rc
  ON rc.constraint_catalog = tc.constraint_catalog
 AND rc.constraint_schema = tc.constraint_schema
 AND rc.constraint_name = tc.constraint_name
LEFT JOIN pg_constraint AS pc
  ON pc.conrelid = to_regclass(format('public.%I', tc.table_name))
 AND pc.conname = tc.constraint_name
WHERE tc.constraint_schema = 'public'
  AND tc.table_name IN (
    'EquipmentLocation',
    'Equipment',
    'EquipmentAllocation',
    'EquipmentDamageReport',
    'EquipmentTransaction'
  )
ORDER BY tc.table_name, tc.constraint_type, tc.constraint_name;

-- Confirm the allocation-to-Event foreign key is restrictive in both directions.
SELECT
  conname AS constraint_name,
  confdeltype = 'r' AS delete_restrict,
  confupdtype = 'r' AS update_restrict,
  convalidated AS constraint_validated,
  pg_get_constraintdef(oid, TRUE) AS constraint_definition
FROM pg_constraint
WHERE conrelid = 'public."EquipmentAllocation"'::regclass
  AND conname = 'EquipmentAllocation_eventId_fkey'
  AND contype = 'f';

-- Review indexes, including the inventory-number and location-name uniques.
SELECT
  tablename,
  indexname,
  indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename IN (
    'EquipmentLocation',
    'Equipment',
    'EquipmentAllocation',
    'EquipmentDamageReport',
    'EquipmentTransaction'
  )
ORDER BY tablename, indexname;

COMMIT;
