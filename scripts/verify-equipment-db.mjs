// Writes synthetic rows only to the guarded local migration-test database.
// The database must already contain the equipment schema/security objects;
// this verifier never applies migrations or reads .env.
// Usage: npm run db:equipment:verify -- --local iosis_migration_test --allow-writes

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import { resolveSuiteTarget } from "./lib/db-suite-target.mjs";
import { redact, secretsOf } from "./lib/db-target-guard.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATABASE = process.argv[process.argv.indexOf("--local") + 1];
const REQUIRED_DATABASE = "iosis_migration_test";
const HOUR = 60 * 60 * 1000;

function refuse(message) {
  console.error(`REFUSED: ${message}`);
  process.exit(2);
}

if (!process.argv.includes("--allow-writes")) refuse("equipment database tests write synthetic rows and need --allow-writes.");
if (!process.argv.includes("--local") || DATABASE !== REQUIRED_DATABASE) {
  refuse(`only the isolated local ${REQUIRED_DATABASE} database is allowed; shared and Supabase databases are never valid targets.`);
}

const decision = resolveSuiteTarget({ argv: process.argv, env: process.env, purpose: "write-test" });
if (!decision.ok) refuse(`local target guard:\n  - ${decision.reasons.join("\n  - ")}`);
if (process.argv.includes("--dry-run")) {
  console.log("dry run: isolated local target guard passed; no connection opened.");
  process.exit(0);
}

async function main(url) {
  const { PrismaClient } = await import("@prisma/client");
  const limitedUrl = new URL(url);
  limitedUrl.searchParams.set("connection_limit", "4");
  limitedUrl.searchParams.set("pool_timeout", "30");
  const options = { datasourceUrl: limitedUrl.toString() };
  const admin = new PrismaClient(options);
  const observer = new PrismaClient(options);
  const clientA = new PrismaClient(options);
  const clientB = new PrismaClient(options);
  const context = new AsyncLocalStorage();
  const secrets = [...secretsOf(url), decodeURIComponent(new URL(url).password)];
  const clean = (value) => redact(String(value), secrets).slice(0, 300);
  const results = [];
  const equipmentIds = [];
  const userIds = [];
  const eventIds = [];
  const locationNames = [];
  const runId = randomBytes(5).toString("hex");
  const prefix = `eqtest_${runId}_`;
  const telegramPrefix = `dev-itest-equipment-${runId}-`;
  const check = (name, value, detail = "") => {
    results.push({ name, ok: Boolean(value), detail: clean(detail) });
  };
  const isCheckConstraintViolation = (error) =>
    error?.code === "P2004" || (error instanceof Error && /code: "23514"/.test(error.message));
  const isForeignKeyViolation = (error) =>
    error?.code === "P2003" ||
    error?.meta?.code === "23503" ||
    (error instanceof Error && /23503/.test(error.message));
  async function expectCheckViolation(name, attempt, countRows) {
    const before = await countRows();
    let error;
    try {
      await attempt();
    } catch (caught) {
      error = caught;
    }
    const unchanged = await countRows() === before;
    const rejected = isCheckConstraintViolation(error) && unchanged;
    check(
      name,
      rejected,
      rejected ? "" : error?.code ?? `${error?.name ?? "no error code"}: ${error?.message ?? "constraint did not reject the row"}`,
    );
  }
  async function expectForeignKeyViolation(name, attempt) {
    let error;
    try {
      await attempt();
    } catch (caught) {
      error = caught;
    }
    const rejected = isForeignKeyViolation(error);
    check(
      name,
      rejected,
      rejected
        ? ""
        : error
          ? `${error.code ?? error.name} ${error.meta?.code ?? ""}: ${error.message}`
          : "foreign key did not reject the operation",
    );
  }

  globalThis.__equipmentDb = (key) => {
    const current = context.getStore();
    const client = current?.client ?? admin;
    if (key !== "$transaction") return client[key];
    return async (callback, txOptions) => client.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '8s'`;
      if (current) current.pid = Number((await tx.$queryRaw`SELECT pg_backend_pid() AS pid`)[0].pid);
      try {
        return await callback(tx);
      } finally {
        if (current?.gate) await current.gate();
      }
    }, txOptions);
  };

  registerHooks({
    resolve(specifier, ctx, nextResolve) {
      const stubs = {
        "@/lib/prisma": `export const prisma = new Proxy({}, { get: (_, key) => globalThis.__equipmentDb(key) });`,
        "@/lib/auth/authorize": `
          export class AuthorizationError extends Error {
            constructor(status, message) { super(message); this.name = "AuthorizationError"; this.status = status; }
          }
          export async function recordAudit(client, actor, entry) {
            await client.auditEvent.create({ data: {
              actorId: actor.id, action: entry.action, entityType: entry.entityType,
              entityId: entry.entityId, metadata: entry.metadata
            }});
          }
          export function authorizationErrorResponse() { return null; }
        `,
        "next/server": `export const NextResponse = { json(body, init) { return { body, status: init?.status ?? 200 }; } };`,
      };
      if (Object.hasOwn(stubs, specifier)) {
        return { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true };
      }
      if (specifier.startsWith("@/")) {
        return { url: pathToFileURL(path.join(ROOT, "src", `${specifier.slice(2)}.ts`)).href, shortCircuit: true };
      }
      try {
        return nextResolve(specifier, ctx);
      } catch (error) {
        if (specifier.startsWith(".") && !path.extname(specifier)) return nextResolve(`${specifier}.ts`, ctx);
        throw error;
      }
    },
  });

  const { EquipmentOperationError, checkoutEquipment, reserveEquipmentAllocation } =
    await import(pathToFileURL(path.join(ROOT, "src/lib/equipment/service.ts")).href);
  const tables = ["User", "AuthSession", "Event", "AuditEvent", "EquipmentLocation", "Equipment", "EquipmentAllocation", "EquipmentTransaction", "EquipmentDamageReport"];
  async function snapshot() {
    const state = {};
    for (const table of tables) {
      const [row] = await admin.$queryRawUnsafe(
        `SELECT count(*)::int AS count, md5(COALESCE(string_agg(to_jsonb(t)::text, '|' ORDER BY to_jsonb(t)::text), '')) AS hash FROM public."${table}" t`,
      );
      state[table] = `${row.count}:${row.hash}`;
    }
    return state;
  }
  const baseline = await snapshot();
  const managerId = `${prefix}manager`;
  const workerId = `${prefix}worker`;
  const manager = { id: managerId, role: "MANAGER" };
  const worker = { id: workerId, role: "WORKER" };
  const eventId = `event_${runId}`;
  const start = new Date("2036-06-01T10:00:00.000Z");
  const end = new Date(start.getTime() + 4 * HOUR);
  const allocationInput = (equipmentId, reservedFrom = start, reservedUntil = end) => ({
    eventId,
    equipmentId,
    responsibleUserId: workerId,
    quantity: 1,
    reservedFrom,
    reservedUntil,
    notes: null,
  });

  async function createEquipment(suffix) {
    const locationName = `${prefix}${suffix}_location`;
    locationNames.push(locationName);
    const location = await admin.equipmentLocation.create({ data: { name: locationName } });
    const equipment = await admin.equipment.create({
      data: {
        inventoryNumber: `${prefix}${suffix}`,
        name: `Equipment ${suffix}`,
        category: "SOUND",
        brand: "Test",
        model: "Synthetic",
        condition: "GOOD",
        status: "AVAILABLE",
        currentLocationId: location.id,
      },
    });
    equipmentIds.push(equipment.id);
    return equipment;
  }

  function gate() {
    let reached;
    let release;
    const atGate = new Promise((resolve) => (reached = resolve));
    const open = new Promise((resolve) => (release = resolve));
    return { atGate, release, wait: async () => { reached(); await open; } };
  }
  async function waitUntilBlocked(waiter, holderPid) {
    const until = Date.now() + 8_000;
    while (Date.now() < until) {
      if (waiter.pid && holderPid) {
        const [row] = await observer.$queryRaw`SELECT pg_blocking_pids(${waiter.pid}::int) AS blockers`;
        if ((row.blockers ?? []).map(Number).includes(holderPid)) return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return false;
  }
  async function race(name, firstOperation, secondOperation) {
    const hold = gate();
    const firstContext = { client: clientA, gate: hold.wait, pid: null };
    const first = context.run(firstContext, firstOperation);
    try {
      await Promise.race([
        hold.atGate,
        first.then(() => { throw new Error(`${name}: first operation did not reach its transaction gate`); }),
      ]);
      const secondContext = { client: clientB, gate: undefined, pid: null };
      const second = context.run(secondContext, secondOperation);
      const blocked = await waitUntilBlocked(secondContext, firstContext.pid);
      hold.release();
      const outcomes = await Promise.allSettled([first, second]);
      check(`${name}: PostgreSQL observed the second transaction blocked`, blocked);
      return outcomes;
    } catch (error) {
      hold.release();
      await Promise.allSettled([first]);
      throw error;
    }
  }

  try {
    const targetRows = await admin.$queryRaw`
      SELECT host(inet_server_addr()) AS host, inet_server_port() AS port,
             current_database() AS database, current_setting('server_version_num')::int AS version
    `;
    check("connected only to the guarded local test database", targetRows[0]?.host === "127.0.0.1" && Number(targetRows[0]?.port) === 54329 && targetRows[0]?.database === REQUIRED_DATABASE);

    const protectedTables = await admin.$queryRaw`
      SELECT c.relname, c.relrowsecurity
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname IN ('EquipmentLocation', 'Equipment', 'EquipmentAllocation', 'EquipmentDamageReport', 'EquipmentTransaction')
      ORDER BY c.relname
    `;
    check("RLS is enabled on all five equipment tables", protectedTables.length === 5 && protectedTables.every((row) => row.relrowsecurity));
    const roleNames = ["anon", "authenticated", "service_role"];
    const presentRoles = await admin.$queryRaw`SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')`;
    check("Supabase Data API roles exist in the isolated database", presentRoles.length === roleNames.length);
    if (presentRoles.length === roleNames.length) {
      const privileges = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
      if (targetRows[0].version >= 170000) privileges.push("MAINTAIN");
      const denied = [];
      for (const table of protectedTables) {
        const [{ oid }] = await admin.$queryRaw`SELECT ('public."' || ${table.relname} || '"')::regclass::oid AS oid`;
        for (const role of roleNames) {
          for (const privilege of privileges) {
            const [{ allowed }] = await admin.$queryRaw`SELECT has_table_privilege(${role}, ${oid}::oid, ${privilege}) AS allowed`;
            if (allowed) denied.push(`${role}.${table.relname}.${privilege}`);
          }
          const [{ allowed }] = await admin.$queryRaw`SELECT has_any_column_privilege(${role}, ${oid}::oid, 'SELECT,INSERT,UPDATE,REFERENCES') AS allowed`;
          if (allowed) denied.push(`${role}.${table.relname}.column`);
        }
      }
      check("anon, authenticated, and service_role have no direct Data API privileges", denied.length === 0, denied.join(", "));
    }

    const [eventForeignKey] = await admin.$queryRaw`
      SELECT confdeltype, confupdtype, convalidated
      FROM pg_constraint
      WHERE conrelid = 'public."EquipmentAllocation"'::regclass
        AND conname = 'EquipmentAllocation_eventId_fkey'
        AND contype = 'f'
    `;
    check(
      "EquipmentAllocation.eventId references Event with ON DELETE/UPDATE RESTRICT",
      eventForeignKey?.confdeltype === "r" && eventForeignKey?.confupdtype === "r" && eventForeignKey?.convalidated,
    );
    const [reservationTypes] = await admin.$queryRaw`
      SELECT count(*)::int AS count
      FROM pg_attribute
      WHERE attrelid = 'public."EquipmentAllocation"'::regclass
        AND attname IN ('reservedFrom', 'reservedUntil')
        AND atttypid = 'timestamptz'::regtype
        AND atttypmod = 3
        AND NOT attisdropped
    `;
    check("reservation endpoints use TIMESTAMPTZ(3)", reservationTypes.count === 2);

    await admin.user.createMany({
      data: [
        { id: managerId, telegramId: `${telegramPrefix}manager`, displayName: "Equipment test manager", role: "MANAGER" },
        { id: workerId, telegramId: `${telegramPrefix}worker`, displayName: "Equipment test worker", role: "WORKER" },
      ],
    });
    userIds.push(managerId, workerId);
    await admin.$executeRaw`
      INSERT INTO public."Event" (
        "id", "name", "type", "venue", "plannedStartAt", "plannedEndAt",
        "managerId", "createdById", "updatedAt"
      ) VALUES (
        ${eventId}, 'Equipment database test event', 'OTHER'::public."EventType",
        'Test venue', ${start}, ${end}, ${managerId}, ${managerId}, CURRENT_TIMESTAMP
      )
    `;
    eventIds.push(eventId);

    const checkoutItem = await createEquipment("checkout");
    const missingEvent = await reserveEquipmentAllocation(manager, {
      ...allocationInput(checkoutItem.id),
      eventId: `${eventId}_missing`,
    }).then(() => null, (error) => error);
    check(
      "service returns not-found for an event that does not exist",
      missingEvent instanceof EquipmentOperationError && missingEvent.status === 404,
    );
    await reserveEquipmentAllocation(manager, allocationInput(checkoutItem.id));
    const allocationsBeforeMissingEvent = await admin.equipmentAllocation.count({ where: { equipmentId: checkoutItem.id } });
    await expectForeignKeyViolation(
      "allocation rejects an eventId that does not exist",
      () => admin.equipmentAllocation.create({
        data: {
          eventId: `${eventId}_missing`,
          equipmentId: checkoutItem.id,
          responsibleUserId: workerId,
          reservedFrom: start,
          reservedUntil: end,
          createdById: managerId,
        },
      }),
    );
    check(
      "missing Event reference creates no allocation",
      await admin.equipmentAllocation.count({ where: { equipmentId: checkoutItem.id } }) === allocationsBeforeMissingEvent,
    );
    await expectForeignKeyViolation(
      "referenced Event id cannot be updated",
      () => admin.$executeRaw`UPDATE public."Event" SET "id" = ${`${eventId}_changed`} WHERE "id" = ${eventId}`,
    );
    await expectForeignKeyViolation(
      "referenced Event cannot be deleted",
      () => admin.$executeRaw`DELETE FROM public."Event" WHERE "id" = ${eventId}`,
    );
    const remainingEventRows = await admin.$queryRaw`SELECT "id" FROM public."Event" WHERE "id" = ${eventId}`;
    check("restricted Event remains available after rejected updates", remainingEventRows.length === 1);
    const checkoutRace = await race(
      "concurrent checkout",
      () => checkoutEquipment(worker, checkoutItem.id),
      () => checkoutEquipment(worker, checkoutItem.id),
    );
    const checkoutSuccesses = checkoutRace.filter((result) => result.status === "fulfilled");
    const checkoutConflicts = checkoutRace.filter((result) => result.status === "rejected" && result.reason instanceof EquipmentOperationError && result.reason.status === 409);
    check("concurrent checkout permits exactly one checkout and rejects the other as conflict", checkoutSuccesses.length === 1 && checkoutConflicts.length === 1);
    const checkedOut = await admin.equipment.findUnique({ where: { id: checkoutItem.id }, select: { status: true, currentHolderId: true } });
    check("concurrent checkout leaves one consistent current holder", checkedOut?.status === "IN_USE" && checkedOut.currentHolderId === workerId);
    const historyCount = await admin.equipmentTransaction.count({ where: { equipmentId: checkoutItem.id, type: "CHECKOUT" } });
    check("concurrent checkout writes exactly one checkout history row", historyCount === 1);

    let duplicateError;
    try {
      await checkoutEquipment(worker, checkoutItem.id);
    } catch (error) {
      duplicateError = error;
    }
    check("duplicate checkout is rejected with a conflict", duplicateError instanceof EquipmentOperationError && duplicateError.status === 409);
    check("duplicate checkout does not write another history row", await admin.equipmentTransaction.count({ where: { equipmentId: checkoutItem.id, type: "CHECKOUT" } }) === 1);

    const activeBeforeUnavailableRace = await admin.equipmentAllocation.count({
      where: { equipmentId: checkoutItem.id, status: { in: ["RESERVED", "CHECKED_OUT"] } },
    });
    const unavailableRace = await race(
      "unavailable equipment reservation",
      () => reserveEquipmentAllocation(manager, allocationInput(checkoutItem.id)),
      () => reserveEquipmentAllocation(manager, allocationInput(checkoutItem.id)),
    );
    check(
      "simultaneous reservations both reject equipment already checked out",
      unavailableRace.length === 2 && unavailableRace.every((result) =>
        result.status === "rejected" && result.reason instanceof EquipmentOperationError && result.reason.status === 409
      ),
    );
    check(
      "unavailable equipment race creates no additional allocation",
      await admin.equipmentAllocation.count({
        where: { equipmentId: checkoutItem.id, status: { in: ["RESERVED", "CHECKED_OUT"] } },
      }) === activeBeforeUnavailableRace,
    );

    const allocationItem = await createEquipment("allocation");
    const allocationRace = await race(
      "overlapping allocation",
      () => reserveEquipmentAllocation(manager, allocationInput(allocationItem.id)),
      () => reserveEquipmentAllocation(manager, allocationInput(allocationItem.id)),
    );
    const allocationSuccesses = allocationRace.filter((result) => result.status === "fulfilled");
    const allocationConflicts = allocationRace.filter((result) => result.status === "rejected" && result.reason instanceof EquipmentOperationError && result.reason.status === 409);
    check("overlapping allocations for one physical item allow exactly one reservation", allocationSuccesses.length === 1 && allocationConflicts.length === 1);
    const activeCount = await admin.equipmentAllocation.count({
      where: { equipmentId: allocationItem.id, status: { in: ["RESERVED", "CHECKED_OUT"] } },
    });
    check("overlapping allocation race leaves one active allocation", activeCount === 1);

    await reserveEquipmentAllocation(
      manager,
      allocationInput(allocationItem.id, end, new Date(end.getTime() + HOUR)),
    );
    check("adjacent half-open reservation intervals do not overlap", await admin.equipmentAllocation.count({ where: { equipmentId: allocationItem.id, status: "RESERVED" } }) === 2);

    const allocationCount = () => admin.equipmentAllocation.count({ where: { equipmentId: allocationItem.id } });
    const invalidAllocation = (data) => admin.equipmentAllocation.create({
      data: {
        eventId, equipmentId: allocationItem.id, responsibleUserId: workerId,
        reservedFrom: new Date(end.getTime() + 2 * HOUR),
        reservedUntil: new Date(end.getTime() + 3 * HOUR),
        createdById: managerId,
        ...data,
      },
    });
    await expectCheckViolation(
      "database rejects zero EquipmentAllocation quantity",
      () => invalidAllocation({ quantity: 0 }),
      allocationCount,
    );
    await expectCheckViolation(
      "database rejects allocation quantity above one physical unit",
      () => invalidAllocation({ quantity: 2 }),
      allocationCount,
    );
    await expectCheckViolation(
      "database rejects EquipmentAllocation version below one",
      () => invalidAllocation({ version: 0 }),
      allocationCount,
    );
    await expectCheckViolation(
      "database rejects CANCELLED allocations without cancelledAt",
      () => invalidAllocation({ status: "CANCELLED" }),
      allocationCount,
    );
    await expectCheckViolation(
      "database rejects an empty allocation interval",
      () => invalidAllocation({ reservedFrom: end, reservedUntil: end }),
      allocationCount,
    );
    const equipmentCount = () => admin.equipment.count();
    await expectCheckViolation(
      "database rejects Equipment names that are blank",
      () => admin.equipment.create({
        data: {
          inventoryNumber: `${prefix}blank-name`,
          name: "   ",
          category: "SOUND",
          brand: "Test",
          model: "Synthetic",
          condition: "GOOD",
        },
      }),
      equipmentCount,
    );
    await expectCheckViolation(
      "database rejects blank required inventory numbers",
      () => admin.equipment.create({
        data: {
          inventoryNumber: " ",
          name: "Equipment with blank inventory number",
          category: "SOUND",
          brand: "Test",
          model: "Synthetic",
          condition: "GOOD",
        },
      }),
      equipmentCount,
    );
    const damageReportCount = () => admin.equipmentDamageReport.count();
    await expectCheckViolation(
      "database rejects RESOLVED damage reports without resolvedAt",
      () => admin.equipmentDamageReport.create({
        data: {
          equipmentId: allocationItem.id,
          reporterId: workerId,
          description: "Synthetic unresolved test report",
          severity: "MINOR",
          status: "RESOLVED",
        },
      }),
      damageReportCount,
    );
  } catch (error) {
    check("database test execution completed without an unexpected error", false, error?.message ?? error);
  } finally {
    try {
      if (equipmentIds.length) {
        await admin.equipmentTransaction.deleteMany({ where: { equipmentId: { in: equipmentIds } } });
        await admin.equipmentAllocation.deleteMany({ where: { equipmentId: { in: equipmentIds } } });
        await admin.equipmentDamageReport.deleteMany({ where: { equipmentId: { in: equipmentIds } } });
        await admin.equipment.deleteMany({ where: { id: { in: equipmentIds } } });
      }
      if (locationNames.length) await admin.equipmentLocation.deleteMany({ where: { name: { in: locationNames } } });
      if (eventIds.length) await admin.event.deleteMany({ where: { id: { in: eventIds } } });
      if (userIds.length) {
        await admin.auditEvent.deleteMany({ where: { actorId: { in: userIds } } });
        await admin.authSession.deleteMany({ where: { userId: { in: userIds } } });
        await admin.user.deleteMany({ where: { id: { in: userIds } } });
      }
      const after = await snapshot();
      const changed = tables.filter((table) => baseline[table] !== after[table]);
      check("cleanup restores all touched application tables to their baseline", changed.length === 0, changed.join(", "));
    } catch (error) {
      check("synthetic test data cleanup completed", false, error?.message ?? error);
    }
    await Promise.allSettled([admin.$disconnect(), observer.$disconnect(), clientA.$disconnect(), clientB.$disconnect()]);
    for (const result of results) console.log(`${result.ok ? "PASS" : "FAIL"} ${result.name}${result.detail ? ` (${result.detail})` : ""}`);
    const failures = results.filter((result) => !result.ok);
    console.log(`\n${results.length - failures.length}/${results.length} isolated Equipment database checks passed; no migrations were executed.`);
    if (failures.length) process.exitCode = 1;
  }
}

main(decision.url).catch((error) => {
  console.error(`ERROR: ${redact(String(error?.message ?? error), secretsOf(decision.url))}`);
  process.exitCode = 1;
});
