// Employee Management service. API routes and server pages both call these
// functions, so every authorization and business rule lives in one place.
//
// Each function receives the signed-in user (from requireUser / page guards)
// and re-checks permissions itself, using record owners loaded from the
// database. Never pass user IDs, roles or owners taken from the client.

import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { AuthorizationError, authorizationErrorResponse, recordAudit, type AuthenticatedUser } from "@/lib/auth/authorize";
import { canAccessRecord, hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/prisma";
import { blockerDetails, loadDeactivationImpact, type DeactivationImpact } from "@/lib/scheduling/deactivation";
import { toEmployeeDto, type EmployeeDto } from "./dto";
import { maskTelegramId, usernameSearchTerm, type DirectoryFilters, type EmployeeProfileUpdate, type EmployeeRegistration } from "./validation";

export const DIRECTORY_PAGE_SIZE = 50;
const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 20_000 };

/** Business-rule failure (bad request, missing record, conflict). */
export class EmployeeOperationError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code?: "DEACTIVATION_BLOCKED";
  readonly details?: ReturnType<typeof blockerDetails>;

  constructor(status: 400 | 404 | 409, message: string, extra?: { code: "DEACTIVATION_BLOCKED"; details: ReturnType<typeof blockerDetails> }) {
    super(message);
    this.name = "EmployeeOperationError";
    this.status = status;
    this.code = extra?.code;
    this.details = extra?.details;
  }
}

// telegramId is intentionally never selected.
const EMPLOYEE_SELECT = {
  id: true,
  displayName: true,
  username: true,
  role: true,
  isActive: true,
  createdAt: true,
  employeeProfile: {
    select: { jobTitle: true, specializations: true, phone: true, managerNotes: true, updatedAt: true },
  },
} satisfies Prisma.UserSelect;

type Viewer = Pick<AuthenticatedUser, "id" | "role">;

function forbidden(): never {
  throw new AuthorizationError(403, "You do not have permission to do this.");
}

function canSeeManagerNotes(viewer: Viewer) {
  return hasPermission(viewer.role, "employees.manage");
}

/** Employee directory (managers). */
export async function listEmployees(
  viewer: Viewer,
  filters: DirectoryFilters,
): Promise<{ items: EmployeeDto[]; nextCursor: string | null }> {
  if (!hasPermission(viewer.role, "employees.view")) forbidden();

  const where: Prisma.UserWhereInput = {};
  if (filters.q) {
    const usernameTerm = usernameSearchTerm(filters.q);
    where.OR = [
      { displayName: { contains: filters.q, mode: "insensitive" } },
      ...(usernameTerm ? [{ username: { contains: usernameTerm, mode: "insensitive" as const } }] : []),
    ];
  }
  if (filters.role) where.role = filters.role;
  if (filters.status !== "all") where.isActive = filters.status === "active";
  if (filters.specialization) {
    where.employeeProfile = { is: { specializations: { has: filters.specialization } } };
  }

  const rows = await prisma.user.findMany({
    where,
    select: EMPLOYEE_SELECT,
    orderBy: [{ displayName: "asc" }, { id: "asc" }],
    take: DIRECTORY_PAGE_SIZE + 1,
    ...(filters.cursor ? { cursor: { id: filters.cursor }, skip: 1 } : {}),
  });

  const hasMore = rows.length > DIRECTORY_PAGE_SIZE;
  const page = hasMore ? rows.slice(0, DIRECTORY_PAGE_SIZE) : rows;
  return {
    // The directory never carries manager notes; they are shown on the profile page.
    items: page.map((row) => toEmployeeDto(row, { includeManagerNotes: false })),
    nextCursor: hasMore ? page[page.length - 1].id : null,
  };
}

/** One employee profile. Workers may read only their own (owner = User.id from the database). */
export async function getEmployeeForViewer(viewer: Viewer, userId: string): Promise<EmployeeDto> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: EMPLOYEE_SELECT });
  if (!row) {
    // Do not reveal whether an ID exists to someone who could not read it anyway.
    if (!hasPermission(viewer.role, "employees.view")) forbidden();
    throw new EmployeeOperationError(404, "Employee not found.");
  }
  if (!canAccessRecord(viewer, "employeeProfile", "read", row.id)) forbidden();
  return toEmployeeDto(row, { includeManagerNotes: canSeeManagerNotes(viewer) });
}

const PROFILE_FIELDS = ["jobTitle", "specializations", "phone", "managerNotes"] as const;

function sameValue(a: unknown, b: unknown) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

/**
 * Updates the working display name (User.displayName) and professional data
 * (EmployeeProfile). Role, Telegram ID, Telegram username and status can never
 * be changed here: the update object only contains allowlisted fields.
 */
export async function updateEmployeeProfile(
  actor: Viewer,
  userId: string,
  update: EmployeeProfileUpdate,
): Promise<EmployeeDto> {
  if (!hasPermission(actor.role, "employees.manage")) forbidden();

  return prisma.$transaction(async (tx) => {
    // Lock the target and the actor rows in ID order before any write touches
    // them. This is the same global lock order (User rows, ascending ID) that
    // setEmployeeActive and createAssignment use. Without it, the displayName
    // update locked the target first and the audit foreign key locked the actor
    // later, which deadlocked with a concurrent deactivation (40P01).
    await tx.$queryRaw`
      SELECT id FROM "User"
       WHERE id = ${userId} OR id = ${actor.id}
       ORDER BY id
         FOR UPDATE`;

    const target = await tx.user.findUnique({ where: { id: userId }, select: EMPLOYEE_SELECT });
    if (!target) throw new EmployeeOperationError(404, "Employee not found.");
    if (!canAccessRecord(actor, "employeeProfile", "manage", target.id)) forbidden();

    const changedFields: string[] = [];
    const metadata: Record<string, Prisma.InputJsonValue> = {};

    if (update.displayName !== undefined && update.displayName !== target.displayName) {
      await tx.user.update({ where: { id: target.id }, data: { displayName: update.displayName } });
      changedFields.push("displayName");
      metadata.displayName = { from: target.displayName, to: update.displayName };
    }

    // Only the four allowlisted profile fields can ever reach the database.
    const profileData: {
      jobTitle?: string | null;
      specializations?: string[];
      phone?: string | null;
      managerNotes?: string | null;
    } = {};
    for (const field of PROFILE_FIELDS) {
      if (update[field] === undefined) continue;
      const current = target.employeeProfile?.[field] ?? (field === "specializations" ? [] : null);
      if (!sameValue(current, update[field])) {
        Object.assign(profileData, { [field]: update[field] });
        changedFields.push(field);
      }
    }

    if (Object.keys(profileData).length > 0) {
      await tx.employeeProfile.upsert({
        where: { userId: target.id },
        create: { ...profileData, userId: target.id },
        update: profileData,
      });
    }

    if (changedFields.length > 0) {
      // Values of phone and manager notes are deliberately not copied into the audit log.
      await recordAudit(tx, actor, {
        action: "employee.profile.update",
        entityType: "User",
        entityId: target.id,
        metadata: { changedFields, ...metadata },
      });
    }

    const fresh = await tx.user.findUniqueOrThrow({ where: { id: target.id }, select: EMPLOYEE_SELECT });
    return toEmployeeDto(fresh, { includeManagerNotes: canSeeManagerNotes(actor) });
  }, TRANSACTION_OPTIONS);
}

/**
 * Activates or deactivates an employee.
 *  - A manager cannot deactivate themselves.
 *  - The last active manager cannot be deactivated (rows are locked, so two
 *    managers deactivating each other at the same time cannot both succeed).
 *  - Every change revokes all of the employee's sessions: deactivated users are
 *    signed out immediately, and reactivated users must sign in again.
 */
export async function setEmployeeActive(
  actor: Viewer,
  userId: string,
  isActive: boolean,
): Promise<{ employee: EmployeeDto; changed: boolean; sessionsRevoked: number }> {
  if (!hasPermission(actor.role, "employees.manage")) forbidden();
  if (!isActive && actor.id === userId) {
    throw new EmployeeOperationError(400, "You cannot deactivate your own account.");
  }

  return prisma.$transaction(async (tx) => {
    // Lock every active manager plus the target and the actor, in a stable order
    // (ascending ID). updateEmployeeProfile and createAssignment lock User rows
    // in the same order; keep all three consistent to avoid deadlocks.
    await tx.$queryRaw`
      SELECT id FROM "User"
       WHERE (role = 'MANAGER' AND "isActive" = true) OR id = ${userId} OR id = ${actor.id}
       ORDER BY id
         FOR UPDATE`;

    const actorRow = await tx.user.findUnique({ where: { id: actor.id }, select: { isActive: true, role: true } });
    if (!actorRow || !actorRow.isActive || !hasPermission(actorRow.role, "employees.manage")) forbidden();

    const target = await tx.user.findUnique({ where: { id: userId }, select: EMPLOYEE_SELECT });
    if (!target) throw new EmployeeOperationError(404, "Employee not found.");
    if (!canAccessRecord(actor, "employeeProfile", "manage", target.id)) forbidden();

    if (target.isActive === isActive) {
      return { employee: toEmployeeDto(target, { includeManagerNotes: true }), changed: false, sessionsRevoked: 0 };
    }

    if (!isActive && target.role === "MANAGER") {
      const activeManagers = await tx.user.count({ where: { role: "MANAGER", isActive: true } });
      if (activeManagers <= 1) {
        throw new EmployeeOperationError(409, "The last active manager cannot be deactivated.");
      }
    }

    // D9/N5: open work blocks deactivation. Nothing is cancelled for the manager.
    // Read after the FOR UPDATE above, which every work-creating path conflicts with.
    if (!isActive) {
      const impact = await loadDeactivationImpact(tx, target.id, Date.now());
      if (impact.blocked) {
        throw new EmployeeOperationError(
          409,
          `This employee still has ${impact.total} open assignment(s). Complete, reassign or cancel them before deactivating.`,
          { code: "DEACTIVATION_BLOCKED", details: blockerDetails(impact) },
        );
      }
    }

    await tx.user.update({ where: { id: target.id }, data: { isActive } });
    const revoked = await tx.authSession.deleteMany({ where: { userId: target.id } });

    await recordAudit(tx, actor, {
      action: isActive ? "employee.activate" : "employee.deactivate",
      entityType: "User",
      entityId: target.id,
      metadata: { sessionsRevoked: revoked.count },
    });

    const fresh = await tx.user.findUniqueOrThrow({ where: { id: target.id }, select: EMPLOYEE_SELECT });
    return { employee: toEmployeeDto(fresh, { includeManagerNotes: true }), changed: true, sessionsRevoked: revoked.count };
  }, TRANSACTION_OPTIONS);
}

/** What would block deactivating this employee right now (read only, employees.manage). */
export async function getDeactivationImpact(actor: Viewer, userId: string): Promise<DeactivationImpact> {
  if (!hasPermission(actor.role, "employees.manage")) forbidden();
  const target = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
  if (!target) throw new EmployeeOperationError(404, "Employee not found.");
  if (!canAccessRecord(actor, "employeeProfile", "manage", target.id)) forbidden();
  return loadDeactivationImpact(prisma, target.id, Date.now());
}

/**
 * Registers a new employee account from a numeric Telegram ID (account
 * administration, `users.manage`). Registration always creates an active
 * WORKER; managers are provisioned by a separate administrative process.
 * The full Telegram ID is never written to the audit log or returned.
 */
export async function registerEmployee(
  actor: Viewer,
  input: EmployeeRegistration,
): Promise<{ employee: EmployeeDto; telegramIdLast4: string }> {
  if (!hasPermission(actor.role, "users.manage")) forbidden();

  try {
    return await prisma.$transaction(async (tx) => {
      const created = await tx.user.create({
        data: { telegramId: input.telegramId, displayName: input.displayName, role: "WORKER" },
        select: EMPLOYEE_SELECT,
      });
      await recordAudit(tx, actor, {
        action: "employee.register",
        entityType: "User",
        entityId: created.id,
        metadata: { role: "WORKER", displayName: created.displayName },
      });
      return {
        employee: toEmployeeDto(created, { includeManagerNotes: canSeeManagerNotes(actor) }),
        telegramIdLast4: maskTelegramId(input.telegramId),
      };
    }, TRANSACTION_OPTIONS);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      // Do not reveal who owns the Telegram ID.
      throw new EmployeeOperationError(409, "A user with this Telegram ID already exists.");
    }
    throw error;
  }
}

/** Account details for account administrators only: a masked Telegram ID. */
export async function getEmployeeAccount(
  viewer: Viewer,
  userId: string,
): Promise<{ telegramIdMasked: string } | null> {
  if (!hasPermission(viewer.role, "users.manage")) return null;
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { telegramId: true } });
  return row ? { telegramIdMasked: maskTelegramId(row.telegramId) } : null;
}

export type TeamWorker = { id: string; displayName: string; isActive: boolean; createdAt: string };

/**
 * All WORKER accounts for assignment allocation (GET /api/team and the
 * Assignments page). No Telegram IDs and no profile data.
 */
export async function listTeamWorkers(viewer: Viewer): Promise<TeamWorker[]> {
  if (!hasPermission(viewer.role, "employees.view")) forbidden();
  const rows = await prisma.user.findMany({
    where: { role: "WORKER" },
    select: { id: true, displayName: true, isActive: true, createdAt: true },
    orderBy: [{ isActive: "desc" }, { displayName: "asc" }],
  });
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

/** Maps authorization and business-rule errors to JSON responses; null for anything else. */
export function employeeErrorResponse(error: unknown): NextResponse | null {
  const denied = authorizationErrorResponse(error);
  if (denied) return denied;
  if (error instanceof EmployeeOperationError) {
    const body = error.code ? { error: error.message, code: error.code, details: error.details } : { error: error.message };
    return NextResponse.json(body, { status: error.status });
  }
  return null;
}

/**
 * Basic CSRF defence for state-changing requests: when the browser sends an
 * Origin header it must match the request host. Session cookies are also
 * SameSite=Lax, and only JSON bodies are accepted.
 */
export function rejectCrossOriginRequest(request: Request): NextResponse | null {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (origin) {
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = null;
    }
    if (!host || originHost !== host) {
      return NextResponse.json({ error: "Cross-origin requests are not allowed." }, { status: 403 });
    }
  }
  if (!request.headers.get("content-type")?.startsWith("application/json")) {
    return NextResponse.json({ error: "Request body must be JSON." }, { status: 415 });
  }
  return null;
}
