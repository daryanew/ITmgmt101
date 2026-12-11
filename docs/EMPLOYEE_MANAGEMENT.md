# Employee Management (Member 2 — Phase 1)

Employee directory, profiles, professional information and account status. Independent of the future Event/Order modules.

## Data model

| Data | Stored in | Owner / changed by |
|---|---|---|
| ID, working display name, Telegram username, system role, active status | `User` (existing) | see contract below |
| Job title, specializations, phone, manager notes | `EmployeeProfile` (new, optional 1:1, `userId` = primary key) | managers via `PATCH /api/employees/[userId]` |

- A missing `EmployeeProfile` row is normal: the employee can sign in and use the app; the UI shows empty fields. The row is created (`upsert`) the first time a manager saves professional data.
- No user information is duplicated in `EmployeeProfile`.
- Specializations are stored as stable codes from [`src/lib/employees/specializations.ts`](../src/lib/employees/specializations.ts). To add one, add a line there. Labels may change; codes must not. **Specializations are skills, not authorization roles** — never use them in permission checks.

### `User.displayName` contract

`User.displayName` is the employee's **working display name**, owned by IOSIS.

1. It is set when the account is provisioned (Telegram bot module).
2. After that it is changed **only** by managers through `PATCH /api/employees/[userId]` (`employees.manage`), and every change is audited with the old and new value.
3. Telegram sign-in (`POST /api/auth/telegram`) **never writes** to `User` — it only reads the user by `telegramId`. `npm run verify:employees` checks this.
4. The Telegram bot must treat `displayName` and `role` as **create-only**: on later synchronisation it must not overwrite them. It may update `username` (the Telegram handle belongs to Telegram).
5. `telegramId`, `username`, `role` and `isActive` can never be changed through the profile operation.

## API

All responses are JSON. `telegramId` is never returned. `managerNotes` is present only for viewers with `employees.manage`; for workers the key is absent.

| Method and path | Authorization | Notes |
|---|---|---|
| `GET /api/employees?q=&role=&specialization=&status=&cursor=` | `employees.view` | Search by display name or username; `role` = `MANAGER`/`WORKER`/`all`; `status` = `active` (default)/`inactive`/`all`; 50 per page, `nextCursor` for the next page. Unknown parameters → 400. |
| `GET /api/employees/[userId]` | record rule `employeeProfile.read` | Workers: only their own profile (others → 403). Managers: any; unknown ID → 404. |
| `PATCH /api/employees/[userId]` | record rule `employeeProfile.manage` | Body may contain only `displayName`, `jobTitle`, `specializations`, `phone`, `managerNotes`. Any other key → 400. Empty strings clear optional fields. |
| `POST /api/employees/[userId]/status` | record rule `employeeProfile.manage` | Body exactly `{ "isActive": boolean }`. |
| `POST /api/employees` | `users.manage` | Registers a WORKER. Body exactly `{ "displayName", "telegramId" }` (numeric Telegram user ID, 1–20 digits, no leading zero; name 1–80 characters). Any other key, including `role` or `isActive`, → 400. Duplicate Telegram ID → 409 without revealing the owner. Response: `{ employee, telegramIdLast4 }`. |

State-changing requests must send `Content-Type: application/json`; a browser `Origin` header must match the host.

### Employee registration and Telegram IDs

- Registration creates **WORKER** accounts only, active immediately. Managers are provisioned by a separate administrative process; no client can choose or raise a role.
- The **full Telegram ID** is entered once by the manager and stored on `User.telegramId`. It is never returned in lists, profiles or worker-facing responses, and never written to audit metadata.
- Account administrators (`users.manage`) see only the **last four characters** in the profile's *Account* section (for example `•••• 4821`). Demo accounts have non-numeric development IDs, so they show `•••• -001`.
- The 80-character name limit applies to new registrations and edits. Existing names are not changed (no stored name is longer than 80 characters as of 2026-12-11).

### Unified workflow with Team & Assignments

- `/employees` is the single employee directory: search, filters, profiles, editing, activation and registration (`/employees/new`).
- `/team` (navigation label **Assignments**) focuses on task allocation. Its compatibility endpoints use the same services:
  - `GET /api/team` → `listTeamWorkers` (workers only, no Telegram IDs);
  - `POST /api/team` → `registerEmployee`;
  - `PATCH /api/team/[id]` → `setEmployeeActive`, so session revocation, audit and the last-active-manager rule apply everywhere.
- The *Team members* panel on `/team` is kept until the author of `/team` agrees to remove it. Its functionality is already available in `/employees`, and the panel links names to employee profiles.
- Deactivating an employee never cancels, reassigns or deletes their assignments. Inactive employees cannot receive new assignments.

### Status rules

- A manager cannot deactivate their own account (400).
- The last active manager cannot be deactivated (409). The transaction locks the active manager rows, so two managers deactivating each other at the same moment cannot both succeed.
- Every status change deletes all of the employee's sessions in the same transaction: a deactivated employee is signed out immediately and cannot sign in again (Telegram and development sign-in both reject inactive users); a reactivated employee must sign in again.
- Setting the current status again is a no-op (`changed: false`, no audit record).

### Audit

Written in the same transaction as the change, with `actorId` = the signed-in manager:

| Action | Metadata |
|---|---|
| `employee.profile.update` | `changedFields`, and `displayName: { from, to }` when the name changed. Phone numbers and note text are not copied into the audit log. |
| `employee.deactivate` / `employee.activate` | `sessionsRevoked` |
| `employee.register` | `role` (`WORKER`), `displayName`; never the Telegram ID |
| `assignment.create` | `assigneeId`, `status`, `dueAt` |
| `assignment.status_change` | `from`, `to` (no record for an unchanged status) |

### Assignments

| Method and path | Authorization | Notes |
|---|---|---|
| `GET /api/assignments?assignee=&status=` | `assignments.view_all` (all) or `assignments.view_own` (only own) | Workers always receive only their own assignments, whatever the filters say. |
| `POST /api/assignments` | `assignments.manage` | Body: `title` (1–120), `description` (≤ 2000, optional), `assigneeId`, `dueAt` (optional date). Other keys → 400. The assignee must be an active WORKER. The assignee and creator rows are locked (`FOR SHARE`, in ID order) so a concurrent deactivation cannot slip in, and the two transactions cannot deadlock. |
| `PATCH /api/assignments/[id]` | record rule `assignment.updateStatus` (owner = `assigneeId` from the database) | Body: `{ status, expectedStatus? }`. Response `{ assignment, changed }`. |

Status rules:

- Workers: `TODO → IN_PROGRESS`, `IN_PROGRESS → DONE`, `IN_PROGRESS → TODO`. Other changes → 400. A worker cannot reopen a `DONE` assignment.
- Managers: any change between valid statuses, on any assignment (both managers have equal rights).
- The same status again → `changed: false`, no audit record.
- The row is locked `FOR UPDATE`. If `expectedStatus` (the status the client last saw) no longer matches, the update is rejected with 409, so a stale screen cannot overwrite a newer change.

## Pages

| Path | Access |
|---|---|
| `/employees` | Managers: directory with search and filters (role, specialization, status); table on desktop, cards on mobile |
| `/employees/[userId]` | Managers: any profile (incl. manager notes). Workers: only their own (others get "not found") |
| `/employees/[userId]/edit` | Managers: edit profile, activate/deactivate |
| `/profile` | Everyone: redirects to their own profile |
| `/employees/new` | Account administrators (`users.manage`): register a worker |
| `/team` (label *Assignments*) | Managers: create assignments, filter by assignee and status, change status; assignee names link to profiles |

The profile's **Assignment Summary** shows the employee's real task counts by status (To do / In progress / Done / Total). It is labelled as task counts, not workload: no workload or performance score is calculated.

## Security setup for the new table

`EmployeeProfile` is created by `prisma db push` without RLS. On the development database run `prisma/sql/secure-employee-profile.sql` (rollback: `prisma/sql/rollback-secure-employee-profile.sql`) and then `npm run db:verify-security`, which now covers `EmployeeProfile` too. The same step is required for every future table.

## Future integration with the shared Event model

The basic `Assignment` model from `main` is integrated (see above). Not implemented yet: Event, Order, Schedule, WorkCompletion and Workload models, and the extended assignment fields below.

- **Assignment** (after the Event model exists): `eventId → Event.id`, `workerId → User.id`, `status` (`PENDING`, `ACCEPTED`, `DECLINED`, `COMPLETED`, `CANCELLED`), optional `requiredSpecialization` (code from the same list), `assignedById → User.id`. Record owner for `requireRecordAccess` = `workerId`.
- **Schedule**: a query over a worker's assignments and the events' times, not a separate table at first.
- **WorkCompletion**: linked 1:1 to an assignment; submitted by the worker (`work_completion.submit_own`), approved by a manager.
- **Workload**: computed from assignments (count/hours per period), not stored. The profile's Workload section will show it then.
- Candidate selection: active users (`User.isActive`) whose `EmployeeProfile.specializations` contains the required code.
- Needed from the Event team: model name and the fields `id`, `startsAt`, `endsAt`, `status`, `location`, plus an agreed order for schema changes in the shared database.

## Tests

- `npm run verify:employees` — unit checks (validation allowlists, DTO privacy, Telegram sign-in never writes to `User`).
- `npm run verify:employees -- --url http://127.0.0.1:3000` — HTTP checks through development sign-in. **Writes to the development database** (profile edits, status changes, sessions, audit events); profile and status changes are restored at the end.
- `npm run verify:permissions`, `npm run verify:assignments`, `npm run db:verify-security`.

### HTTP integration tests for the unified workflow

`npm run verify:assignments -- --url http://127.0.0.1:3000` (dev server started with `npm run dev:local`). Last run on 2026-12-11: **194/194 passed**.

The tests **create and change records** in the development database and refuse to run against any other database.
- They use the demo personas `manager-01`, `manager-02`, `worker-02`, `worker-03` and `worker-04`, plus up to 3 temporary test workers per run. Test workers have numeric Telegram IDs that start with `9<run timestamp>`, which is far longer than real IDs, and they never sign in.
- Test assignments have titles that start with `[verify <run timestamp>]`.
- `finally` deletes only this run's assignments, by ID or title prefix, and this run's test workers (ID, prefix and the WORKER role must all match). It restores the demo accounts' status and deletes only this run's sessions, matched by cookie hash.
- Audit records are kept, and the run prints how many it added (about 40).

Scenarios covered:

1. **Registration:**
   - `POST /api/employees` as a manager → 201, `employee.register` audit with the real actor, no full Telegram ID in the response or audit;
   - as a worker → 403; signed out → 401;
   - duplicate Telegram ID → 409;
   - `role: "MANAGER"` in the body → 400;
   - `POST /api/team` → same behaviour.
2. **Telegram ID privacy:** `GET /api/team`, `GET /api/employees`, `GET /api/employees/[id]` (as a manager and as a worker) and `GET /api/assignments` contain no `telegramId`.
3. **Activation:**
   - `PATCH /api/team/[id]` deactivates the test worker → their session is revoked (old cookie → 401), dev sign-in → 403, `employee.deactivate` audit;
   - reactivation → the old session stays invalid;
   - a manager target → 404;
   - cross-origin request → 403.
4. **Assignment creation:**
   - manager-01 → 201 and `assignment.create` audit;
   - manager-02 sees the assignment and can change it;
   - a worker → 403;
   - inactive assignee or a manager as assignee → 400;
   - an unknown body key → 400.
5. **Status transitions:**
   - the worker moves TODO → IN_PROGRESS → DONE → 200 and audit records;
   - DONE → TODO as the worker → 400; as a manager → 200;
   - the same status → `changed: false` with no new audit record;
   - a stale `expectedStatus` → 409.
6. **Concurrency:** two parallel status updates with the same `expectedStatus` → exactly one succeeds and one gets 409.
7. **Ownership:** worker-02 cannot change worker-03's assignment (403), and `GET /api/assignments?assignee=<worker-03>` as worker-02 returns only worker-02's assignments.
8. **Deactivation keeps assignments:** after deactivating the assignee, their assignments still exist unchanged.
9. **Concurrent deactivation and creation:** 5 rounds of parallel deactivation (`/api/team/[id]`) and assignment creation for the same worker never produce a server error. The first run found a deadlock (HTTP 500); it was fixed by locking the assignee and creator rows in ID order.
9a. **Concurrent profile update and deactivation:** a fresh test worker (whose ID sorts after manager-01's, the deadlock-prone order) is used for 10 rounds of a two-way race (manager-01 renames the worker while manager-02 deactivates them through `/api/team/[id]`) and 10 rounds of a three-way race (rename + deactivation through `/api/employees/[id]/status` + assignment creation). Expected: no HTTP 500; both the rename and the deactivation are applied; one audit record per successful change; the requests overlap in time in every round. Before the fix this race reproduced a `40P01` deadlock (HTTP 500); it was fixed by locking the target and actor rows in ID order at the start of `updateEmployeeProfile`.
10. **Assignment Summary:** counts on the profile page (manager view, the worker's own view, an inactive employee, an employee with no assignments) match the database.
11. **Audit:** one record per real change, none for rejected or idempotent requests; every record has the real actor; no Telegram IDs in metadata.
12. **Regression:** `npm run verify:employees -- --url`, `verify:dev-auth --url`, production `verify:dev-auth --expect-disabled`, `db:verify-security` (54/54).

Known behaviour: a worker opening another employee's profile page gets the "Employee not found" page with **HTTP 200**, not 404. The `/employees` segment has a `loading.tsx`, so streaming starts before `notFound()`. No data of the other employee is sent; the API returns 403.
