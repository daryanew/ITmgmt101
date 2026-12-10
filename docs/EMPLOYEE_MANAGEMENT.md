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

State-changing requests must send `Content-Type: application/json`; a browser `Origin` header must match the host.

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

## Pages

| Path | Access |
|---|---|
| `/employees` | Managers: directory with search and filters (role, specialization, status); table on desktop, cards on mobile |
| `/employees/[userId]` | Managers: any profile (incl. manager notes). Workers: only their own (others get "not found") |
| `/employees/[userId]/edit` | Managers: edit profile, activate/deactivate |
| `/profile` | Everyone: redirects to their own profile |

Workload statistics are not shown until the assignment module provides real data.

## Security setup for the new table

`EmployeeProfile` is created by `prisma db push` without RLS. On the development database run `prisma/sql/secure-employee-profile.sql` (rollback: `prisma/sql/rollback-secure-employee-profile.sql`) and then `npm run db:verify-security`, which now covers `EmployeeProfile` too. The same step is required for every future table.

## Future integration with the shared Event model

Not implemented yet — no Event, Order, Assignment, Schedule, WorkCompletion or Workload models exist.

- **Assignment** (after the Event model exists): `eventId → Event.id`, `workerId → User.id`, `status` (`PENDING`, `ACCEPTED`, `DECLINED`, `COMPLETED`, `CANCELLED`), optional `requiredSpecialization` (code from the same list), `assignedById → User.id`. Record owner for `requireRecordAccess` = `workerId`.
- **Schedule**: a query over a worker's assignments and the events' times, not a separate table at first.
- **WorkCompletion**: linked 1:1 to an assignment; submitted by the worker (`work_completion.submit_own`), approved by a manager.
- **Workload**: computed from assignments (count/hours per period), not stored. The profile's Workload section will show it then.
- Candidate selection: active users (`User.isActive`) whose `EmployeeProfile.specializations` contains the required code.
- Needed from the Event team: model name and the fields `id`, `startsAt`, `endsAt`, `status`, `location`, plus an agreed order for schema changes in the shared database.

## Tests

- `npm run verify:employees` — unit checks (validation allowlists, DTO privacy, Telegram sign-in never writes to `User`).
- `npm run verify:employees -- --url http://127.0.0.1:3000` — HTTP checks through development sign-in. **Writes to the development database** (profile edits, status changes, sessions, audit events); profile and status changes are restored at the end.
- `npm run verify:permissions`, `npm run db:verify-security`.
