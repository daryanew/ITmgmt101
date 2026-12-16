# Roles and permissions

This document is the shared contract for every IOSIS Operations Hub module. The source of truth is [`src/lib/auth/permissions.ts`](../src/lib/auth/permissions.ts); server-side enforcement lives in [`src/lib/auth/authorize.ts`](../src/lib/auth/authorize.ts).

## Roles

The application has exactly two system roles, defined by the Prisma enum `UserRole`. Do not add roles without team agreement.

| Role | Who | Scope |
|---|---|---|
| `MANAGER` | Company management and operations managers | All records: orders, quotations, finance, employees, assignments, scheduling, workload, equipment, work completion, reports, user administration, audit history |
| `WORKER` | Field staff | Only their own assignments, schedule, assigned equipment, personal workload and work completion |

- There is **no limit** on the number of managers or workers. Every manager has **identical** permissions and can manage records created by any other manager.
- Each person has their own `User` record, sessions and audit history, even when two people share a role.
- Any other role value (missing, misspelled, a future role not yet supported) is **denied everything**. It never falls back to worker access.

## Permissions

| Permission | MANAGER | WORKER | Kind |
|---|:---:|:---:|---|
| `orders.view` / `orders.manage` | ✅ / ✅ | — | read / write |
| `quotes.view` / `quotes.manage` | ✅ / ✅ | — | read / write |
| `finance.view` | ✅ | — | read |
| `employees.view` / `employees.manage` | ✅ / ✅ | — | read / write |
| `assignments.view_all` / `assignments.manage` | ✅ / ✅ | — | read / write |
| `schedule.view_all` / `schedule.manage` | ✅ / ✅ | — | read / write |
| `workload.view_all` / `workload.manage` | ✅ / ✅ | — | read / write |
| `equipment.view_all` / `equipment.manage` | ✅ / ✅ | — | read / manage |
| `work_completion.view_all` / `work_completion.manage` | ✅ / ✅ | — | read / write |
| `reports.view` | ✅ | — | read |
| `users.manage` | ✅ | — | write (user administration, incl. roles) |
| `audit.view` | ✅ | — | read |
| `employees.view_own` | ✅ | ✅ | read own employee profile |
| `assignments.view_own` | — | ✅ | read, own records only |
| `assignments.respond_own` | — | ✅ | write: accept/decline own assignment |
| `schedule.view_own` | — | ✅ | read, own |
| `equipment.view_own` | — | ✅ | read, own |
| `equipment.transact_own` | — | ✅ | write: confirm checkout and return of personally allocated equipment |
| `workload.view_own` | ✅ | ✅ | read, own |
| `work_completion.view_own` | — | ✅ | read, own |
| `work_completion.submit_own` | — | ✅ | write: report completion of own work |
| `availability.manage_own` | — | ✅ | write: manage own unavailability (time off). Added in scheduling Stage 3.1 (design U5). Managers use `schedule.manage`. |

### Read is not write

Permission to **view** a record never grants permission to **change** it. `*.view*` permissions allow reading only; changes require `*.manage`, `*.respond_own`, `*.submit_own` or the explicit `equipment.transact_own` permission. Each endpoint must check the permission for what it actually does (a `GET` checks a read permission, a `PATCH`/`POST`/`DELETE` checks a write permission).

Record-level rules are listed in `RECORD_ACCESS` in `permissions.ts`, with read and write actions separated:

| Resource | `read` | write actions |
|---|---|---|
| `employeeProfile` | `employees.view` or own + `employees.view_own` (owner = the employee's `User.id`) | `manage` (`employees.manage`) |
| `assignment` | `assignments.view_all` or own + `assignments.view_own` (owner = `Assignment.assigneeId`) | `manage` (`assignments.manage`), `respond` (own + `assignments.respond_own`), `updateStatus` (`assignments.manage`, or own + `assignments.respond_own`) |
| `schedule` | `schedule.view_all` or own + `schedule.view_own` | `manage` (`schedule.manage`) |
| `equipment` | `equipment.view_all` or own + `equipment.view_own` | `manage` (`equipment.manage`); `transact` (`equipment.manage`, or own + `equipment.transact_own`, scoped to an active allocation's responsible user) |
| `workload` | `workload.view_all` or own + `workload.view_own` | `manage` (`workload.manage`) |
| `workCompletion` | `work_completion.view_all` or own + `work_completion.view_own` | `submit` (own + `work_completion.submit_own`), `manage` (`work_completion.manage`) |
| `availability` | `schedule.view_all` or own + `schedule.view_own` (owner = `EmployeeUnavailability.userId`) | `manage` (`schedule.manage`, or own + `availability.manage_own`) |
| `shiftCrew` | `schedule.view_all` or own + `schedule.view_own`, where "own" means the database shows the viewer on that shift (`canViewShiftCrew`). Workers see only display name, Team Lead flag and duty (N3). | `manage` (`assignments.manage`) |

### Implemented routes and their permissions

| Route | Permission / rule | Audit action |
|---|---|---|
| `GET /api/employees` | `employees.view` | — |
| `POST /api/employees` (register) | `users.manage` | `employee.register` |
| `GET /api/employees/[userId]` | `employeeProfile.read` (own or `employees.view`) | — |
| `PATCH /api/employees/[userId]` | `employeeProfile.manage` | `employee.profile.update` |
| `POST /api/employees/[userId]/status` | `employeeProfile.manage` (`setEmployeeActive`) | `employee.activate` / `employee.deactivate` |
| `GET /api/team` | `employees.view` (no Telegram IDs) | — |
| `POST /api/team` (register, compatibility) | `users.manage` (`registerEmployee`) | `employee.register` |
| `PATCH /api/team/[id]` (compatibility, workers only) | `employees.manage` (`setEmployeeActive`) | `employee.activate` / `employee.deactivate` |
| `GET /api/assignments` | `assignments.view_all`, or `assignments.view_own` filtered to the signed-in user | — |
| `POST /api/assignments` | `assignments.manage`; assignee must be an active WORKER | `assignment.create` |
| `PATCH /api/assignments/[id]` | `assignment.updateStatus` (owner from the database) + transition rules | `assignment.status_change` |

Scheduling routes (request bodies, rules and audit actions: `SCHEDULING_DESIGN.md` §23.16-23.30):

| Route | Permission / rule |
|---|---|
| `GET /api/shifts`, `GET /api/shifts/[id]`, `GET /api/shifts/[id]/staffing` | `schedule.view_all` |
| `POST /api/shifts`, `PATCH /api/shifts/[id]`, shift `cancel`, `requirements`, `long-duration-ack`, `reschedule` (and preview) | `schedule.manage` |
| `POST /api/shifts/[id]/assignments`, `team-lead`; `GET /api/shifts/[id]/recommendations` | `assignments.manage` |
| `GET /api/shifts/[id]/crew` | `shiftCrew.read` |
| Assignment `cancel`, `reassign`, `conflicts`, `overrides`, `travel-cover`, `timing`, `end` | `assignments.manage` |
| Assignment `respond`, `progress` | own assignment, or `assignments.manage` |
| `GET`/`POST /api/availability`, `PATCH`/`DELETE /api/availability/[id]` | `availability` records (own, or manager) |
| `GET /api/me/schedule`, `GET /api/me/assignments/[id]` | `schedule.view_own` |
| `GET /api/shifts/[id]/assignments`, `GET /api/assignments/[id]` | `assignments.view_all` |
| `GET /api/assignments/[id]/history` | `audit.view` |
| `GET /api/employees/[userId]/schedule`, `GET /api/availability?scope=team` | `schedule.view_all` |
| `GET /api/workload` / `GET /api/me/workload` | `workload.view_all` / `workload.view_own` |
| `GET /api/employees/[userId]/deactivation-impact` | `employees.manage` |
| `POST /api/me/assignments/[id]/work-reports` | `work_completion.submit_own`, own assignment only (another person's is 404) |
| `GET /api/me/attendance`, `GET /api/me/performance` | `work_completion.view_own`, own data only |
| `GET /api/assignments/[id]/attendance`, `GET /api/attendance`, `GET /api/performance`, `GET /api/performance/employees/[userId]` | `work_completion.view_all` |
| `PUT /api/assignments/[id]/attendance`, `POST /api/work-reports/[id]/review` | `work_completion.manage` |

Employee responses never contain the manager's correction comment, revision history or other people's data.

Event routes (rules: `EVENT_MANAGEMENT_PLAN.md`):

| Route | Permission / rule |
|---|---|
| `GET /api/events`, `GET /api/events/managers`, `GET /api/events/[id]` | `schedule.view_all` |
| `POST /api/events`, `PATCH /api/events/[id]`, `POST /api/events/[id]/status`, `GET`/`POST /api/events/[id]/cancel`, `POST /api/events/[id]/shifts`, `DELETE /api/events/[id]/shifts/[shiftId]` | `schedule.manage` |
| `GET /api/events/[id]/history` | `audit.view` |

Employees have no event route. Their own assignment reads (`schedule.view_own`) include name, type, status, venue,
address, times, responsible manager's name, description, technical requirements and `stillExpected`. They never
include the client, internal notes, the cancellation reason, other people or totals.

Management Dashboard routes and pages (definitions: `MANAGEMENT_DASHBOARD_PLAN.md`). Read-only, managers only:

| Route | Permission / rule |
|---|---|
| `GET /api/dashboard`, `GET /api/dashboard/items`, page `/dashboard/items` | `schedule.view_all`, and in the service also `workload.view_all` and `work_completion.view_all` |

The manager's home page shows the dashboard; an employee's home page is unchanged. The dashboard returns no client
data, notes, comments, override reasons or Telegram ids.

All `POST`/`PATCH` routes also call `rejectCrossOriginRequest` (matching `Origin`, JSON body only).

## Mandatory rules for every business endpoint

1. **Every** business API route and server action must call `requirePermission(...)` or `requireRecordAccess(...)` from `authorize.ts` **before** reading or changing data. Hiding a button in the UI is not a security check.
2. **Ownership comes from the database.** For `requireRecordAccess`, load the record and return its owner (for example `assignment.workerId`). Never use an owner ID, user ID or role sent by the client.
3. **Deny by default.** Never write `if (role === "MANAGER") … else /* worker */ …`. Use `hasPermission` / `switch` with a `default` that denies.
4. **Audit every change** with `recordAudit(tx, user, { action, entityType, entityId, metadata })`, where `user` is the signed-in user returned by the authorization helper. Use the transaction client so the audit record commits or rolls back together with the change. This keeps individual accountability even though all managers share the same permissions.
5. **Role changes** are made only by a server-side administrative endpoint protected by `users.manage`, and are audited. Telegram sign-in never creates users and never changes a role; users cannot choose or raise their own role.
6. Filter list queries for workers by the signed-in user (`where: { workerId: user.id }`) in addition to the permission check.

### Example

```ts
import { NextResponse } from "next/server";
import { authorizationErrorResponse, recordAudit, requireRecordAccess } from "@/lib/auth/authorize";
import { prisma } from "@/lib/prisma";

// Worker accepts or declines their own assignment.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const user = await requireRecordAccess("assignment", "respond", async () => {
      const assignment = await prisma.assignment.findUnique({ where: { id }, select: { workerId: true } });
      return assignment ? { ownerUserId: assignment.workerId } : null; // owner from the database
    });

    const { accepted } = (await request.json()) as { accepted: boolean };
    await prisma.$transaction(async (tx) => {
      await tx.assignment.update({ where: { id }, data: { status: accepted ? "ACCEPTED" : "DECLINED" } });
      await recordAudit(tx, user, { action: "assignment.respond", entityType: "Assignment", entityId: id, metadata: { accepted } });
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    const denied = authorizationErrorResponse(error);
    if (denied) return denied;
    throw error;
  }
}
```

(The example shows the pattern for a future accept/decline action; the current `Assignment` model uses `assigneeId` and has no `ACCEPTED`/`DECLINED` status. The implemented status endpoint is in `src/lib/assignments/service.ts`.)

## Review checklist for pull requests

- [ ] Every new route/server action calls `requirePermission` or `requireRecordAccess` first.
- [ ] Read endpoints check read permissions; write endpoints check write permissions.
- [ ] Record owners are loaded from the database, not from the request.
- [ ] Worker list queries are filtered by the signed-in user's ID.
- [ ] Every change writes an audit record with the real actor.
- [ ] No `else` branch grants worker (or any) access to an unknown role.
- [ ] New permissions are added to `permissions.ts`, this document and `scripts/verify-permissions.mjs`.

## Tests

`npm run verify:permissions` (Windows PowerShell: `npm.cmd run verify:permissions`) checks the permission matrix, deny-by-default, read/write separation and ownership rules. `npm run verify:assignments` checks assignment validation, status transitions and the security properties of the assignment service. Node.js 22.18 or later is required for these scripts.
