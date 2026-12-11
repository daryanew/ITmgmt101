# Integration Analysis: `feature/employee-management` vs `origin/main`

Status: `origin/main` has been **merged into `feature/employee-management`** (section 5a). Nothing in `main` itself was changed or deleted. The integration plan in section 5b is a **proposal** that has not been implemented.

- Branch head: `a239618` — "Add Phase 1 Employee Management with centralized RBAC".
- `origin/main` analysed at **`526c873`** (fetched with GitHub Desktop on 2026-12-11). This analysis was first prepared against `13d584b` and then updated.
- Merge base: `aa19fac` ("Add IOSIS Operations Hub foundation").
- Commits on `main` since the merge base (6):
  - `7038965` Configure Prisma for Supabase poolers;
  - `04bea35` Add Telegram browser login and team assignments;
  - `f2df42e`, `13d584b` deployment identity retries;
  - `1592357` Fix Telegram login redirect navigation;
  - `526c873` docs: add team onboarding guide.

### Changes since `13d584b`

| Commit | Files | Content | Impact on integration |
|---|---|---|---|
| `1592357` Fix Telegram login redirect navigation | `src/components/sign-in.tsx`, `src/app/globals.css` | The "Continue with Telegram" `<Link>` becomes a `<button>` with `window.location.assign("/api/auth/telegram/login")`; `.telegram-login-button` gets `border: 0`, `cursor: pointer`, `font-family: inherit` | `sign-in.tsx` still conflicts (same region as before). Resolution: keep `main`'s `<button>` version and add our `devSignInOptions` prop and `<DevSignIn />`. `globals.css` still merges automatically. |
| `526c873` docs: add team onboarding guide | `README.md`, `docs/TEAM_ONBOARDING.md` (new) | Project links section in the README; onboarding guide (environment setup, shared Supabase development project, `db:push` caution, team branch → pull request workflow) | `README.md` still conflicts. Resolution: keep `main`'s new "Project links and onboarding" section as well as our sections. `TEAM_ONBOARDING.md` is new and does not conflict. The workflow it describes (feature branch → pull request against `main`) matches this plan. |

No changes to `prisma/schema.prisma`, dependencies, environment variables, API routes or `Assignment` since `13d584b`.

Database note: `TEAM_ONBOARDING.md` names a shared Supabase **team** development project. Member 2's personal development database (used for all testing in this branch) is a different project; this was verified by comparing project refs without printing credentials. Applying this branch's schema and RLS changes to the shared team development project is a separate step that requires approval (see section 5, step 4).

## 1. Merge conflict forecast (`git merge-tree`, no working-tree changes)

| File | Result |
|---|---|
| `prisma/schema.prisma` | **Conflict**: both sides edited the `User` model |
| `src/app/page.tsx` | **Conflict**: both sides changed the manager module cards and the worker screen |
| `src/components/sign-in.tsx` | **Conflict**: browser login button (now a `<button>`, `1592357`) and auth error messages vs dev sign-in prop |
| `README.md` | **Conflict**: both sides rewrote the feature list and integration contract; `main` also added "Project links and onboarding" (`526c873`) |
| `docs/TEAM_ONBOARDING.md` | New on `main`, no conflict |
| `.env.example`, `package.json`, `src/app/globals.css` | Merge automatically. Re-check `globals.css`: both sides add `.module-card-link` styles. |

## 2. Comparison

| Feature | Our implementation | Main implementation | Overlap or conflict | Recommended integration approach |
|---|---|---|---|---|
| Employee list | `/employees` directory with search and filters (role, specialization, status), profiles, cursor pagination; all roles; DTO never exposes `telegramId` | `/team` "Team members" list (`GET /api/team`): workers only, returns `telegramId` to managers | **Overlap**: two staff lists | Keep both for now. Link `/team` member names to `/employees/[id]`. Later, reuse `listEmployees` in `/team` or let the team owner decide which list remains. |
| Add worker (provisioning) | Not implemented (out of scope; `users.manage` permission reserved) | `POST /api/team` creates a `WORKER` from a numeric Telegram ID and display name | Complementary | Keep `main`'s feature. Add `requirePermission("employees.manage")` and an `employee.create` audit record. |
| Activate / deactivate | `POST /api/employees/[id]/status`: one transaction with row locks; forbids self-deactivation; protects the last active manager; deletes all sessions; `AuditEvent`; same-origin JSON check | `PATCH /api/team/[id]`: workers only; plain update of `isActive`; no audit, no session deletion, no Origin check | **Duplicate, with different guarantees.** In `main`, access is blocked while the worker is inactive, because `getCurrentUser` checks `isActive`. However, a session is only deleted when it is used during the inactive period. A session that was not used before reactivation becomes valid again. | Keep the `main` endpoint and UI, but make the route call `setEmployeeActive()` from `src/lib/employees/service.ts`. Requires approval from the `/team` owner. |
| Edit employee data | Name, job title, specializations, phone, manager notes (allowlist validation, audit) | None | No overlap | Keep ours. |
| Assignments | Not implemented. Permissions `assignments.*` and `RECORD_ACCESS.assignment` are defined but unused. | `Assignment` model; `GET`/`POST /api/assignments`; `PATCH /api/assignments/[id]` (status); manager UI in `/team`; worker "My assignments" on the home page | Complementary; this is Member 2's area | Keep `main`'s model and UI as the foundation. Member 2 extends them (section 4). |
| Authorization | Central deny-by-default `permissions.ts`, `requirePermission` / `requireRecordAccess`, ownership loaded from the DB | Inline `user.role === "MANAGER"` checks; worker ownership `assignment.assigneeId === user.id` | Same intent, different mechanism. `main`'s inline checks treat any non-manager as a worker for reads (`GET /api/assignments`), which is not deny-by-default. | Migrate `main`'s routes to the helpers: `assignments.view_all` / `view_own`, `assignments.manage`, `assignments.respond_own`, `employees.manage`. Behaviour stays the same for MANAGER and WORKER. |
| Audit | `recordAudit` inside transactions (`employee.*`, `auth.dev_login`) | No audit for team or assignment actions | Gap in `main` | Add `assignment.create`, `assignment.status.update`, `employee.create`, `employee.activate` / `employee.deactivate`. |
| Mini App sign-in | Unchanged | Unchanged | None | — |
| Browser Telegram sign-in | Not implemented | OIDC code flow with state, nonce and PKCE; `jose` JWKS verification; only reads `User` by numeric `telegramId` | Compatible. It cannot sign in demo users (`dev-` IDs are non-numeric), and it respects the `displayName` contract. | Keep as is. Merge `sign-in.tsx` by keeping both the "Continue with Telegram" button and `<DevSignIn />`. Extend the static "Telegram sign-in does not write to User" test to the callback route. |
| Development sign-in | Locked to development: flag, loopback, dev database ref | None | None | Keep. Document that it is local-only. |
| Landing page routing | `switch (parseRole(...))`; unknown role → "Access not configured"; Employees and My profile links | Manager card "Team & assignments" → `/team`; worker screen renders `<MyAssignments />` | **Conflict** in the same lines | Keep `main`'s `/team` card and `<MyAssignments />`. Add an "Employees" card or header link. Keep our deny-by-default switch and the "View my profile" button. |
| Prisma schema | `EmployeeProfile` + `User.employeeProfile` | `directUrl`, `AssignmentStatus`, `Assignment`, `User.assignedTasks` / `createdTasks` | **Conflict** in `User`, additive otherwise | Union of both (see section 3). |
| Dependencies | None added | `jose` ^6.3.1 | None | `npm install` after the merge. |
| Environment variables | `DEV_AUTH_ENABLED`, `DEV_DATABASE_PROJECT_REF` (local only) | `DIRECT_URL` (pooler, port 5432), `TELEGRAM_LOGIN_CLIENT_ID` / `_SECRET` / `_REDIRECT_URI`; `DATABASE_URL` on transaction pooler 6543 | Additive | Merge `.env.example` (automatic). Every developer must add `DIRECT_URL` to `.env`. Our project-ref check already supports the 6543 pooler URL. |
| Supabase security | RLS and revoked Data API privileges for `User`, `AuthSession`, `AuditEvent`, `EmployeeProfile`; verification script | No RLS step for `Assignment` | Gap | Apply the same RLS and revoke pattern to `"Assignment"` and add it to `scripts/verify-db-security.mjs`, with database approval. |

## 3. Proposed `User` model after the merge

```prisma
model User {
  id              String           @id @default(cuid())
  telegramId      String           @unique
  displayName     String
  username        String?
  role            UserRole
  isActive        Boolean          @default(true)
  sessions        AuthSession[]
  auditEvents     AuditEvent[]     @relation("AuditActor")
  assignedTasks   Assignment[]     @relation("AssignedTasks")
  createdTasks    Assignment[]     @relation("CreatedTasks")
  employeeProfile EmployeeProfile?
  createdAt       DateTime         @default(now())
  updatedAt       DateTime         @updatedAt

  @@index([role, isActive])
}
```

All other models from both sides are kept unchanged. The datasource keeps `directUrl = env("DIRECT_URL")`.

## 4. The `Assignment` model on `main`

Exact current definition (`origin/main:prisma/schema.prisma`):

```prisma
enum AssignmentStatus {
  TODO
  IN_PROGRESS
  DONE
}

model Assignment {
  id          String           @id @default(cuid())
  title       String
  description String?
  status      AssignmentStatus @default(TODO)
  dueAt       DateTime?
  assigneeId  String
  createdById String
  assignee    User             @relation("AssignedTasks", fields: [assigneeId], references: [id], onDelete: Restrict)
  createdBy   User             @relation("CreatedTasks", fields: [createdById], references: [id], onDelete: Restrict)
  createdAt   DateTime         @default(now())
  updatedAt   DateTime         @updatedAt

  @@index([assigneeId, status])
  @@index([createdById, createdAt])
}
```

**Already implemented on `main`:**
- Managers create a task with a title, description and optional due date for one active worker.
- Managers see all assignments; workers see only their own.
- Workers change the status of their own assignments (`TODO` → `IN_PROGRESS` → `DONE`); managers can change any.
- UI: "Assignments" panel in `/team` and "My assignments" on the worker home screen.

**Remaining for Member 2 (Employee Assignment & Workload Management):**
- Link to the shared `Event` model (`eventId`) once the Event owner defines it; schedule fields (`startsAt`, `endsAt`) instead of, or in addition to, `dueAt`.
- Accept or decline by the worker (`assignments.respond_own`), e.g. statuses `PENDING`, `ACCEPTED`, `DECLINED`, before `IN_PROGRESS` and `DONE`.
- Specialization-based staffing: optional `requiredSpecialization` (codes from `specializations.ts`) and filtering of eligible active employees.
- Conflict detection: no double-booking of a worker for overlapping events.
- Workload: computed per employee and period (assignment counts or hours), shown in the profile "Workload" panel and in the manager overview; not stored.
- Work completion: completion notes and timestamps (`work_completion.submit_own`, `work_completion.manage`).
- Editing, reassigning and cancelling assignments (currently only status changes).
- Audit records for every assignment action.
- Migration of the routes to `permissions.ts` / `authorize.ts`.
- RLS for the `Assignment` table.
- Tests similar to `verify:employees`.

Schema extensions are additive, but they change the shared schema and need team approval before implementation.

## 5a. Merge result (performed 2026-12-11)

`origin/main` (`526c873`) was merged into `feature/employee-management` with a merge commit. Both implementations were preserved; neither side was accepted blindly.

| File | Resolution |
|---|---|
| `prisma/schema.prisma` | `User` contains `assignedTasks`, `createdTasks` **and** `employeeProfile`. `directUrl`, `AssignmentStatus`, `Assignment` and `EmployeeProfile` are kept unchanged. |
| `src/components/sign-in.tsx` | `main`'s message, auth-error handling and "Continue with Telegram" `<button>` (`1592357`), plus our optional `devSignInOptions` prop and `<DevSignIn />`. The prop defaults to `{}`, so `main`'s `/team` page (`<SignIn />` without props) still compiles. |
| `src/app/page.tsx` | Our deny-by-default `switch (parseRole(...))`, `AppHeader` and "Access not configured" screen, combined with `main`'s "Team & assignments" card linking to `/team` and `<MyAssignments />` on the worker screen. The worker "View my profile" button was replaced by the existing "My profile" header link, because `main` removed the empty-state panel that contained it. |
| `src/components/app-header.tsx` (no conflict) | `MANAGER_NAV` gained a "Team & assignments" link, so both `/employees` and `/team` are reachable from every manager page. |
| `README.md` | `main`'s project links, browser sign-in setup and integration contract, plus our permissions, employee management, local development and `displayName` sections. |
| `.env.example`, `package.json`, `package-lock.json`, `src/app/globals.css` | Merged automatically and reviewed. `jose` 6.3.1 is present in both `package.json` and the lock file; `npm install` left the lock file unchanged. |
| `scripts/verify-employees.mjs` | Added 2 static checks: the browser OIDC callback only reads `User` (`displayName` contract). |

## 5b. Detailed integration plan

> **Status (2026-12-11): items 1–4 implemented in the working tree, not yet committed.** See `docs/EMPLOYEE_MANAGEMENT.md` ("Unified workflow with Team & Assignments") and `docs/ROLES_AND_PERMISSIONS.md` ("Implemented routes and their permissions"). Differences from the text below, following the approved decisions:
> - registration requires `users.manage`, not `employees.manage`;
> - `GET /api/team` no longer returns `telegramId` (its only consumer was `src/components/team-workspace.tsx`);
> - the *Team members* panel on `/team` is kept until the author of `/team` agrees to remove it.
>
> Items 5 (extended Assignment fields) and 6 for the shared database are still open. Item 6 was done on the personal development database, see 5c.

### 1. One employee management workflow

- `/employees` is the single directory and profile view: search, filters, professional data, status.
- `/team` remains the operational workspace: registering workers, creating and tracking assignments.
- Link each `/team` member name to `/employees/[id]`.
- Switch `GET /api/team` to `listEmployees({ role: "WORKER" })`, so both pages use one query and one DTO.
- Team decision needed: `/team` shows the Telegram ID, while the employee DTO deliberately omits it. Either add a manager-only `telegramId` field to the DTO, or drop it from `/team`.

### 2. One activation/deactivation path

- `PATCH /api/team/[id]` keeps its URL, request body and response shape `{ worker: { id, isActive } }`, but calls `setEmployeeActive(actor, id, isActive)` from `src/lib/employees/service.ts`.
- This gives every caller the same guarantees:
  - row locks;
  - immediate session revocation;
  - `employee.activate` / `employee.deactivate` audit records;
  - the self-deactivation and last-active-manager rules.
- The current "workers only" restriction of `/team` is kept with a role check before the call. Add `rejectCrossOriginRequest`.

### 3. Central permissions for Team and Assignment routes

| Route | Check |
|---|---|
| `GET /api/team` | `requirePermission("employees.view")` |
| `POST /api/team` | `requirePermission("employees.manage")` |
| `PATCH /api/team/[id]` | `requirePermission("employees.manage")` |
| `GET /api/assignments` | `assignments.view_all` → all records; otherwise `assignments.view_own` → own records; otherwise 403 (unknown roles get nothing) |
| `POST /api/assignments` | `requirePermission("assignments.manage")` |
| `PATCH /api/assignments/[id]` | `requireRecordAccess("assignment", action, loadOwner)`, with the owner loaded from `Assignment.assigneeId`. Managers use `manage`, workers use `respond`. |

All mutating routes get `rejectCrossOriginRequest` and `recordAudit(tx, actor, …)`:
- `employee.create`;
- `assignment.create`;
- `assignment.status.update` (with `from` and `to` values).

Behaviour for MANAGER and WORKER is unchanged; unknown roles are denied.

### 4. Employee registration

- Keep `POST /api/team`: numeric Telegram ID validation, `WORKER` role only, 409 on duplicates.
- Add `employee.create` audit and the permission check.
- `displayName` is set at creation, which follows the existing contract.
- Optionally show an "Add employee" entry point on `/employees` that uses the same endpoint, so there is no second implementation.
- Registering managers stays out of scope; it requires `users.manage`.

### 5. Extending `Assignment` for scheduling and workload

All changes are additive and nullable, so `main`'s existing UI keeps working. They need team approval because they change the shared schema.

- `startsAt`, `endsAt` (`DateTime?`) for scheduling; `dueAt` stays for simple tasks.
- `eventId` (`String?`) once the `Event` model is defined by its owner.
- `requiredSpecialization` (`String?`, code from `specializations.ts`) for staffing suggestions.
- A separate `responseStatus` enum (`PENDING`, `ACCEPTED`, `DECLINED`) plus `respondedAt`, so the existing `TODO` / `IN_PROGRESS` / `DONE` work status is not changed.
- `completedAt`, `completionNote` for work completion.
- An index on `(assigneeId, startsAt)` for workload and overlap queries.
- Workload is computed from assignments per employee and period, not stored. It will feed the "Workload" panel in the employee profile.

### 6. Securing the `Assignment` table

- New `prisma/sql/secure-assignment.sql`:
  ```sql
  ALTER TABLE public."Assignment" ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON TABLE public."Assignment" FROM anon, authenticated;
  ```
  plus `rollback-secure-assignment.sql`.
- Add `"Assignment"` to `TABLES` and `KEY_COLUMN` (`"id"`) in `scripts/verify-db-security.mjs`; the expected total becomes 54 checks.
- Apply immediately after the table is created (`db push`), first to Member 2's personal development database, then by the team leader to the shared team development project. Each step requires separate approval.

### Checks blocked until `DIRECT_URL` and the database schema are updated

| Check | Blocked by |
|---|---|
| `prisma validate`, `prisma db push`, `prisma migrate diff`, `prisma studio` | `DIRECT_URL` missing from `.env`. The schema itself is valid when the variable is set. |
| `/team`, `/api/assignments`, worker "My assignments" at runtime | The `Assignment` table does not exist yet in the personal development database |
| `verify:employees --url` (data-writing HTTP suite) | Needs separate approval. Employee routes are unaffected by the missing table, but the worker home page now loads assignments. |
| `db:verify-security` covering `Assignment` | Table and RLS SQL not yet created |

## 5c. Database synchronization of the personal development database (completed 2026-12-11)

**Result:** all three approved steps were executed against Member 2's personal development database only. The shared team development project was not touched.

| Step | Result |
|---|---|
| Pre-check | Branch `feature/employee-management` at `dbc40f5`. `DATABASE_URL` and `DIRECT_URL` point to the designated personal development project. No development server running. The diff was re-checked immediately before execution and matched the approved 6 statements exactly (no `DROP`, no change to existing tables). |
| 1. `prisma db push` | ✅ "Your database is now in sync". `Assignment` was created with 9 columns, the `AssignmentStatus` enum (`TODO`, `IN_PROGRESS`, `DONE`), the primary key, 2 indexes and 2 foreign keys (`ON DELETE RESTRICT ON UPDATE CASCADE`). The table is empty. |
| 2. `secure-assignment.sql` | ✅ RLS enabled, 0 policies. No ACL entries for `anon`, `authenticated` or `PUBLIC`. Effective table and column privileges of `anon`/`authenticated` (including inherited ones) are none, and neither role is a member of another role. Prisma connects as `postgres` (owner, `BYPASSRLS`). |
| 3. `db:verify-security` | ✅ **54/54**. Every denial was confirmed by PostgreSQL "permission denied". |
| Prisma CRUD on `Assignment` | ✅ Create, read (with relation), update (`TODO` → `IN_PROGRESS`) and delete inside one transaction, which was then rolled back. 0 rows remain. |
| Baseline comparison | ✅ Identical before and after: users (22, all active), employee profiles (22), worker-01 profile, audit records (33), sessions (1), and the columns, constraints, indexes and ACLs of the 4 existing tables. |
| Drift | ✅ `prisma migrate diff --exit-code` reports no remaining difference. |

The rollback script `prisma/sql/rollback-secure-assignment.sql` was not executed.

### Original plan (as approved)

Pre-checks (2026-12-11):
- `DATABASE_URL` and `DIRECT_URL` point to the same project as `DEV_DATABASE_PROJECT_REF`, which is not the shared team project.
- `.env` is ignored by Git and not tracked.
- `prisma validate` passes.

`prisma migrate diff --from-schema-datasource --to-schema-datamodel --script` (read-only) produces:

```sql
CREATE TYPE "AssignmentStatus" AS ENUM ('TODO', 'IN_PROGRESS', 'DONE');

CREATE TABLE "Assignment" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "status" "AssignmentStatus" NOT NULL DEFAULT 'TODO',
    "dueAt" TIMESTAMP(3),
    "assigneeId" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "Assignment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Assignment_assigneeId_status_idx" ON "Assignment"("assigneeId", "status");
CREATE INDEX "Assignment_createdById_createdAt_idx" ON "Assignment"("createdById", "createdAt");
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Assignment" ADD CONSTRAINT "Assignment_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
```

Assessment:
- Strictly additive: one new enum type, one new table, two indexes and two foreign keys on the new table.
- No `ALTER`, `DROP` or data change on `User`, `AuthSession`, `AuditEvent` or `EmployeeProfile`.
- Adding the foreign keys takes a brief lock on `User`; it changes no rows or columns.
- Behavioural note: once assignments exist, deleting a `User` who is assignee or creator of an assignment is blocked (`ON DELETE RESTRICT`). Users are deactivated, not deleted, in this application.
- Between `db push` and the RLS script, the new table is already inaccessible to `anon`/`authenticated`, because the default privileges for new tables grant them nothing. The RLS script adds RLS and an explicit revoke.
- Enum types are usable by `PUBLIC` in PostgreSQL by default, as with the existing `UserRole`. Types expose no data.

Proposed execution order (each step requires approval):
1. `npx.cmd prisma db push` (no `--accept-data-loss`, no `--force-reset`).
2. `npx.cmd prisma db execute --file prisma/sql/secure-assignment.sql --schema prisma/schema.prisma`.
3. Extend `scripts/verify-db-security.mjs`:
   - `TABLES` += `"Assignment"`;
   - `KEY_COLUMN.Assignment = "id"`.

   This adds 10 checks: 6 denial checks (SELECT/UPDATE/DELETE × anon/authenticated), 2 `has_table_privilege` checks, 1 RLS check and 1 ACL check. The expected total becomes **54**.
4. `npm.cmd run db:verify-security`, then compare the fingerprints of users, employee profiles (including worker-01) and audit records with the values recorded before the change.

Rollback: `prisma/sql/rollback-secure-assignment.sql` (disables RLS only). Dropping the table is not part of the rollback; it would be a separate, explicitly approved step.

## 5. Proposed integration plan

1. **Re-fetch** `origin/main` and repeat the conflict check. *Done on 2026-12-11 at `526c873`: the conflict set is unchanged and the plan remains valid.* Repeat this check immediately before the merge if more time passes.
2. *Done (section 5a).* **Merge, not rebase** (keeps the reviewed commit intact): `git merge origin/main` on `feature/employee-management`. Resolve conflicts by taking the union described above. Nothing from `main` is deleted or replaced.
3. *Done, except the manual UI check.* **Verify after the merge:** `npm install`, `prisma generate`, `tsc`, lint, `verify:permissions`, `verify:employees`, `verify:dev-auth`, `build`. Then run a manual check of `/team`, `/employees`, browser sign-in and the worker home screen.
4. **Development database (separate approval):** this step is for Member 2's personal development database. The shared team development project is handled by the team leader. Add `DIRECT_URL` to `.env`. Review `prisma migrate diff` (expected: create `AssignmentStatus` and `Assignment` only). Then run `db push`, apply the `Assignment` RLS SQL and run `db:verify-security`.
5. **Open the pull request** with the merge commit and the integration notes.
6. **Follow-up pull requests, each approved by the owner of the affected code:**
   - (a) make `PATCH /api/team/[id]` call `setEmployeeActive()`;
   - (b) migrate `/api/team` and `/api/assignments` to the central permission helpers and add audit records;
   - (c) link `/team` members to `/employees` profiles;
   - (d) Member 2 assignment extensions after the `Event` model is agreed.
