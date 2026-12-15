-- This file must follow 001_equipment_schema.sql in the same PostgreSQL
-- session. It verifies the schema transaction guard, applies the existing
-- Supabase Data API security pattern, then commits both schema and security.
-- RLS is enabled without policies; non-owner API roles cannot access these rows.

DO $guard$
BEGIN
  IF to_regclass('pg_temp.iosis_equipment_migration_guard') IS NULL THEN
    RAISE EXCEPTION
      'Run 001_equipment_schema.sql and 002_equipment_security.sql together in the same session.';
  END IF;
END
$guard$;

ALTER TABLE public."EquipmentLocation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."Equipment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."EquipmentAllocation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."EquipmentDamageReport" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."EquipmentTransaction" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public."EquipmentLocation",
  public."Equipment",
  public."EquipmentAllocation",
  public."EquipmentDamageReport",
  public."EquipmentTransaction"
FROM anon, authenticated, service_role, PUBLIC;

COMMIT;
