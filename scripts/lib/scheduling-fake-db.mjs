// In-memory stand-in for the Prisma client, for the offline service tests.
// Supports only what the scheduling services use. It records every lock and
// write in `log`, rolls a failed transaction back, and answers the lock
// statements of createLockSession.

let counter = 0;
const clone = (value) => (value === undefined ? undefined : structuredClone(value));

function matches(row, where) {
  if (!where) return true;
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return condition.some((part) => matches(row, part));
    if (key === "AND") return condition.every((part) => matches(row, part));
    const value = row[key];
    if (condition === null || condition instanceof Date || typeof condition !== "object") {
      return value instanceof Date ? value.getTime() === condition?.getTime() : (value ?? null) === condition;
    }
    return Object.entries(condition).every(([op, expected]) => {
      if (op === "in") return expected.includes(value);
      if (op === "notIn") return !expected.includes(value);
      if (op === "not") return (value ?? null) !== expected;
      if (op === "lt") return value !== null && value < expected;
      if (op === "gt") return value !== null && value > expected;
      if (op === "startsWith") return String(value).startsWith(expected);
      // Relation filters, on a row that carries its relations (count only).
      if (op === "isNot" && expected === null) return value !== null && value !== undefined;
      if (op === "some" && Object.keys(expected).length === 0) return Array.isArray(value) && value.length > 0;
      throw new Error(`fake db: unsupported operator ${op}`);
    });
  });
}

const ordering = (orderBy) => {
  const keys = (Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [{ id: "asc" }]).map((o) => Object.entries(o)[0]);
  return (a, b) => {
    for (const [key, direction] of keys) {
      if (typeof direction !== "string") continue;
      if (a[key] < b[key]) return direction === "asc" ? -1 : 1;
      if (a[key] > b[key]) return direction === "asc" ? 1 : -1;
    }
    return 0;
  };
};

export const TABLES = ["user", "shift", "shiftRequirement", "assignment", "employeeUnavailability", "employeeProfile", "schedulingOverride", "auditEvent", "authSession", "workReport", "attendanceRecord", "attendanceRevision", "event"];
const SQL_NAMES = { Event: "event", User: "user", Shift: "shift", Assignment: "assignment", EmployeeUnavailability: "employeeUnavailability" };

export function createFakeDb({ defaults = {}, relations = {}, unique = {} } = {}) {
  const data = Object.fromEntries(TABLES.map((t) => [t, []]));
  const log = [];
  const state = { failOn: null };
  const out = (table, row) => (row ? { ...clone(row), ...(relations[table]?.(row, data) ?? {}) } : null);

  function model(table) {
    const rows = () => data[table];
    const write = (op) => {
      log.push(`write:${table}:${op}`);
      if (state.failOn === `${table}.${op}`) throw new Error("INJECTED_FAILURE");
    };
    const insert = (input) => {
      const row = { id: input.id ?? `${table}_${(counter += 1)}`, createdAt: new Date(), updatedAt: new Date(), ...clone(defaults[table] ?? {}), ...clone(input) };
      for (const check of unique[table] ?? []) {
        if (check(row, rows())) throw Object.assign(new Error("unique violation"), { code: "P2002", name: "PrismaClientKnownRequestError" });
      }
      rows().push(row);
      return row;
    };
    const apply = (row, changes) => {
      for (const [key, value] of Object.entries(changes)) row[key] = value && typeof value === "object" && "increment" in value ? row[key] + value.increment : clone(value);
      row.updatedAt = new Date(row.updatedAt.getTime() + 1);
      return row;
    };
    return {
      findUnique: async ({ where }) => out(table, rows().find((r) => matches(r, where))),
      findUniqueOrThrow: async ({ where }) => out(table, rows().find((r) => matches(r, where))),
      findMany: async ({ where, orderBy, take, cursor, skip, distinct } = {}) => {
        let found = rows().filter((r) => matches(r, where)).sort(ordering(orderBy));
        if (cursor) found = found.slice(found.findIndex((r) => r.id === cursor.id) + (skip ?? 0));
        if (distinct) found = found.filter((r, i) => found.findIndex((o) => distinct.every((k) => o[k] === r[k])) === i);
        return found.slice(0, take ?? found.length).map((r) => out(table, r));
      },
      findFirst: async ({ where, orderBy } = {}) => out(table, rows().filter((r) => matches(r, where)).sort(ordering(orderBy))[0]),
      count: async ({ where } = {}) => rows().filter((r) => matches(out(table, r), where)).length,
      create: async ({ data: input }) => (write("create"), out(table, insert(input))),
      createMany: async ({ data: input }) => (write("createMany"), input.forEach(insert), { count: input.length }),
      createManyAndReturn: async ({ data: input }) => (write("createManyAndReturn"), input.map((i) => out(table, insert(i)))),
      update: async ({ where, data: changes }) => {
        write("update");
        const row = rows().find((r) => matches(r, where));
        if (!row) throw new Error("fake db: record to update not found");
        return out(table, apply(row, changes));
      },
      updateMany: async ({ where, data: changes }) => {
        write("updateMany");
        const found = rows().filter((r) => matches(r, where));
        found.forEach((r) => apply(r, changes));
        return { count: found.length };
      },
      delete: async ({ where }) => {
        write("delete");
        const index = rows().findIndex((r) => matches(r, where));
        return rows().splice(index, 1)[0];
      },
      deleteMany: async ({ where }) => {
        write("deleteMany");
        const found = rows().filter((r) => matches(r, where));
        data[table] = rows().filter((r) => !found.includes(r));
        return { count: found.length };
      },
    };
  }

  const client = Object.fromEntries(TABLES.map((t) => [t, model(t)]));
  client.$queryRaw = async (query) => {
    const text = query.sql ?? "";
    const name = /FROM "(\w+)"/.exec(text)?.[1];
    const mode = /ORDER BY id (.+)$/.exec(text)?.[1];
    if (!name) throw new Error("fake db: unsupported raw query");
    log.push(`lock:${name}:${mode}:${query.values.join(",")}`);
    return data[SQL_NAMES[name]].filter((r) => query.values.includes(r.id)).sort(ordering()).map(clone);
  };
  client.$transaction = async (fn) => {
    const before = clone(data);
    try {
      return await fn(client);
    } catch (error) {
      for (const table of TABLES) data[table] = before[table];
      throw error;
    }
  };
  return {
    client,
    data,
    log,
    state,
    writes: () => log.filter((entry) => entry.startsWith("write:")),
    locks: () => log.filter((entry) => entry.startsWith("lock:")),
    add: (table, row) => {
      const full = { id: row.id ?? `${table}_${(counter += 1)}`, createdAt: new Date(), updatedAt: new Date(), ...clone(defaults[table] ?? {}), ...clone(row) };
      data[table].push(full);
      return full;
    },
  };
}
