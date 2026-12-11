# Unified Employee & Team Management — Summary

Branch `feature/employee-management`, after merge commit `dbc40f5`. Details: [EMPLOYEE_MANAGEMENT.md](EMPLOYEE_MANAGEMENT.md), [ROLES_AND_PERMISSIONS.md](ROLES_AND_PERMISSIONS.md), [MAIN_INTEGRATION_ANALYSIS.md](MAIN_INTEGRATION_ANALYSIS.md).

## Completed functionality

- **Single employee directory (`/employees`):** search, filters, profiles, editing, activation and deactivation, and **employee registration** (`/employees/new`, numeric Telegram ID, creates WORKER accounts only).
- **Assignments (`/team`, navigation label "Assignments"):**
  - assignment creation;
  - filters by assignee and status;
  - status changes by managers;
  - assignee names link to employee profiles.
  - The existing *Team members* panel is kept until its author agrees to remove it. It now uses the shared services and shows no Telegram IDs.
- **Worker workspace:** *My assignments* offers only the allowed status transitions.
- **Employee profile:**
  - **Assignment Summary** with real task counts by status. These are explicitly not a workload measure; there are no scores.
  - **Account** section showing only the last four characters of the Telegram ID, visible only with `users.manage`.
- **Shared services:** `src/lib/employees/service.ts` (`registerEmployee`, `listTeamWorkers`, `setEmployeeActive`, …) and the new `src/lib/assignments/service.ts`. The Team and Employees routes no longer have separate implementations.

## Security improvements

- **Central authorization:** every Team and Assignment route uses `requireUser`/`requirePermission` and `canAccessRecord`. Record owners are read from the database, and unknown roles are denied. Before this change, an unknown role could change any assignment.
- **Single deactivation path:** activation and deactivation always go through `setEmployeeActive`. Sessions are revoked immediately, a manager cannot deactivate themselves, and the last active manager is protected (also on `PATCH /api/team/[id]`).
- **Request validation and CSRF:** allowlists reject unknown fields such as `role` or `status`. Every mutation requires a same-origin JSON request.
- **Transactional audit:** an audit record with the real actor is written in the same transaction as the change: `employee.register`, `assignment.create`, `assignment.status_change`, `employee.activate` / `employee.deactivate`. Audit metadata never contains Telegram IDs.
- **Status rules:**
  - workers may change TODO → IN_PROGRESS, IN_PROGRESS → DONE and IN_PROGRESS → TODO, and cannot reopen DONE;
  - managers may make any change;
  - repeating the same status is idempotent;
  - an update based on a stale status returns 409.
- **Concurrency:** status updates lock the assignment row. Assignment creation locks the assignee and creator rows in ID order, so inactive employees cannot receive new assignments, even during a concurrent deactivation.
- **Deactivation keeps assignments:** deactivating an employee never cancels or deletes their assignments.

## API compatibility changes

| Endpoint | Change |
|---|---|
| `GET /api/team` | Same path and shape, but **without `telegramId`**. Its only consumer in the repository, `team-workspace.tsx`, was updated. |
| `POST /api/team` | Response has `telegramIdLast4` instead of `telegramId`. New: audit record, Origin check, `users.manage`, 80-character name limit. |
| `PATCH /api/team/[id]` | Same request and response; now delegates to `setEmployeeActive`. |
| `POST /api/employees` | New canonical registration endpoint. |
| `GET /api/assignments` | Same shape; new optional filters `?assignee=&status=`. |
| `POST /api/assignments` | Same body and response; unknown fields → 400. |
| `PATCH /api/assignments/[id]` | Accepts optional `expectedStatus`. Response is now `{ assignment, changed }`; existing clients only check `response.ok`. |

## Test results (2026-12-11)

The test scripts are **separate suites**. Each `--url` total already includes that script's unit checks.

| Command | Unit checks | HTTP checks | Total | Failed |
|---|---|---|---|---|
| `verify:permissions` | 215 | — | 215 | 0 |
| `verify:employees -- --url …` (directory, profiles, editing, status rules) | 124 | 70 | 194 | 0 |
| `verify:assignments -- --url …` (registration, Team routes, assignments, concurrency, audit) | 68 | 126 | 194 | 0 |
| `verify:dev-auth -- --url …` (development server) | 41 | 19 | 60 | 0 |
| `db:verify-security` | — | — | 54 | 0 |
| Production `verify:dev-auth -- --url … --expect-disabled` | 41 | 18 | 59 | 0 |

TypeScript and ESLint report no errors. The production build succeeds with 21 routes. The equal totals of 194 for the two `--url` suites are a coincidence.

## Defect found by the integration tests: deadlock

- **Symptom:** deactivating a worker while an assignment was being created for them occasionally returned HTTP 500 (PostgreSQL `40P01 deadlock detected`).
- **Cause:** `setEmployeeActive` locks `User` rows `FOR UPDATE` in ID order. `createAssignment` locked the assignee only; the insert's foreign-key check then locked the creator (a manager row) later and out of order.
- **Fix:** `createAssignment` locks the assignee and the creator together with `ORDER BY id FOR SHARE` before any other statement. A repeated race test passed 5 of 5 rounds without errors. Both transactions now take row locks in the same global order.

## Database synchronization for the team

No schema change in this step. If your database does not yet have the `Assignment` table from `main`:

```powershell
npx.cmd prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script   # review: additive only
npx.cmd prisma db push
npx.cmd prisma db execute --file prisma/sql/secure-assignment.sql --schema prisma/schema.prisma
npm.cmd run db:verify-security   # expected: 54/54
```

- `DATABASE_URL` and `DIRECT_URL` must point to **your own** development project. Never commit `.env`.
- The rollback script is `prisma/sql/rollback-secure-assignment.sql`.
- The shared team database is updated only by the team leader.

## Remaining limitations

- The *Team members* panel on `/team` still exists, pending its author's approval.
- **Possible deadlock between profile editing and deactivation (Phase 1 code, not changed in this step):** `updateEmployeeProfile` updates the user row before its audit insert locks the actor, so a profile edit and a deactivation of the same employee at the same moment can still deadlock. PostgreSQL aborts one transaction completely (no partial data), and the user gets an error. Recommended follow-up: lock the target and actor rows in ID order at the start of `updateEmployeeProfile`.
- A worker opening another employee's profile *page* gets the "Employee not found" page with HTTP 200, because of streaming (`loading.tsx`). No data is exposed, and the API returns 403.
- Different button styles on `/team` (dark) and `/employees` (green).
- Not tested on a real phone or inside the Telegram Mini App.
- Extended assignment fields (Event link, required specialization, accept/decline, completion report) need a coordinated schema change.

## Team decisions pending

1. Remove the *Team members* panel from `/team` (author of `/team`).
2. Accept the removal of `telegramId` from `GET /api/team` (any external client must adapt).
3. Unify the button styles between `/team` and `/employees`.
4. Apply the Assignment table and `secure-assignment.sql` to the shared development database (team leader, after merge).
5. Define the extended Assignment model together with the Event module owner.
