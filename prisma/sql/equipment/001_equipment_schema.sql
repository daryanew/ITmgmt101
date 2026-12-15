-- IOSIS Equipment Management schema.
-- Run this file followed by 002_equipment_security.sql in the SAME PostgreSQL
-- session. This file begins the transaction; 002 verifies the temporary guard
-- and commits it. Use a fail-fast SQL runner so any error leaves the transaction
-- uncommitted and rolled back when the session closes.
--
-- Only new equipment enum types and tables are created. The existing User table
-- and Event table are referenced but are not altered. Equipment rows represent
-- individual physical assets; allocations link those rows to existing Events.

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $precondition$
BEGIN
  IF to_regclass('public."User"') IS NULL OR to_regclass('public."Event"') IS NULL THEN
    RAISE EXCEPTION 'precondition failed: public."User" and public."Event" must exist';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public."User"') AND attname = 'id'
      AND NOT attisdropped AND format_type(atttypid, atttypmod) = 'text'
  ) OR NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass('public."Event"') AND attname = 'id'
      AND NOT attisdropped AND format_type(atttypid, atttypmod) = 'text'
  ) THEN
    RAISE EXCEPTION 'precondition failed: User.id and Event.id must be TEXT';
  END IF;
END
$precondition$;

-- Transaction guard ensures the schema and security scripts run together.
CREATE TEMP TABLE iosis_equipment_migration_guard (
  guard_value BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (guard_value)
) ON COMMIT DROP;

INSERT INTO iosis_equipment_migration_guard (guard_value) VALUES (TRUE);

CREATE TYPE public."EquipmentCategory" AS ENUM (
  'SOUND',
  'LIGHTING',
  'VIDEO',
  'STAGE'
);

CREATE TYPE public."EquipmentCondition" AS ENUM (
  'GOOD',
  'FAIR',
  'NEEDS_REPAIR'
);

CREATE TYPE public."EquipmentStatus" AS ENUM (
  'AVAILABLE',
  'IN_USE',
  'MAINTENANCE'
);

CREATE TYPE public."EquipmentAllocationStatus" AS ENUM (
  'RESERVED',
  'CHECKED_OUT',
  'RETURNED',
  'CANCELLED'
);

CREATE TYPE public."EquipmentDamageSeverity" AS ENUM (
  'MINOR',
  'MODERATE',
  'SEVERE'
);

CREATE TYPE public."EquipmentDamageStatus" AS ENUM (
  'OPEN',
  'IN_REPAIR',
  'RESOLVED',
  'DISMISSED'
);

CREATE TYPE public."EquipmentTransactionType" AS ENUM (
  'REGISTRATION',
  'CHECKOUT',
  'CHECKIN',
  'TRANSFER',
  'ALLOCATION_RESERVED',
  'ALLOCATION_CANCELLED',
  'DAMAGE_REPORTED',
  'DAMAGE_RESOLVED'
);

CREATE TABLE public."EquipmentLocation" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "EquipmentLocation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EquipmentLocation_name_key" UNIQUE ("name")
);

CREATE TABLE public."Equipment" (
  "id" TEXT NOT NULL,
  "inventoryNumber" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "category" public."EquipmentCategory" NOT NULL,
  "brand" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "serialNumber" TEXT,
  "condition" public."EquipmentCondition" NOT NULL,
  "status" public."EquipmentStatus" NOT NULL DEFAULT 'AVAILABLE',
  "currentHolderId" TEXT,
  "currentLocationId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "Equipment_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "Equipment_inventoryNumber_key" UNIQUE ("inventoryNumber"),
  CONSTRAINT "Equipment_inventoryNumber_nonblank_check" CHECK (btrim("inventoryNumber") <> ''),
  CONSTRAINT "Equipment_name_nonblank_check" CHECK (btrim("name") <> ''),
  CONSTRAINT "Equipment_currentHolderId_fkey"
    FOREIGN KEY ("currentHolderId")
    REFERENCES public."User" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "Equipment_currentLocationId_fkey"
    FOREIGN KEY ("currentLocationId")
    REFERENCES public."EquipmentLocation" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE public."EquipmentAllocation" (
  "id" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "equipmentId" TEXT NOT NULL,
  "responsibleUserId" TEXT,
  "quantity" INTEGER NOT NULL DEFAULT 1,
  "status" public."EquipmentAllocationStatus" NOT NULL DEFAULT 'RESERVED',
  "reservedFrom" TIMESTAMPTZ(3) NOT NULL,
  "reservedUntil" TIMESTAMPTZ(3) NOT NULL,
  "notes" TEXT,
  "cancelledAt" TIMESTAMP(3),
  "cancelledById" TEXT,
  "cancellationReason" TEXT,
  "version" INTEGER NOT NULL DEFAULT 1,
  "createdById" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "EquipmentAllocation_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EquipmentAllocation_quantity_check" CHECK ("quantity" = 1),
  CONSTRAINT "EquipmentAllocation_reservation_interval_check" CHECK ("reservedUntil" > "reservedFrom"),
  CONSTRAINT "EquipmentAllocation_version_check" CHECK ("version" >= 1),
  CONSTRAINT "EquipmentAllocation_cancellation_check"
    CHECK ("status" <> 'CANCELLED' OR "cancelledAt" IS NOT NULL),
  CONSTRAINT "EquipmentAllocation_eventId_fkey"
    FOREIGN KEY ("eventId")
    REFERENCES public."Event" ("id")
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT "EquipmentAllocation_equipmentId_fkey"
    FOREIGN KEY ("equipmentId")
    REFERENCES public."Equipment" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentAllocation_responsibleUserId_fkey"
    FOREIGN KEY ("responsibleUserId")
    REFERENCES public."User" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentAllocation_cancelledById_fkey"
    FOREIGN KEY ("cancelledById")
    REFERENCES public."User" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentAllocation_createdById_fkey"
    FOREIGN KEY ("createdById")
    REFERENCES public."User" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE public."EquipmentDamageReport" (
  "id" TEXT NOT NULL,
  "equipmentId" TEXT NOT NULL,
  "reporterId" TEXT NOT NULL,
  "resolvedById" TEXT,
  "description" TEXT NOT NULL,
  "severity" public."EquipmentDamageSeverity" NOT NULL,
  "status" public."EquipmentDamageStatus" NOT NULL DEFAULT 'OPEN',
  "reportedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolvedAt" TIMESTAMP(3),
  "resolutionNotes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,

  CONSTRAINT "EquipmentDamageReport_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EquipmentDamageReport_resolution_check"
    CHECK ("status" <> 'RESOLVED' OR "resolvedAt" IS NOT NULL),
  CONSTRAINT "EquipmentDamageReport_equipmentId_fkey"
    FOREIGN KEY ("equipmentId")
    REFERENCES public."Equipment" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentDamageReport_reporterId_fkey"
    FOREIGN KEY ("reporterId")
    REFERENCES public."User" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentDamageReport_resolvedById_fkey"
    FOREIGN KEY ("resolvedById")
    REFERENCES public."User" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE public."EquipmentTransaction" (
  "id" TEXT NOT NULL,
  "equipmentId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "type" public."EquipmentTransactionType" NOT NULL,
  "fromHolderId" TEXT,
  "toHolderId" TEXT,
  "fromLocationId" TEXT,
  "toLocationId" TEXT,
  "statusBefore" public."EquipmentStatus",
  "statusAfter" public."EquipmentStatus",
  "conditionBefore" public."EquipmentCondition",
  "conditionAfter" public."EquipmentCondition",
  "quantity" INTEGER NOT NULL DEFAULT 1,
  "allocationId" TEXT,
  "damageReportId" TEXT,
  "batchId" TEXT,
  "notes" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "EquipmentTransaction_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "EquipmentTransaction_damageReportId_key" UNIQUE ("damageReportId"),
  CONSTRAINT "EquipmentTransaction_equipmentId_fkey"
    FOREIGN KEY ("equipmentId")
    REFERENCES public."Equipment" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentTransaction_actorId_fkey"
    FOREIGN KEY ("actorId")
    REFERENCES public."User" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentTransaction_fromHolderId_fkey"
    FOREIGN KEY ("fromHolderId")
    REFERENCES public."User" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentTransaction_toHolderId_fkey"
    FOREIGN KEY ("toHolderId")
    REFERENCES public."User" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentTransaction_fromLocationId_fkey"
    FOREIGN KEY ("fromLocationId")
    REFERENCES public."EquipmentLocation" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentTransaction_toLocationId_fkey"
    FOREIGN KEY ("toLocationId")
    REFERENCES public."EquipmentLocation" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentTransaction_allocationId_fkey"
    FOREIGN KEY ("allocationId")
    REFERENCES public."EquipmentAllocation" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "EquipmentTransaction_damageReportId_fkey"
    FOREIGN KEY ("damageReportId")
    REFERENCES public."EquipmentDamageReport" ("id")
    ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "Equipment_currentHolderId_idx"
  ON public."Equipment" ("currentHolderId");
CREATE INDEX "Equipment_currentLocationId_idx"
  ON public."Equipment" ("currentLocationId");
CREATE INDEX "Equipment_status_category_idx"
  ON public."Equipment" ("status", "category");

CREATE INDEX "EquipmentAllocation_event_window_idx"
  ON public."EquipmentAllocation" ("eventId", "status", "reservedFrom", "reservedUntil");
CREATE INDEX "EquipmentAllocation_equipment_window_idx"
  ON public."EquipmentAllocation" ("equipmentId", "status", "reservedFrom", "reservedUntil");
CREATE INDEX "EquipmentAllocation_responsibleUserId_status_idx"
  ON public."EquipmentAllocation" ("responsibleUserId", "status");
CREATE INDEX "EquipmentAllocation_createdById_createdAt_idx"
  ON public."EquipmentAllocation" ("createdById", "createdAt");

CREATE INDEX "EquipmentDamageReport_equipmentId_status_idx"
  ON public."EquipmentDamageReport" ("equipmentId", "status");
CREATE INDEX "EquipmentDamageReport_reporterId_reportedAt_idx"
  ON public."EquipmentDamageReport" ("reporterId", "reportedAt");

CREATE INDEX "EquipmentTransaction_equipmentId_createdAt_idx"
  ON public."EquipmentTransaction" ("equipmentId", "createdAt");
CREATE INDEX "EquipmentTransaction_actorId_createdAt_idx"
  ON public."EquipmentTransaction" ("actorId", "createdAt");
CREATE INDEX "EquipmentTransaction_batchId_idx"
  ON public."EquipmentTransaction" ("batchId");
