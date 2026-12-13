// Centralized row locking for scheduling transactions
// (docs/SCHEDULING_DESIGN.md §15, §23.10, §23.13).
//
// Every scheduling service mutation takes its row locks through one
// LockSession per transaction. The session enforces the global lock order at
// runtime, so a wrong order fails immediately in development and tests instead
// of deadlocking under load:
//
//   Event (rank 0) -> Shift (1) -> User (2) -> Assignment (3) -> EmployeeUnavailability (4)
//
// Rules enforced here:
//  - Ranks only increase: a table cannot be locked after a higher-ranked table.
//  - Each table is locked at most once per transaction, in ONE statement with
//    ONE mode for all its rows. A second call for the same table is refused, so
//    a lock can never be upgraded (e.g. FOR SHARE -> FOR UPDATE), which would
//    otherwise be a classic deadlock source.
//  - Ids are de-duplicated, validated and passed as query parameters; rows are
//    locked by PostgreSQL in `ORDER BY id` order (the same ordering as the
//    existing employee and assignment services, so all lockers agree).
//  - Implicit foreign-key locks (Stage 3.0 finding): an INSERT, or an UPDATE of
//    a foreign-key column, that references a User row (AuditEvent.actorId,
//    Assignment.createdById/assigneeId/respondedById/cancelledById, ...) takes
//    FOR KEY SHARE on that row when it executes. `assertUsersLocked` makes
//    services prove that every referenced User row is
//    already covered by the session's single User lock statement; otherwise
//    the late, out-of-order FK lock could deadlock with a deactivation.
//
// A LockOrderError is a programming error (HTTP 500), never a business result.
// Nothing here retries: a deadlock must surface, not be hidden.

import { Prisma } from "@prisma/client";

export const LOCK_RANK = { Event: 0, Shift: 1, User: 2, Assignment: 3, EmployeeUnavailability: 4 } as const;
export type LockTable = keyof typeof LOCK_RANK;

/** Row-lock modes the helper may take, per table. FOR KEY SHARE is never taken explicitly. */
export const LOCK_MODES = {
  Event: ["FOR SHARE", "FOR NO KEY UPDATE"],
  Shift: ["FOR SHARE", "FOR NO KEY UPDATE"],
  User: ["FOR SHARE", "FOR NO KEY UPDATE", "FOR UPDATE"],
  Assignment: ["FOR SHARE", "FOR UPDATE"],
  EmployeeUnavailability: ["FOR UPDATE"],
} as const satisfies Record<LockTable, readonly string[]>;
export type LockMode<T extends LockTable> = (typeof LOCK_MODES)[T][number];

/** Named modes, so services never spell out lock clauses themselves. */
export const LOCK = { share: "FOR SHARE", noKeyUpdate: "FOR NO KEY UPDATE", update: "FOR UPDATE" } as const;

/** Columns returned for each locked row (facts needed for revalidation; no sensitive text). */
const LOCK_COLUMNS: Record<LockTable, string> = {
  Event: `id, status::text AS status, version`,
  Shift: `id, status::text AS status, kind::text AS kind, "startsAt", "endsAt", version`,
  User: `id, role::text AS role, "isActive"`,
  Assignment: `id, "assigneeId", "shiftId", status::text AS status, "responseStatus"::text AS "responseStatus", version`,
  EmployeeUnavailability: `id, "userId", "startsAt", "endsAt"`,
};

export type LockedEvent = { id: string; status: string; version: number };
export type LockedShift = { id: string; status: string; kind: string; startsAt: Date; endsAt: Date; version: number };
export type LockedUser = { id: string; role: string; isActive: boolean };
export type LockedAssignment = { id: string; assigneeId: string; shiftId: string | null; status: string; responseStatus: string; version: number };
export type LockedUnavailability = { id: string; userId: string; startsAt: Date; endsAt: Date };
type RowOf = { Event: LockedEvent; Shift: LockedShift; User: LockedUser; Assignment: LockedAssignment; EmployeeUnavailability: LockedUnavailability };

/** Same id shape as the existing services (src/lib/assignments/validation.ts). */
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** Upper bound on rows per lock statement (keeps transactions short and bounded). */
export const MAX_LOCK_IDS = 500;

export class LockOrderError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "LockOrderError";
    this.code = code;
  }
}

/** Minimal transaction surface the helper needs (a Prisma interactive transaction client). */
export type LockClient = { $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T> };

export type LockResult<R> = {
  /** Locked rows, in the order PostgreSQL locked them (ascending id). */
  rows: R[];
  /** Requested ids that did not exist (nothing was locked for them). */
  missing: string[];
  byId: Map<string, R>;
};

/** De-duplicates, validates and sorts ids. Throws LockOrderError on invalid input. */
export function normalizeLockIds(ids: Iterable<string | null | undefined>): string[] {
  const unique = new Set<string>();
  for (const id of ids) {
    if (id === null || id === undefined) continue;
    if (typeof id !== "string" || !ID_PATTERN.test(id)) throw new LockOrderError("INVALID_ID", "A lock id is not a valid record id.");
    unique.add(id);
  }
  if (unique.size > MAX_LOCK_IDS) throw new LockOrderError("TOO_MANY_IDS", `At most ${MAX_LOCK_IDS} rows can be locked in one statement.`);
  return [...unique].sort();
}

export type LockSession = {
  events(ids: Iterable<string | null | undefined>, mode: LockMode<"Event">): Promise<LockResult<LockedEvent>>;
  shifts(ids: Iterable<string | null | undefined>, mode: LockMode<"Shift">): Promise<LockResult<LockedShift>>;
  users(ids: Iterable<string | null | undefined>, mode: LockMode<"User">): Promise<LockResult<LockedUser>>;
  assignments(ids: Iterable<string | null | undefined>, mode: LockMode<"Assignment">): Promise<LockResult<LockedAssignment>>;
  unavailability(ids: Iterable<string | null | undefined>, mode: LockMode<"EmployeeUnavailability">): Promise<LockResult<LockedUnavailability>>;
  /** True when this session holds a lock on that row (any mode). */
  holds(table: LockTable, id: string): boolean;
  /**
   * Proves that every User row the next write will reference through a foreign
   * key is already locked by this session's User statement. Call it before any
   * INSERT/UPDATE that sets a User reference (and before writing audit records).
   */
  assertUsersLocked(ids: Iterable<string | null | undefined>, purpose: string): void;
  /** Tables locked so far, in order, with their modes (for tests and diagnostics). */
  readonly history: ReadonlyArray<{ table: LockTable; mode: string; ids: readonly string[] }>;
  /** The underlying transaction client. */
  readonly tx: LockClient;
};

/**
 * Creates the lock session for ONE interactive transaction. Create it at the
 * start of the transaction callback and pass it to every helper that locks.
 */
export function createLockSession(tx: LockClient): LockSession {
  let highestRank = 0;
  const lockedTables = new Set<LockTable>();
  const held: Record<LockTable, Set<string>> = {
    Event: new Set(),
    Shift: new Set(),
    User: new Set(),
    Assignment: new Set(),
    EmployeeUnavailability: new Set(),
  };
  const history: Array<{ table: LockTable; mode: string; ids: readonly string[] }> = [];

  async function lock<T extends LockTable>(table: T, rawIds: Iterable<string | null | undefined>, mode: LockMode<T>): Promise<LockResult<RowOf[T]>> {
    if (!(LOCK_MODES[table] as readonly string[]).includes(mode)) {
      throw new LockOrderError("INVALID_MODE", `${mode} is not an allowed lock mode for ${table}.`);
    }
    if (lockedTables.has(table)) {
      throw new LockOrderError("RELOCK", `${table} rows are already locked in this transaction; lock every ${table} row in one statement (no second lock, no upgrade).`);
    }
    const rank = LOCK_RANK[table];
    if (rank < highestRank) {
      throw new LockOrderError("ORDER_VIOLATION", `${table} cannot be locked after a higher-ranked table (order: Event, Shift, User, Assignment, EmployeeUnavailability).`);
    }
    const ids = normalizeLockIds(rawIds);
    if (ids.length === 0) return { rows: [], missing: [], byId: new Map() };

    lockedTables.add(table);
    highestRank = rank;
    const query = Prisma.sql`SELECT ${Prisma.raw(LOCK_COLUMNS[table])} FROM ${Prisma.raw(`"${table}"`)} WHERE id IN (${Prisma.join(ids)}) ORDER BY id ${Prisma.raw(mode)}`;
    const rows = await tx.$queryRaw<RowOf[T][]>(query);
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const row of rows) held[table].add(row.id);
    history.push({ table, mode, ids });
    return { rows, missing: ids.filter((id) => !byId.has(id)), byId };
  }

  return {
    events: (ids, mode) => lock("Event", ids, mode),
    shifts: (ids, mode) => lock("Shift", ids, mode),
    users: (ids, mode) => lock("User", ids, mode),
    assignments: (ids, mode) => lock("Assignment", ids, mode),
    unavailability: (ids, mode) => lock("EmployeeUnavailability", ids, mode),
    holds: (table, id) => held[table].has(id),
    assertUsersLocked(ids, purpose) {
      for (const id of ids) {
        if (id === null || id === undefined) continue;
        if (!held.User.has(id)) {
          throw new LockOrderError(
            "FK_LOCK_NOT_COVERED",
            `${purpose}: User ${id} is referenced by a write but is not covered by this transaction's User lock statement (implicit foreign-key lock would be taken out of order).`,
          );
        }
      }
    },
    get history() {
      return history;
    },
    tx,
  };
}
