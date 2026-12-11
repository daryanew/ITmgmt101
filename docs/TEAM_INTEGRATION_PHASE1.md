# Team Integration Guide — Phase 1: Employee Management

Audience: team leader and module owners integrating `feature/employee-management` into `main`.

> **Status legend**
> - **Completed** — implemented and verified in this branch (section 1).
> - **Proposed** — integration steps and decisions that are *not yet done* and need team agreement (sections 2, 3 and 4.2). Nothing in `main` has been changed, removed or replaced by this branch.

## 1. What this branch adds (Completed)

- Centralized role-based access control: `src/lib/auth/permissions.ts` (deny by default) and server helpers in `src/lib/auth/authorize.ts`. See `docs/ROLES_AND_PERMISSIONS.md`.
- Employee Management module: `/employees` directory, profiles, editing and activation or deactivation for managers; `/profile` for workers. See `docs/EMPLOYEE_MANAGEMENT.md`.
- New Prisma model `EmployeeProfile` (optional 1:1 with `User`).
- Development-only sign-in for 2 demo managers and 20 demo workers. It is unavailable in production and requires several locks: `NODE_ENV=development`, `DEV_AUTH_ENABLED=true`, `npm run dev:local` (loopback only) and a matching `DEV_DATABASE_PROJECT_REF`.
- Supabase Data API hardening SQL (RLS and revoked privileges for `anon` and `authenticated`) with rollback scripts.
- Verification scripts: `verify:permissions`, `verify:employees`, `verify:dev-auth`, `db:verify-security`.

System roles remain `MANAGER` and `WORKER`. No new dependencies.

## 2. Known merge conflicts with current `main` (Proposed resolution — not yet performed)

`main` gained 4 commits after this branch was created (`7038965`, `04bea35`, `f2df42e`, `13d584b`). They add Supabase pooler settings (`directUrl`), Telegram browser login (OIDC, `jose`), a team roster (`/team`, `/api/team`) and an `Assignment` model. A three-way merge simulation shows:

| File | Result | How to resolve |
|---|---|---|
| `prisma/schema.prisma` | conflict | Keep both. Keep `directUrl`, `AssignmentStatus` and `Assignment` from `main`. On `User`, keep `assignedTasks`, `createdTasks` **and** `employeeProfile`. Keep the `EmployeeProfile` model. |
| `.env.example` | conflict | Keep `main`'s `DATABASE_URL`, `DIRECT_URL` and Telegram login variables, then append this branch's `DEV_AUTH_ENABLED` and `DEV_DATABASE_PROJECT_REF` block. |
| `src/app/page.tsx` | 3 conflicts | Keep `main`'s workspace content (team and assignment links). Keep this branch's `switch (parseRole(user.role))` with the "Access not configured" fallback, plus the Employees and My profile links. |
| `src/components/sign-in.tsx` | conflict | Keep `main`'s browser login. Keep this branch's optional `devSignInOptions` prop and `<DevSignIn />`. |
| `README.md` | 2 conflicts | Keep both sets of sections. |
| `package.json`, `src/app/globals.css`, `src/app/layout.tsx` | merge automatically | Re-check after the merge. |

Recommended procedure (performed by the branch owner, then reviewed):

```powershell
git checkout feature/employee-management
git merge main            # resolve the conflicts listed above
npm.cmd install           # main added the "jose" dependency
npx.cmd prisma generate
npx.cmd tsc --noEmit
npm.cmd run lint
npm.cmd run verify:permissions
npm.cmd run verify:employees
npm.cmd run verify:dev-auth
npm.cmd run build
```

## 3. Functional overlaps to decide as a team (Proposed — requires approval)

1. **Worker activation in two places.** `main` has `PATCH /api/team/[id]`, which sets `isActive` directly. This branch has `POST /api/employees/[userId]/status`, which in one transaction:
   - revokes all sessions;
   - writes an `AuditEvent`;
   - requires same-origin JSON;
   - forbids self-deactivation;
   - protects the last active manager.

   Recommendation: make `/api/team/[id]` call `setEmployeeActive` from `src/lib/employees/service.ts`, or remove it in favour of the employees endpoint.
2. **Authorization style.** The `main` routes (`/api/team`, `/api/assignments`) check `user.role === "MANAGER"` inline. Recommendation: migrate them to `requirePermission` and `requireRecordAccess`:
   - `assignments.manage` and `assignments.view_all` for managers;
   - `assignments.view_own` and `assignments.respond_own`, with the owner loaded from `Assignment.assigneeId`, for workers;
   - `employees.manage` for the team roster.
3. **`Assignment` ownership.** Employee Assignment and Workload is Member 2's area. The `Assignment` model on `main` is a simple task model. Agree whether Member 2 extends it (event link, required specialization) once the `Event` model is defined.
4. **User provisioning.** `POST /api/team` creates workers by Telegram ID and sets `displayName` at creation. This matches the `displayName` contract: Telegram sign-in never overwrites `User` fields, and later changes go through `PATCH /api/employees/[userId]`. Verified: both the Mini App route and `main`'s OIDC callback only read `User`.

## 4. Database setup and security

Prisma uses the `postgres` role, which owns the tables and bypasses RLS, so the application is not affected by the hardening below. Always review the generated SQL before applying it, and apply changes to the **development** database first.

### 4.1 Development database (each developer; completed on Member 2's personal development database)

```powershell
# 1. .env: DATABASE_URL, DIRECT_URL (after the merge), TELEGRAM_BOT_TOKEN,
#    DEV_AUTH_ENABLED="true", DEV_DATABASE_PROJECT_REF="<your dev project ref>"
# 2. Review, then apply the schema
npx.cmd prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script
npx.cmd prisma db push
# 3. Harden the Supabase Data API (review the SQL first)
npx.cmd prisma db execute --file prisma/sql/secure-data-api.sql --schema prisma/schema.prisma
npx.cmd prisma db execute --file prisma/sql/secure-employee-profile.sql --schema prisma/schema.prisma
npx.cmd prisma db execute --file prisma/sql/secure-assignment.sql --schema prisma/schema.prisma
npm.cmd run db:verify-security   # expected: 54/54 (5 tables)
# 4. Optional demo data (development database only)
npm.cmd run db:seed
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --env-file=.env prisma/demo-profiles.mjs          # preview
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --env-file=.env prisma/demo-profiles.mjs --apply  # create missing profiles
# 5. Run with development sign-in
npm.cmd run dev:local
```

### 4.2 Shared or production database (team leader only — Proposed, not yet performed)

1. Do **not** run `db:seed`, `demo-profiles.mjs`, `dev:local` or `verify:employees --url` against it.
2. Keep `DEV_AUTH_ENABLED="false"` in every deployed environment. Development sign-in also stays disabled because a production build sets `NODE_ENV=production`; this was verified with 59/59 checks.
3. Review `prisma migrate diff` and confirm it only **adds** `EmployeeProfile`, plus `Assignment` if it is not yet present. Then run `prisma db push`. Never use `--accept-data-loss` or `--force-reset`.
4. Apply `prisma/sql/secure-data-api.sql`, if not yet applied, and `prisma/sql/secure-employee-profile.sql`.
5. Apply `prisma/sql/secure-assignment.sql` to protect the `Assignment` table from `main`. This was verified on Member 2's personal development database: 54/54 checks, see `docs/MAIN_INTEGRATION_ANALYSIS.md` section 5c. `scripts/verify-db-security.mjs` already includes `Assignment`.
6. `db:verify-security` refuses to run unless `DATABASE_URL` matches `DEV_DATABASE_PROJECT_REF`. To verify the shared database, run it once with that variable set to the shared project ref in the current shell only, keeping `DEV_AUTH_ENABLED="false"`. Its write test runs inside a transaction that is always rolled back.

Rollback scripts: `prisma/sql/rollback-secure-data-api.sql`, `prisma/sql/rollback-secure-employee-profile.sql` and `prisma/sql/rollback-secure-assignment.sql`. They re-open Data API access and should only be used deliberately.

## 5. Rules for every future module

- Every API route and page must call `requirePermission` or `requireRecordAccess`; UI hiding is not security.
- Load record owners from the database, never from the request.
- Write `AuditEvent` entries with `recordAudit(tx, actor, …)` inside the same transaction as the change.
- Every new table needs the RLS and revoke step and an entry in `scripts/verify-db-security.mjs`.
- Do not write to `User.displayName` or `User.role` from Telegram sign-in.
