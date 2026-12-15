-- Personal Supabase SQL Editor test script.
-- Select the personal development project, review the entire script, then run
-- it as one batch. Do not run this against the shared or production project.
--
-- This is the combined, single-transaction equivalent of 001_equipment_schema.sql
-- and 002_equipment_security.sql. It creates new equipment objects only and
-- does not alter existing rows or tables. eventId remains an unlinked scalar.
--
-- Prerequisites:
--   * public."User" exists with a TEXT "id" primary key.
--   * The equipment tables and equipment enum types do not already exist.
--   * Roles anon, authenticated, and service_role exist (as in Supabase).
--   * The SQL Editor role can create objects in public, enable RLS, and revoke
--     privileges on the new tables.

BEGIN;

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
  "reservedFrom" TIMESTAMP(3) NOT NULL,
  "reservedUntil" TIMESTAMP(3) NOT NULL,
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

CREATE INDEX "EquipmentAllocation_eventId_status_reservedFrom_reservedUntil_idx"
  ON public."EquipmentAllocation" ("eventId", "status", "reservedFrom", "reservedUntil");
CREATE INDEX "EquipmentAllocation_equipmentId_status_reservedFrom_reservedUntil_idx"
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
