import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SQL_DIR = path.join(ROOT, "prisma", "sql", "equipment");
const read = (file) => readFileSync(path.join(ROOT, file), "utf8");
const readSql = (file) => readFileSync(path.join(SQL_DIR, file), "utf8");
const prisma = read("prisma/schema.prisma");
const schema = readSql("001_equipment_schema.sql");
const security = readSql("002_equipment_security.sql");
const verification = readSql("003_equipment_verify.sql");
const rollback = readSql("004_equipment_rollback.sql");
const personalTest = readSql("005_equipment_test.sql");
const stripComments = (sql) => sql.replace(/^--.*$/gm, "");
const tables = [
  "EquipmentLocation",
  "Equipment",
  "EquipmentAllocation",
  "EquipmentDamageReport",
  "EquipmentTransaction",
];
const equipmentEnums = [
  "EquipmentCategory",
  "EquipmentCondition",
  "EquipmentStatus",
  "EquipmentAllocationStatus",
  "EquipmentDamageSeverity",
  "EquipmentDamageStatus",
  "EquipmentTransactionType",
];
let passed = 0;

function check(name, condition) {
  assert.ok(condition, name);
  passed += 1;
  console.log(`PASS ${name}`);
}

function block(source, expression, name) {
  const match = source.match(expression);
  assert.ok(match, `missing ${name}`);
  return match[1];
}

function prismaEnum(name) {
  return block(prisma, new RegExp(`enum ${name} \\{([\\s\\S]*?)\\}`), `Prisma enum ${name}`)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[A-Z][A-Z0-9_]*$/.test(line));
}

function sqlEnum(name, source = schema) {
  return block(source, new RegExp(`CREATE TYPE public\\."${name}" AS ENUM \\(([\\s\\S]*?)\\);`), `SQL enum ${name}`)
    .match(/'[^']+'/g)
    .map((value) => value.slice(1, -1));
}

function prismaModel(name) {
  return block(prisma, new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\}`), `Prisma model ${name}`);
}

function sqlTable(name, source = schema) {
  return block(source, new RegExp(`CREATE TABLE public\\."${name}" \\(([\\s\\S]*?)\\n\\);`), `SQL table ${name}`);
}

function modelScalarFields(name) {
  const scalarTypes = new Set(["String", "Int", "DateTime", "Boolean", "Float", "Decimal", "BigInt", ...equipmentEnums]);
  return prismaModel(name)
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = line.match(/^\s*(\w+)\s+([A-Za-z]\w*)(\?)?(?:\s+(.+))?$/);
      if (!match || !scalarTypes.has(match[2]) || (match[4] ?? "").includes("@relation")) return [];
      const nativeType = /@db\.Timestamptz\(3\)/.test(match[4] ?? "") ? "TIMESTAMPTZ(3)" : null;
      return [{ name: match[1], type: match[2], nullable: Boolean(match[3]), nativeType }];
    });
}

function sqlColumnFields(name) {
  return sqlTable(name)
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = line.match(/^\s*"([^"]+)"\s+(.+?)(?:,)?\s*$/);
      if (!match) return [];
      const typeMatch = match[2].match(/^(TEXT|INTEGER|BOOLEAN|TIMESTAMP\(3\)|TIMESTAMPTZ\(3\)|public\."[^"]+")/);
      if (!typeMatch) return [];
      return [{
        name: match[1],
        type: typeMatch[1],
        nullable: !/\bNOT NULL\b/.test(match[2]),
      }];
    });
}

const sqlTypeForPrisma = {
  String: "TEXT",
  Int: "INTEGER",
  DateTime: "TIMESTAMP(3)",
  Boolean: "BOOLEAN",
  Float: "DOUBLE PRECISION",
  Decimal: "DECIMAL",
  BigInt: "BIGINT",
};

check("all five approved equipment tables are created", [...schema.matchAll(/CREATE TABLE public\."([^"]+)"/g)].map((m) => m[1]).sort().join() === [...tables].sort().join());
check("all equipment Prisma enums match SQL enum values", equipmentEnums.every((name) => prismaEnum(name).join() === sqlEnum(name).join()));
check("all five Prisma models have matching SQL scalar columns, types, and nullability", tables.every((name) => {
  const prismaFields = modelScalarFields(name).map(({ name: field, type, nullable, nativeType }) => ({
    name: field,
    type: nativeType ?? (equipmentEnums.includes(type) ? `public."${type}"` : sqlTypeForPrisma[type]),
    nullable,
  })).sort((a, b) => a.name.localeCompare(b.name));
  const sqlFields = sqlColumnFields(name).sort((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify(prismaFields) === JSON.stringify(sqlFields);
}));
check("all Prisma equipment foreign keys are SQL RESTRICT constraints", (() => {
  const relationCount = tables.reduce((count, name) =>
    count + (prismaModel(name).match(/@relation\([^)]*fields:\s*\[/g) ?? []).length, 0);
  return (schema.match(/ON DELETE RESTRICT/g) ?? []).length === relationCount;
})());
check("EquipmentAllocation references the existing Event model with RESTRICT actions", (
  /equipmentAllocations\s+EquipmentAllocation\[\]/.test(prismaModel("Event")) &&
  /event\s+Event\s+@relation\(fields:\s*\[eventId\],\s*references:\s*\[id\],\s*onDelete:\s*Restrict,\s*onUpdate:\s*Restrict\)/.test(prismaModel("EquipmentAllocation")) &&
  /"EquipmentAllocation_eventId_fkey"[\s\S]*?REFERENCES public\."Event" \("id"\)[\s\S]*?ON DELETE RESTRICT ON UPDATE RESTRICT/.test(sqlTable("EquipmentAllocation"))
));
check("primary keys, unique constraints, and equipment indexes are present", [
  '"Equipment_currentHolderId_idx"',
  '"Equipment_currentLocationId_idx"',
  '"EquipmentLocation_name_key" UNIQUE ("name")',
  '"Equipment_inventoryNumber_key" UNIQUE ("inventoryNumber")',
  '"EquipmentTransaction_damageReportId_key" UNIQUE ("damageReportId")',
  '"Equipment_status_category_idx"',
  '"EquipmentAllocation_event_window_idx"',
  '"EquipmentAllocation_equipment_window_idx"',
  '"EquipmentAllocation_responsibleUserId_status_idx"',
  '"EquipmentAllocation_createdById_createdAt_idx"',
  '"EquipmentDamageReport_equipmentId_status_idx"',
  '"EquipmentDamageReport_reporterId_reportedAt_idx"',
  '"EquipmentTransaction_equipmentId_createdAt_idx"',
  '"EquipmentTransaction_actorId_createdAt_idx"',
  '"EquipmentTransaction_batchId_idx"',
].every((item) => schema.includes(item)));
check("holder and location remain independent Equipment columns and foreign keys", /"currentHolderId" TEXT,[\s\S]*?"currentLocationId" TEXT/.test(sqlTable("Equipment")) && /"Equipment_currentHolderId_fkey"[\s\S]*?ON DELETE RESTRICT/.test(sqlTable("Equipment")) && /"Equipment_currentLocationId_fkey"[\s\S]*?ON DELETE RESTRICT/.test(sqlTable("Equipment")));
check("allocation supports every Prisma field and only one physical unit per Equipment row", [
  ...modelScalarFields("EquipmentAllocation").map(({ name }) => `"${name}"`),
  '"EquipmentAllocation_quantity_check" CHECK ("quantity" = 1)',
  '"EquipmentAllocation_reservation_interval_check" CHECK ("reservedUntil" > "reservedFrom")',
].every((item) => sqlTable("EquipmentAllocation").includes(item)));
check("approved individual-asset model does not add Equipment.quantity", !/\bquantity\b/.test(prismaModel("Equipment")) && !/^\s*"quantity"\s+/m.test(sqlTable("Equipment")));
const requiredEquipmentChecks = [
  '"Equipment_name_nonblank_check" CHECK (btrim("name") <> \'\')',
  '"Equipment_inventoryNumber_nonblank_check" CHECK (btrim("inventoryNumber") <> \'\')',
  '"EquipmentAllocation_version_check" CHECK ("version" >= 1)',
  '"EquipmentAllocation_cancellation_check" CHECK ("status" <> \'CANCELLED\' OR "cancelledAt" IS NOT NULL)',
  '"EquipmentDamageReport_resolution_check" CHECK ("status" <> \'RESOLVED\' OR "resolvedAt" IS NOT NULL)',
];
const normalizeSql = (source) => source.replace(/\s+/g, " ");
check("equipment CHECK constraints cover nonblank names, inventory numbers, version, cancellation, and resolution", requiredEquipmentChecks.every((item) =>
  normalizeSql(schema).includes(item) && normalizeSql(personalTest).includes(item)
));
check("reserved allocation endpoints use TIMESTAMPTZ(3) in Prisma and SQL", (
  /reservedFrom\s+DateTime\s+@db\.Timestamptz\(3\)/.test(prismaModel("EquipmentAllocation")) &&
  /reservedUntil\s+DateTime\s+@db\.Timestamptz\(3\)/.test(prismaModel("EquipmentAllocation")) &&
  /"reservedFrom" TIMESTAMPTZ\(3\) NOT NULL/.test(sqlTable("EquipmentAllocation")) &&
  /"reservedUntil" TIMESTAMPTZ\(3\) NOT NULL/.test(sqlTable("EquipmentAllocation"))
));
check("existing User and Event tables are referenced but never created or altered", !/\b(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:public\.)?"?(?:User|Event)"?\b/i.test(schema));
const revokeTables = block(
  security,
  /REVOKE ALL ON TABLE([\s\S]*?)FROM anon, authenticated, service_role, PUBLIC;/,
  "equipment table privilege revoke",
);
check("RLS is enabled and Data API table privileges are revoked on all equipment tables", tables.every((name) =>
  security.includes(`ALTER TABLE public."${name}" ENABLE ROW LEVEL SECURITY`) &&
  revokeTables.includes(`public."${name}"`)
));
check("schema and security scripts use one guarded transaction", /^\s*BEGIN;/i.test(stripComments(schema).trim()) && schema.includes("iosis_equipment_migration_guard") && security.includes("iosis_equipment_migration_guard") && /\bCOMMIT;\s*$/im.test(stripComments(security).trim()));
check("verification script is transactionally read-only", (() => {
  const statements = stripComments(verification).split(";").map((statement) => statement.trim()).filter(Boolean);
  return /^BEGIN TRANSACTION READ ONLY$/i.test(statements[0]) &&
    /^COMMIT$/i.test(statements.at(-1)) &&
    statements.slice(1, -1).every((statement) => /^SELECT\b/i.test(statement));
})());
const rollbackGuard = block(
  rollback,
  /DO \$empty_guard\$([\s\S]*?)END\s*\$empty_guard\$;/,
  "rollback empty-table guard",
);
check("rollback refuses populated tables and does not cascade", tables.every((name) =>
  rollbackGuard.includes(`FROM public."${name}"`)
) && rollback.includes("Rollback refused") && !/\bCASCADE\b/i.test(stripComments(rollback)));
const personalTestRevokeTables = block(
  personalTest,
  /REVOKE ALL ON TABLE([\s\S]*?)FROM anon, authenticated, service_role, PUBLIC;/,
  "personal test table privilege revoke",
);
const normalizedIndexes = (source) =>
  [...source.matchAll(/CREATE INDEX "[^"]+"[\s\S]*?;/g)]
    .map((match) => match[0].replace(/\s+/g, " ").trim())
    .join();
check("personal test script matches schema and applies the same RLS revokes", tables.every((name) => {
  const normalize = (sql) => sql.replace(/\s+/g, " ").trim();
  return personalTest.includes(`CREATE TABLE public."${name}"`) &&
    normalize(sqlTable(name)) === normalize(sqlTable(name, personalTest)) &&
    personalTest.includes(`ALTER TABLE public."${name}" ENABLE ROW LEVEL SECURITY`) &&
    personalTestRevokeTables.includes(`public."${name}"`);
}) && equipmentEnums.every((name) =>
  prismaEnum(name).join() === sqlEnum(name).join() &&
  sqlEnum(name).join() === sqlEnum(name, personalTest).join()
) && normalizedIndexes(schema) === normalizedIndexes(personalTest));
check("combined SQL Editor script has preconditions, lock_timeout, and one transaction", (() => {
  const sql = stripComments(personalTest);
  return /^BEGIN;/i.test(sql.trim()) &&
    (sql.match(/\bBEGIN;/gi) ?? []).length === 1 &&
    (sql.match(/\bCOMMIT;/gi) ?? []).length === 1 &&
    /SET LOCAL lock_timeout\s*=\s*'5s';/i.test(sql) &&
    /DO \$precondition\$/.test(sql) &&
    /to_regclass\('public\."Event"'\)/.test(sql);
})());
check("SQL verification reports Event foreign-key update action and check definitions", (
  verification.includes("rc.update_rule") &&
  verification.includes("pg_get_constraintdef") &&
  verification.includes("EquipmentAllocation_eventId_fkey")
));
check("verification checks privileges supported by the target PostgreSQL version", verification.includes("server_version_num") && verification.includes(">= 170000") && verification.includes("'MAINTAIN'"));
check("equipment SQL scripts contain no connection strings or credential assignments", !/(?:postgres(?:ql)?:\/\/|password\s*[:=]\s*['"][^'"]+|service[_-]?role[_-]?key\s*[:=])/i.test([schema, security, verification, rollback, personalTest].join("\n")));

console.log(`\n${passed} Equipment SQL checks passed.`);
