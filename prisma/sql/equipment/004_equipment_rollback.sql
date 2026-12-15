-- DESTRUCTIVE rollback for 001_equipment_schema.sql and
-- 002_equipment_security.sql.
--
-- This drops the five equipment tables and seven equipment enum types. The
-- script locks the tables and refuses to proceed if ANY equipment rows exist.
-- Dropping populated equipment tables would permanently delete equipment,
-- allocations, damage reports, and transaction history. For populated tables,
-- stop and use an approved backup/archival and recovery plan instead.
--
-- No existing application tables are dropped or modified. Do not add CASCADE.

BEGIN;

LOCK TABLE
  public."EquipmentTransaction",
  public."EquipmentDamageReport",
  public."EquipmentAllocation",
  public."Equipment",
  public."EquipmentLocation"
IN ACCESS EXCLUSIVE MODE;

DO $empty_guard$
BEGIN
  IF EXISTS (SELECT 1 FROM public."EquipmentLocation")
     OR EXISTS (SELECT 1 FROM public."Equipment")
     OR EXISTS (SELECT 1 FROM public."EquipmentAllocation")
     OR EXISTS (SELECT 1 FROM public."EquipmentDamageReport")
     OR EXISTS (SELECT 1 FROM public."EquipmentTransaction") THEN
    RAISE EXCEPTION
      'Rollback refused: equipment tables contain data. Use an approved backup/archival and recovery plan.';
  END IF;
END
$empty_guard$;

DROP TABLE
  public."EquipmentTransaction",
  public."EquipmentDamageReport",
  public."EquipmentAllocation",
  public."Equipment",
  public."EquipmentLocation";

DROP TYPE
  public."EquipmentTransactionType",
  public."EquipmentDamageStatus",
  public."EquipmentDamageSeverity",
  public."EquipmentAllocationStatus",
  public."EquipmentStatus",
  public."EquipmentCondition",
  public."EquipmentCategory";

COMMIT;
