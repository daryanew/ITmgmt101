// Entry point for every scheduling mutation (docs/SCHEDULING_DESIGN.md §15).
//
//   return runSchedulingTransaction(async ({ tx, locks }) => {
//     const shift = await locks.shifts([shiftId], "FOR NO KEY UPDATE");
//     const users = await locks.users([actor.id, assigneeId], "FOR NO KEY UPDATE");
//     ... revalidate, apply pure-core rules, write ...
//     await recordSchedulingAudit(locks, actor, { ... });
//   });
//
// - One interactive transaction with one LockSession, so the lock order is
//   enforced for everything the operation does.
// - The same short timeouts as the existing services. No automatic retry: a
//   deadlock or timeout surfaces as an error (HTTP 500) and must be fixed, not
//   hidden (Stage 3.0, §23.13).

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { createLockSession, type LockSession } from "./locks";

export const SCHEDULING_TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

export type SchedulingTransactionContext = { tx: Prisma.TransactionClient; locks: LockSession };

export function runSchedulingTransaction<T>(fn: (context: SchedulingTransactionContext) => Promise<T>): Promise<T> {
  return prisma.$transaction((tx) => fn({ tx, locks: createLockSession(tx) }), SCHEDULING_TRANSACTION_OPTIONS);
}
