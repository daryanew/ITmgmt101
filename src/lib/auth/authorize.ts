// Server-side authorization helpers. Every business API route and server
// action must call one of these before reading or changing data. Hiding a
// button in the UI is not a security check.
//
// Example (future module):
//
//   export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
//     try {
//       const { id } = await params;
//       const user = await requireRecordAccess("assignment", "respond", async () => {
//         const assignment = await prisma.assignment.findUnique({ where: { id }, select: { workerId: true } });
//         return assignment ? { ownerUserId: assignment.workerId } : null;
//       });
//       // ... update the assignment, then:
//       await recordAudit(prisma, user, { action: "assignment.respond", entityType: "Assignment", entityId: id });
//       return NextResponse.json({ ok: true });
//     } catch (error) {
//       const denied = authorizationErrorResponse(error);
//       if (denied) return denied;
//       throw error;
//     }
//   }

import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { getCurrentUser } from "@/lib/auth/session";
import {
  canAccessRecord,
  hasPermission,
  parseRole,
  type Permission,
  type RecordAction,
  type RecordResource,
} from "@/lib/auth/permissions";

export type AuthenticatedUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

export class AuthorizationError extends Error {
  readonly status: 401 | 403 | 404;

  constructor(status: 401 | 403 | 404, message: string) {
    super(message);
    this.name = "AuthorizationError";
    this.status = status;
  }
}

/** Signed-in, active user with a known role. Unknown roles are denied (403). */
export async function requireUser(): Promise<AuthenticatedUser> {
  const user = await getCurrentUser();
  if (!user) {
    throw new AuthorizationError(401, "Sign in to continue.");
  }
  if (!parseRole(user.role)) {
    throw new AuthorizationError(403, "Your account does not have access.");
  }
  return user;
}

/** Signed-in user who holds `permission`; otherwise 401/403. */
export async function requirePermission(permission: Permission): Promise<AuthenticatedUser> {
  const user = await requireUser();
  if (!hasPermission(user.role, permission)) {
    throw new AuthorizationError(403, "You do not have permission to do this.");
  }
  return user;
}

/**
 * Signed-in user allowed to perform `action` on one record.
 *
 * `loadRecordOwner` must read the record from the database and return its
 * owner (e.g. the assigned worker's user ID), or null when the record does not
 * exist. Never pass an owner ID taken from the request.
 */
export async function requireRecordAccess<R extends RecordResource>(
  resource: R,
  action: RecordAction<R>,
  loadRecordOwner: () => Promise<{ ownerUserId: string | null } | null>,
): Promise<AuthenticatedUser> {
  const user = await requireUser();
  const record = await loadRecordOwner();
  if (!record) {
    throw new AuthorizationError(404, "Not found.");
  }
  if (!canAccessRecord(user, resource, action, record.ownerUserId)) {
    throw new AuthorizationError(403, "You do not have permission to do this.");
  }
  return user;
}

/** Converts an AuthorizationError into a JSON response; returns null for other errors. */
export function authorizationErrorResponse(error: unknown): NextResponse | null {
  if (error instanceof AuthorizationError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  return null;
}

type AuditClient = Pick<Prisma.TransactionClient, "auditEvent">;

/**
 * Writes an audit record for the user who actually performed the action.
 * Pass the transaction client (`tx`) when the change runs in a transaction so
 * the audit record is saved or rolled back together with it.
 */
export async function recordAudit(
  client: AuditClient,
  actor: Pick<AuthenticatedUser, "id">,
  entry: { action: string; entityType?: string; entityId?: string; metadata?: Prisma.InputJsonValue },
): Promise<void> {
  await client.auditEvent.create({
    data: {
      actorId: actor.id,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      metadata: entry.metadata,
    },
  });
}

/**
 * Same records as recordAudit, written in one statement. For changes that
 * affect many rows at once (for example cancelling a shift), so the audit does
 * not need one database round trip per row inside the transaction.
 */
export async function recordAuditMany(
  client: AuditClient,
  actor: Pick<AuthenticatedUser, "id">,
  entries: ReadonlyArray<{ action: string; entityType?: string; entityId?: string; metadata?: Prisma.InputJsonValue }>,
): Promise<void> {
  if (entries.length === 0) return;
  await client.auditEvent.createMany({
    data: entries.map((entry) => ({
      actorId: actor.id,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      metadata: entry.metadata,
    })),
  });
}
