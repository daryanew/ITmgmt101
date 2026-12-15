// Central role-based access control for IOSIS Operations Hub.
//
// Rules (see docs/ROLES_AND_PERMISSIONS.md):
//  - Deny by default: an unknown or missing role has no permissions.
//  - Read and write are separate permissions. "view" never implies "manage".
//  - "*_own" permissions apply only to records whose owner (loaded from the
//    database, never taken from the client) is the signed-in user.
//  - Every manager has the same permissions, regardless of who created a record.
//
// This file is pure (no database or Next.js imports) so it can be reused by
// server code, UI code and test scripts. Enforcement happens on the server via
// src/lib/auth/authorize.ts.

import type { UserRole } from "@prisma/client";

/** System roles that the application understands. Must match the Prisma enum. */
export const KNOWN_ROLES = ["MANAGER", "WORKER"] as const satisfies readonly UserRole[];

export const ROLE_LABELS: Record<UserRole, string> = {
  MANAGER: "Manager",
  WORKER: "Worker",
};

/** Management permissions: apply to all records, regardless of owner or creator. */
export const MANAGEMENT_PERMISSIONS = [
  "orders.view",
  "orders.manage",
  "quotes.view",
  "quotes.manage",
  "finance.view",
  "employees.view",
  "employees.manage",
  "assignments.view_all",
  "assignments.manage",
  "schedule.view_all",
  "schedule.manage",
  "workload.view_all",
  "workload.manage",
  "equipment.view_all",
  "equipment.manage",
  "work_completion.view_all",
  "work_completion.manage",
  "reports.view",
  "users.manage",
  "audit.view",
] as const;

/** Personal permissions: apply only to records owned by the signed-in user. */
export const OWN_PERMISSIONS = [
  "employees.view_own",
  "assignments.view_own",
  "assignments.respond_own",
  "schedule.view_own",
  "equipment.view_own",
  "equipment.transact_own",
  "workload.view_own",
  "work_completion.view_own",
  "work_completion.submit_own",
  // Scheduling (docs/SCHEDULING_DESIGN.md §14, U5): a worker manages their own
  // unavailability. A separate write permission, so a read permission is never
  // used for writes.
  "availability.manage_own",
] as const;

export type Permission = (typeof MANAGEMENT_PERMISSIONS)[number] | (typeof OWN_PERMISSIONS)[number];

export const ALL_PERMISSIONS: readonly Permission[] = [...MANAGEMENT_PERMISSIONS, ...OWN_PERMISSIONS];

export const ROLE_PERMISSIONS: Readonly<Record<UserRole, ReadonlySet<Permission>>> = {
  MANAGER: new Set<Permission>([...MANAGEMENT_PERMISSIONS, "workload.view_own", "employees.view_own"]),
  WORKER: new Set<Permission>(OWN_PERMISSIONS),
};

/** Returns the role only if it is exactly one of KNOWN_ROLES; otherwise null. */
export function parseRole(value: unknown): UserRole | null {
  return typeof value === "string" && (KNOWN_ROLES as readonly string[]).includes(value)
    ? (value as UserRole)
    : null;
}

/** Deny by default: unknown roles and unknown permissions are always false. */
export function hasPermission(role: unknown, permission: Permission): boolean {
  const knownRole = parseRole(role);
  return knownRole !== null && ROLE_PERMISSIONS[knownRole].has(permission);
}

export function permissionsForRole(role: unknown): Permission[] {
  const knownRole = parseRole(role);
  return knownRole ? [...ROLE_PERMISSIONS[knownRole]] : [];
}

type AccessRule = { any?: Permission; own?: Permission };

/**
 * Record-level rules. For each resource and action:
 *  - `any`: permission that allows the action on every record;
 *  - `own`: permission that allows it only when the record's owner is the user.
 * Read actions and write actions are always listed separately.
 */
export const RECORD_ACCESS = {
  // The owner of an employee profile is the employee (User.id) themselves.
  employeeProfile: {
    read: { any: "employees.view", own: "employees.view_own" },
    manage: { any: "employees.manage" },
  },
  assignment: {
    read: { any: "assignments.view_all", own: "assignments.view_own" },
    manage: { any: "assignments.manage" },
    respond: { own: "assignments.respond_own" },
    // Progress status (TODO / IN_PROGRESS / DONE): managers on every assignment,
    // workers only on assignments where they are the assignee. Which transitions
    // are allowed is decided by src/lib/assignments/validation.ts.
    updateStatus: { any: "assignments.manage", own: "assignments.respond_own" },
  },
  schedule: {
    read: { any: "schedule.view_all", own: "schedule.view_own" },
    manage: { any: "schedule.manage" },
  },
  // Employee unavailability (time off). Owner = EmployeeUnavailability.userId
  // from the database. Managers read and manage everyone's; a worker only their own.
  availability: {
    read: { any: "schedule.view_all", own: "schedule.view_own" },
    manage: { any: "schedule.manage", own: "availability.manage_own" },
  },
  // Crew of one shift (N3: display name, Team Lead flag and duty only). A worker
  // may read it only when the database shows them on that shift: pass the
  // viewer's id as owner only in that case (see canViewShiftCrew in
  // src/lib/scheduling/access.ts). Crew changes are assignment management.
  shiftCrew: {
    read: { any: "schedule.view_all", own: "schedule.view_own" },
    manage: { any: "assignments.manage" },
  },
  equipment: {
    read: { any: "equipment.view_all", own: "equipment.view_own" },
    manage: { any: "equipment.manage" },
    transact: { any: "equipment.manage", own: "equipment.transact_own" },
  },
  workload: {
    read: { any: "workload.view_all", own: "workload.view_own" },
    manage: { any: "workload.manage" },
  },
  workCompletion: {
    read: { any: "work_completion.view_all", own: "work_completion.view_own" },
    submit: { own: "work_completion.submit_own" },
    manage: { any: "work_completion.manage" },
  },
} as const satisfies Record<string, Record<string, AccessRule>>;

export type RecordResource = keyof typeof RECORD_ACCESS;
export type RecordAction<R extends RecordResource> = keyof (typeof RECORD_ACCESS)[R] & string;

/**
 * Decides access to one record. `ownerUserId` MUST come from the database
 * (e.g. assignment.workerId), never from the request body or query string.
 */
export function canAccessRecord<R extends RecordResource>(
  user: { id: string; role: unknown },
  resource: R,
  action: RecordAction<R>,
  ownerUserId: string | null | undefined,
): boolean {
  const rule = (RECORD_ACCESS[resource] as Record<string, AccessRule>)[action];
  if (!rule) return false;
  if (rule.any && hasPermission(user.role, rule.any)) return true;
  if (rule.own && hasPermission(user.role, rule.own)) {
    return typeof ownerUserId === "string" && ownerUserId.length > 0 && ownerUserId === user.id;
  }
  return false;
}
