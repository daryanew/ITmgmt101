# Scheduling database runbook — personal development database (Stage 2C / 2D)

Owner: Member 2. Applies **only** to the personal development project **iosis-employee-dev**
(Supabase project ref `kvfultpnrzixxllsxbwl`, region eu-west-1).

> **Status (2026-12-12): Stage 2C and 2D completed on the personal development database** — backup and
> local restore test (§4), migrations 001–003 (§5, apply log §8), Stage 2D verification (§10). The commands
> stay **not authorized by default**: any further backup, migration, rollback, restore, read-only database
> verification or write test still needs its own explicit approval.
> Never run anything here against the shared team project **iosis-operations-hub-dev**
> (`tcbkruwunvwmmeulmsee`, ap-northeast-2) or against production. The scripts refuse both, but the
> rule does not depend on the scripts.

Design and decisions: [../SCHEDULING_DESIGN.md](../SCHEDULING_DESIGN.md) (§23). SQL files:
[`prisma/sql/scheduling/`](../../prisma/sql/scheduling/README.md). Team warning about `db push`:
[SCHEDULING_DB_PUSH_WARNING.md](SCHEDULING_DB_PUSH_WARNING.md).

---

## 1. Stage 2C gate (all eight items required, in this order)

| # | Gate item | How it is shown |
|---|---|---|
| 1 | Personal target positively verified | §3: guard dry run prints project `kvfultpnrzixxllsxbwl`, session pooler or direct |
| 2 | Backup tools available | §2: `pg_dump --version` and `pg_restore --version` show 17.x or newer |
| 3 | Backup procedure approved | this document reviewed |
| 4 | Fresh manual backup created (separate authorization) | §4 |
| 5 | Backup integrity and contents verified | §4.4 output: size, SHA-256, `pg_restore --list` assessment without errors |
| 6 | Recovery limitations understood | §7 |
| 7 | Restoration strategy accepted | §6 |
| 8 | Explicit migration approval | written approval for §5 |

Stage 2C must not begin while any item is open.

All eight items were closed on 2026-12-12 before Stage 2C (items 6–7 after a successful local restore test, §10).

## 2. PostgreSQL client tools (Windows)

Status on the development machine: PostgreSQL **17.12** client tools installed in
`C:\Program Files\PostgreSQL\17\bin` (2026-12-12; that install has no `share` folder, so it cannot run a server).
The local restore test used the portable EDB 17.12 binaries in `C:\Tools\pgsql-17.12` (signed by EnterpriseDB).

**Required:** `pg_dump` (create the backup) and `pg_restore` (read and verify the archive; restore only in an
emergency). `psql` is optional; the migrations themselves run through the local Prisma CLI.

**Version:** the server is PostgreSQL **17.12**. `pg_dump` must be the **same major version or newer** than
the server (17.x or 18.x); an older `pg_dump` refuses to dump a newer server. Use the same version for
`pg_restore`. Recommended: the latest PostgreSQL **17.x**.

**Install only the client tools (choose one):**

1. *Installer:* EDB's Windows installer for PostgreSQL 17
   (https://www.enterprisedb.com/downloads/postgres-postgresql-downloads → 17.x, Windows x86-64). In
   "Select Components" tick **only "Command Line Tools"**; untick PostgreSQL Server, pgAdmin 4 and Stack
   Builder. No database service is installed. Files go to `C:\Program Files\PostgreSQL\17\bin`.
2. *Zip archive, no installer:* EDB binaries page (https://www.enterprisedb.com/download-postgresql-binaries)
   → 17.x Windows x86-64 zip; extract it to a folder of your choice (for example
   `C:\Tools\pgsql-17`); the tools are in `pgsql\bin`. Do not start any server from it.

**PATH:** not required. The backup script accepts `--pg-bin "<folder with pg_dump.exe>"`. Optionally add
the `bin` folder to your user PATH (Settings → System → About → Advanced system settings → Environment
Variables → Path → New) and open a new terminal.

**Verify (local, no database contact):**

```powershell
& "C:\Program Files\PostgreSQL\17\bin\pg_dump.exe" --version     # pg_dump (PostgreSQL) 17.x
& "C:\Program Files\PostgreSQL\17\bin\pg_restore.exe" --version  # pg_restore (PostgreSQL) 17.x
```

Compatibility: major 17 (or 18) works with server 17.12; the backup script refuses anything older than 17.

## 3. Target verification (fail-closed guard)

`scripts/lib/db-target-guard.mjs` accepts a run only when **all** of these agree:

- the code-reviewed constant `TRUSTED_PERSONAL_DEV_REF` (`kvfultpnrzixxllsxbwl`, from the Stage 2A audit);
- the operator's `--expect-ref` for this run;
- `DEV_DATABASE_PROJECT_REF`;
- the project ref parsed from `DATABASE_URL` **and** from `DIRECT_URL` (if set).

It refuses: the shared ref, unknown refs, mismatches between the URLs, a pooler region other than eu-west-1,
`NODE_ENV=production`, any `VERCEL*` variable, multiple hosts, non-Supabase hosts, unexpected ports or
database names, query parameters that could redirect the connection (`host`, `hostaddr`, `port`, `options`,
`service`, `dbname`, `user`, …), `sslmode` other than require / verify-ca / verify-full, and — for
migrations, backups and write tests — the transaction pooler (port 6543 or `pgbouncer=true`).

The execution wrapper then runs the command with a **rebuilt environment** in which `DATABASE_URL` and
`DIRECT_URL` are both the single validated URL, and inherited `PG*`, `PRISMA_*`, `NODE_OPTIONS` and
`SHADOW_DATABASE_URL` variables are removed. It refuses a `prisma.config.*` file and any datasource other than
`env("DATABASE_URL")` / `env("DIRECT_URL")`. No URL is ever placed on a command line or printed; output is
redacted. Offline tests: `npm.cmd run verify:db-target-guard` (58 checks, synthetic URLs only).

**Dry run (no database contact):**

```powershell
node --env-file=.env scripts/db-scheduling-run.mjs --expect-ref kvfultpnrzixxllsxbwl --file 001_assignment_status_cancelled.sql
```

Expected: `target: project kvfultpnrzixxllsxbwl (session-pooler, region eu-west-1, …)` and `dry run`.

## 4. Manual logical backup (M7) — before Stage 2C

Supabase Free Plan: no scheduled project backups and no point-in-time recovery. The backup is a **logical
dump of schema `public`** in PostgreSQL custom format.

### 4.1 What it contains — and what it does not

Contains (schema `public`): the five application tables with all data; enum types; primary keys, foreign
keys, unique constraints, CHECK constraints, ordinary and partial indexes; `ENABLE ROW LEVEL SECURITY` and
policies (none exist); table ownership and privileges (the `ACL` entries, for example `service_role`'s
`Dxtm` and the absence of `anon` / `authenticated`).

Not contained — a logical `public` dump is **not** a full Supabase project backup:
- other schemas (`auth`, `storage`, `realtime`, `extensions`, `graphql`, `supabase_functions`, …) — the
  application does not use them (it uses its own `User` / `AuthSession` tables via Prisma);
- cluster-level objects: roles (`postgres`, `anon`, `authenticated`, `service_role`), role memberships and
  passwords — they exist in every Supabase project;
- database-level settings (for example `TimeZone`), extensions and their objects;
- default privileges (`ALTER DEFAULT PRIVILEGES`) may not be included for a schema-scoped dump; check the
  `--list` output for `DEFAULT ACL` entries and do not rely on it;
- Supabase project configuration (API keys, auth settings, network rules).

### 4.2 Sensitive content and storage

The dump contains employee names, Telegram identifiers, usernames, phone numbers, manager notes, session
records and the full audit history. Treat it as **confidential personal data**:

- store it **outside the Git repository** and **outside cloud-synchronized folders** (OneDrive, Dropbox,
  Google Drive, iCloud). On Windows, *Documents* and *Desktop* are often redirected to OneDrive — use a plain
  folder such as `C:\Users\<you>\iosis-db-backups` (the script refuses paths inside the repository or with
  a sync-service name);
- restrict access to your own Windows account:
  `icacls "C:\Users\<you>\iosis-db-backups" /inheritance:r /grant:r "$($env:USERNAME):(OI)(CI)F"`;
- encrypt at rest: BitLocker on the drive, or EFS (`cipher /e "C:\Users\<you>\iosis-db-backups"`); for any
  copy that leaves the machine use an AES-256 encrypted archive (for example 7-Zip with a strong password);
- never commit it, upload it to GitHub, attach it to chats or print its contents;
- **file name** (created by the script): `iosis-employee-dev_<project-ref>_<UTC timestamp>_pre-stage2c_<git short HEAD>.dump`
  plus `<same>.dump.sha256`. No credentials in names;
- **retention:** keep the pre-Stage-2C backup until Stage 2D is accepted and the scheduling schema has been
  stable for at least two weeks, then delete it securely (`cipher /w` on the folder after deleting, or a
  secure-delete tool). Keep at most the latest two backups.

### 4.3 Create (separate authorization required)

1. Stop the local dev server (`npm run dev:local`) so nothing writes during the dump.
2. Baseline (read-only, needs approval for read-only access):
   `node --env-file=.env scripts/verify-db-scheduling.mjs --expect-ref kvfultpnrzixxllsxbwl --baseline`
   — records row counts, `AssignmentStatus` labels, RLS and ACL of the five tables (Stage 2A recorded
   User 22, EmployeeProfile 22, AuthSession 1, AuditEvent 622, Assignment 0; those are historical numbers,
   the new baseline is what counts).
3. Dry run:
   `node --env-file=.env scripts/db-scheduling-backup.mjs --expect-ref kvfultpnrzixxllsxbwl --out-dir "C:\Users\<you>\iosis-db-backups" --pg-bin "C:\Program Files\PostgreSQL\17\bin"`
4. Create: the same command with `--execute`. It runs
   `pg_dump --host <pooler host> --port 5432 --username postgres.<ref> --dbname postgres --schema public --format custom --no-password --lock-wait-timeout 10000 --file <file>`
   with the password **only** in the child's `PGPASSWORD` (never on the command line), `PGSSLMODE=require`,
   and all inherited `PG*` variables removed.

### 4.4 Verify

The script checks, in order: pg_dump exit code 0 → file is not empty → size → SHA-256 (written to
`.sha256`) → `pg_restore --list` succeeds → table-of-contents assessment: `TABLE` and `TABLE DATA` for all
five tables, the enum types, constraints, foreign keys and indexes (errors), `ROW SECURITY` and `ACL`
entries (warnings). Re-check later without a database:
`node scripts/db-scheduling-backup.mjs --verify-file "<file>" --pg-bin "<bin>"`.

Keep these four levels apart:

| Level | Meaning | How |
|---|---|---|
| File created | pg_dump finished without error | exit code, size, SHA-256 |
| Archive readable | the custom-format archive is intact | `pg_restore --list` |
| Contents complete (assessment) | expected objects and table data are listed | TOC assessment above |
| **Restorable** | the database can actually be rebuilt | only a restore test proves it |

A readable archive does **not** prove a successful restore. Recommended before Stage 2C: a restore test into
an **isolated, disposable** PostgreSQL 17 database (a local PostgreSQL 17 server or a throwaway Supabase
project). Creating or using such a database needs **separate approval**; it is not part of Stage 2B.

## 5. Migration execution (Stage 2C — explicit approval required)

Order and transaction boundaries:

| Step | File | Transaction | Repeatable |
|---|---|---|---|
| 1 | `001_assignment_status_cancelled.sql` | own, committed (enum value must be committed before use) | no — fails with "already applied" once done |
| 2 | `002_scheduling_schema_and_security.sql` | one atomic transaction: DDL + CHECKs + indexes + RLS + revokes + postconditions | no — preconditions fail if objects exist |
| 3 | `003_verify_scheduling.sql` | READ ONLY, ends with ROLLBACK | yes |

Procedure:

1. `git status` clean except the known untracked report; HEAD is the approved checkpoint. Record the SHA-256
   that the dry run prints for each file in the apply log (§8).
2. Stop the local dev server. Confirm the gate (§1).
3. Dry run each file (§3).
4. `node --env-file=.env scripts/db-scheduling-run.mjs --expect-ref kvfultpnrzixxllsxbwl --file 001_assignment_status_cancelled.sql --execute`
5. Same with `--file 002_scheduling_schema_and_security.sql --execute`.
6. Same with `--file 003_verify_scheduling.sql --execute`, then the detailed report
   `node --env-file=.env scripts/verify-db-scheduling.mjs --expect-ref kvfultpnrzixxllsxbwl`.
7. Compare row counts with the baseline; run the Stage 2D checks and regression suites (design §23.9).

**Stop conditions:** any REFUSED from the guard; any precondition or postcondition failure; a lock timeout;
any output that is not "SUCCESS"; row counts that differ from the baseline; anything unexpected. Stop, do
not improvise, report.

**Locks:** `002` takes a short ACCESS EXCLUSIVE lock on `Assignment` and SHARE ROW EXCLUSIVE on `User`
while foreign keys are added; `lock_timeout = 5s` makes it fail fast instead of waiting behind the
application. No table rewrite (every added column is nullable or has a constant default).

**If 001 succeeded and 002 failed** (intermediate state): the database has the extra, unused enum value
`CANCELLED` and nothing else; `002` committed nothing (single transaction). The existing application keeps
working with the database **as long as it runs with a Prisma Client generated from the pre-Stage-2 schema**.
A client generated from this branch's schema selects the new `Assignment` columns and fails until `002` is
applied — so do not start the local app from this branch in between (or regenerate the client from
`git show b8427253:prisma/schema.prisma` temporarily). Recovery: read the error, fix the cause (for example
lock timeout → retry when idle; precondition → investigate drift), then run **only 002** again. Never
re-run 001; never edit the files without review (their SHA-256 is in the log).

## 6. Recovery and restoration strategy

| Situation | Action |
|---|---|
| 002 failed | Nothing to undo (atomic). Fix and re-run 002. |
| 002 applied, scheduling objects still empty, decision to back out | `rollback/002_compensate_scheduling_schema.sql` via the runner with `--confirm-destructive-rollback` (separate approval). It refuses if any scheduling data exists. It drops the new objects; it never disables RLS or re-grants privileges. `CANCELLED` stays. |
| Scheduling data exists and must be removed | No routine script. Needs a reviewed, approved plan (and normally the backup). |
| Existing data damaged or lost | Restore from the backup into a **new, empty** target (recommended: a new Supabase project, or the personal project only after an explicitly approved reset of schema `public`). |

Restore outline (not executed, needs approval; never against the shared database or a non-empty target):
`pg_restore --dbname <new target> --schema public --no-owner --single-transaction --exit-on-error "<file>"`
with credentials via `PGPASSWORD`, then verify row counts against the baseline, RLS and ACLs (`db:verify-security`,
§5 step 6). `--no-owner` makes the restoring role (`postgres`) the owner, as today. If the restore target is a
new project, its ref differs: changing `TRUSTED_PERSONAL_DEV_REF` requires a reviewed code change, by design.

Restored `AuthSession` rows would revive old sign-in sessions; after a restore, deleting them (users sign in
again) is recommended — as a separate, approved step.

## 7. Recovery limitations

- **Enum values cannot be removed** in PostgreSQL. `CANCELLED` stays after any compensation; removing it
  would mean recreating the type and rewriting dependent columns (or restoring from backup).
- **Populated columns and tables** cannot be dropped without losing their data; the compensating script
  therefore refuses when data exists.
- **Supabase-managed roles and objects** are not in a `public` dump; restoring into a non-Supabase server
  needs the roles `anon`, `authenticated`, `service_role` created first, or ACL entries fail (use
  `--no-acl` there and re-apply the `secure-*.sql` scripts).
- **Versions:** restore with `pg_restore` 17+ into PostgreSQL 17 or newer; never into an older server.
- **Non-empty targets:** restoring into a database that already has these tables fails or duplicates data;
  `--clean` would drop existing objects — not used here.
- **Free Plan:** no platform backup exists to fall back on; the manual dump is the only recovery point.

## 8. Apply log (Stage 2C)

| Date (UTC) | Operator | Target ref | File | SHA-256 | Result | Notes |
|---|---|---|---|---|---|---|
| 2026-12-12 05:39 | Member 2 | kvfultpnrzixxllsxbwl | backup | b0b3f996930d9b8b1462bd92f6dbe84e1fa4d4f75ab8426d97370d941d78a2c3 | SUCCESS, verified; local restore test 70/70 | `iosis-employee-dev_kvfultpnrzixxllsxbwl_20261212T053932Z_pre-stage2c_b842725.dump`, 38,453 bytes |
| 2026-12-12 06:06 | Member 2 | kvfultpnrzixxllsxbwl | 001 | 3082212530d5e4b6563ba8a788b8f6f000213f8cad1a5f82ecc52bae7151ef81 | SUCCESS | live baseline before: User 22, EmployeeProfile 22, AuthSession 1, AuditEvent 622, Assignment 0 |
| 2026-12-12 06:07 | Member 2 | kvfultpnrzixxllsxbwl | 002 | 6a2a790483cd94b36d7943fdee7bd55395d726187c0daccd72c9741ca57ac83f | SUCCESS | in-transaction postconditions passed |
| 2026-12-12 06:07 | Member 2 | kvfultpnrzixxllsxbwl | 003 | 73f7f9c4b64a57ef83d353c0fbfda090e24fef39c4078fa1eac051976692f348 | SUCCESS | `verify-db-scheduling.mjs` 190/190; row counts unchanged |

## 9. Constraint preservation (M9) — Stage 2D test design

Prisma cannot represent the CHECK constraints, the two partial unique indexes, RLS or the privilege
revocations (inventory: design §23.4). Two levels of evidence:

1. **Read-only evidence (Stage 2D, personal database, approval needed):** a guarded, read-only
   `prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script`
   shows what `db push` would execute against the migrated database. Any `DROP INDEX "Assignment_active_*"`,
   `DROP CONSTRAINT …_chk` or other change proves a push would remove manual objects. An empty result is
   useful evidence but **not proof** that every future push (after other schema changes) preserves them.
2. **Execution test (needs a disposable database and separate approval):** apply 001–002 to an isolated
   PostgreSQL 17 database, run `prisma db push` there with the same schema and then with a harmless schema
   change, and re-run `003_verify_scheduling.sql`. Only this shows actual `db push` behaviour. It must never
   use the shared database or the personal database.

Until level 2 has been done, the rule stands: **do not run `prisma db push` against a database that
contains the scheduling objects.**

Result (2026-12-12): level 1 on the personal database — `migrate diff` empty before and after the Stage 2D
HTTP tests. Level 2 on an isolated local PostgreSQL 17.12 copy — `db push` with the unchanged schema did
nothing; with one harmless added column it ran only `ADD COLUMN`; all 26 CHECK constraints, both partial
unique indexes and RLS survived and `003` passed. This covers these two cases only, so the rule above
**stays in force** until the team tooling decision (N6).

## 10. Stage 2C/2D results (2026-12-12)

### 10.1 Backup and restore test

- Backup: `pg_dump` 17.12, custom format, schema `public`, 38,453 bytes, SHA-256
  `b0b3f996930d9b8b1462bd92f6dbe84e1fa4d4f75ab8426d97370d941d78a2c3`; `pg_restore --list`: 50 entries, all five
  tables with data, enums, constraints, indexes, RLS and ACL entries, 6 default-privilege entries. Stored
  outside Git and cloud-synchronized folders.
- Restore test with `node scripts/local-pg-test.mjs` on an isolated local PostgreSQL 17.12
  (127.0.0.1:54329 only; never reads `.env`; local guard and same-session canary): `--single-transaction
  --exit-on-error` restore exit 0; **70/70** checks (row counts, enums, keys, indexes, RLS, ACLs, empty Prisma
  diff against the schema at `b842725`, byte-identical data round trip). The test folder was deleted afterwards.
- Local migration rehearsal: 001–003 SUCCESS as non-superuser `postgres`; 190/190; 86/86 write tests; repeat
  runs refused; compensation returned the catalog to the pre-migration state except `CANCELLED`; lock-timeout
  rehearsal (002 aborted after ~6 s, nothing committed, retry succeeded); `db push` test (§9).

### 10.2 Stage 2C

See the apply log (§8): target, backup checksum and live baseline re-verified; file hashes identical to the
tested versions; 001, 002, 003 SUCCESS; `verify-db-scheduling.mjs` 190/190; row counts unchanged.

### 10.3 Stage 2D verification — 2,103 passed checks, 0 failures

| Suite | Result |
|---|---|
| `verify-db-scheduling-integrity.mjs --allow-writes` (one transaction, rolled back) | 86/86 |
| `db:verify-security` (extended to all 9 tables, incl. `service_role` on the new tables) | 102/102 |
| `verify-db-scheduling.mjs` (read-only schema, RLS, ACL, data) | 190/190 |
| Offline: workload 402, permissions 215, assignments 68, employees 172, dev-auth 41, assignment-summary 13, scheduling-sql 218, db-target-guard 73 | 1,202/1,202 |
| Local HTTP (`dev:local`): dev-auth 60, employees 245, assignments 218 | 523/523 |
| Read-only `prisma migrate diff` (twice) | empty |
| `prisma generate`, `tsc --noEmit`, `next lint`, `next build` | passed |

Data after all tests (read-only snapshot, `updatedAt` excluded): User, EmployeeProfile, Assignment, AuthSession
and the four scheduling tables are identical to before; no synthetic rows remain. Expected history: the HTTP
suites added **126 `AuditEvent` rows** (kept by design: assignment.create 16, assignment.status_change 11,
auth.dev_login 16, employee.activate 28, employee.deactivate 30, employee.profile.update 21,
employee.register 4); their 13 test sessions were deleted.

### 10.4 Remaining limitations

- Only the personal database is migrated; the shared team database and production are not, and a client
  generated from this branch's schema fails there.
- No `prisma db push` against a migrated database (§9). `CANCELLED` is permanent (§7).
- A Supabase restore with `--no-owner` was not exercised (the local test kept owners to verify them); the
  local instance approximates Supabase (no Supabase schemas, extensions, event triggers or pooler).
- Service-level rules and concurrency are Stage 3. The legacy compatibility gate (design §23.6) is now
  implemented and verified (Stage 3.0, design §23.13).
- Retention (§4.2): keep the pre-Stage-2C backup until Stage 2D is accepted and the scheduling schema has been
  stable for at least two weeks.

### 10.5 Stage 3.0 database verification (2026-12-12, personal database only)

No schema change; the migration files are unchanged.

**Order of the run:**
1. Target guard 73/73, then a read-only baseline snapshot.
2. HTTP suites against `npm run dev:local`.
3. Read-only schema verification (`db:scheduling:verify -- --expect-ref kvfultpnrzixxllsxbwl`) and security
   verification.
4. Read-only final snapshot.

**Results:**
- **Checks:** assignments 292/292, employees 245/245, dev-auth 60/60, schema 190/190, security 102/102.
- **Reopen versus deactivation, 20 rounds:** every round overlapped, both transaction orders occurred (10 and
  10), 0 deadlocks, 0 HTTP 5xx.
- **First run:** it exposed a lock-order deadlock (40P01) in the legacy PATCH. That was fixed before the
  results above (design §15, §23.13).
- **Data after the run:**
  - no synthetic rows remain;
  - User, EmployeeProfile, Assignment and the scheduling tables are identical to the baseline (excluding
    `updatedAt`);
  - +199 `AuditEvent` rows were added, kept by design.

**Side effect:** the one `AuthSession` that existed before the run (demo account `dev-manager-001`) was revoked
by the existing employees-suite mutual-deactivation race. That is the correct deactivation behaviour, but it
shows the test design is not isolated.

**Mandatory for future runs (design §19):**
- Destructive employee tests use dedicated synthetic accounts, not demo accounts.
- Until the existing suites are migrated, expect that sessions of demo accounts which existed before the run
  may be revoked. Sign out of the browser before the HTTP suites, or be ready to sign in again.

### 10.6 Lock-helper concurrency test (`db:scheduling:locks`)

**What it does.** Opens real parallel transactions on the personal database and checks the Stage 3.1 lock helper
(design §15, §23.14). It **writes** (synthetic users), so every run needs explicit approval. No server is needed.

**Before the run:**
1. Personal database only (`kvfultpnrzixxllsxbwl`); the shared database is refused by the target guard.
2. `npm.cmd run verify:db-target-guard` passes (it includes the script's refusal and dry-run checks).
3. Check the target without connecting:
   `npm.cmd run db:scheduling:locks -- --expect-ref kvfultpnrzixxllsxbwl --allow-writes --dry-run`
4. Do not run it while other database tests are running: it compares table row counts before and after, so
   concurrent writers would make that check fail.
5. Take a read-only snapshot of counts and contents, to compare afterwards.

**Run:**
`npm.cmd run db:scheduling:locks -- --expect-ref kvfultpnrzixxllsxbwl --allow-writes`

**Read the output:**
- every line is `PASS` and the last line reports all checks passed (exit code 0);
- `unexpected deadlocks: 0; lock/transaction timeouts: 0; other failures: 0; retries: 0`;
- `EXPECTED_CONTROL_DEADLOCK: 1` is the intentional negative control. A 0 there means the test cannot detect
  deadlocks, so it fails too;
- blocking is confirmed from `pg_blocking_pids()`, not only from timing.

**Cleanup is automatic** (in `finally`): the synthetic users are deleted after the script proves that no
committed `AuditEvent` refers to them, and row counts are compared with the start. If the process is killed
mid-run, look for users with `telegramId` starting `dev-itest-locks-` and remove them only after checking that no
`AuditEvent` refers to them.

**If it fails:** do not retry blindly and do not weaken a check. Record the output, decide whether the cause is
the test or production code, and ask for approval before changing production code.

**Result of the 2026-12-12 run:** 31/31 (second run; the first was 30/31, see design §23.14). Database identical
to the baseline, no synthetic rows.

### 10.7 Stage 3.2 shift database test (`db:shifts:verify`)

**What it does.** Runs the real shift services against the personal database: foreign-key locking assumptions,
cancel versus progress to DONE in both orders, seven concurrency races, a 200-assignment cancellation with history
and, with `--url`, the HTTP endpoints. It **writes** (synthetic managers and workers only, with their own
sessions), so every run needs explicit approval.

**Before the run:**
1. Personal database only (`kvfultpnrzixxllsxbwl`).
2. `npm.cmd run verify:db-target-guard` passes.
3. Check the target without connecting:
   `npm.cmd run db:shifts:verify -- --expect-ref kvfultpnrzixxllsxbwl --allow-writes --dry-run`
4. No other database tests at the same time (row counts are compared).
5. For the HTTP section, start `npm.cmd run dev:local` on the same database.

**Run:**
`npm.cmd run db:shifts:verify -- --expect-ref kvfultpnrzixxllsxbwl --allow-writes --url http://127.0.0.1:3000`

**Note:** the deactivation races call the real deactivation service, which briefly row-locks all active managers,
demo ones included. No existing account or session is changed.

**Afterwards:** run `db:scheduling:verify` (190) and `db:verify-security` (102). If the process was killed, look for
users with `telegramId` starting `dev-itest-shifts-`.

**Result of 2026-12-12:** 83/83 with HTTP; database identical to the baseline (details in design §23.16). Any
`ERROR:` line or failed check means the run did not pass, whatever the other counts say.

### 10.8 Stages 3.3-3.5 database tests

```powershell
npm.cmd run db:deactivation:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000
npm.cmd run db:availability:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000
npm.cmd run db:scheduled-assignments:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000
```

- Personal development database only; `--rounds` (even, default 20) sets the race rounds.
- Each suite creates its own synthetic users and sessions, removes them, and compares all nine tables and every
  existing account with the state before the run. Run one suite at a time.
- The older `--url` suites (`verify-employees`, `verify-assignments`, `verify-dev-auth`) sign in as demo users and
  change them. Run them against a disposable local database, not against data you want to keep (§23.21).

### 10.9 Stages 3.6-3.9 database tests

```powershell
npm.cmd run db:conflicts:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000
npm.cmd run db:responses:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000
npm.cmd run db:staffing:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000
npm.cmd run db:reschedule:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000
npm.cmd run db:reporting:verify -- --expect-ref <ref> --allow-writes --url http://127.0.0.1:3000
```

- The last command checks workload and recommendations (Stages 3.10-3.11); it has no races of its own.
- Same guards, synthetic data and baseline comparison as §10.8. Personal development database only.
- A 20-round run of one suite can take more than ten minutes; run it in the background.

## 11. Test modes and the local test database (2026-12-13)

| Mode | Command | What runs |
|---|---|---|
| development | `npm.cmd run test:dev` | offline suites, then the local database suites, 6 rounds |
| package verification | `npm.cmd run test:package` | offline, tsc, lint, build, local database suites, 20 rounds |
| after each package | `node --env-file=.env scripts/run-tests.mjs integration --expect-ref <ref> --allow-writes --url <url> --only <suites>` | chosen critical suites on personal Supabase, 6 rounds |
| before the final Pull Request | the same with `final` and no `--only` | every suite on personal Supabase, 20 rounds |

- Six rounds stand in for "five": both transaction orders must run equally often.
- `--only a,b` narrows the database suites, `--jobs n` the parallelism. Progress and timings are printed live.
- Local suites run in parallel, each with its own database and server, so they share no rows and no locks.
  `scripts/local-test-db.mjs` recreates the five databases from the repository SQL with synthetic rows only;
  `node scripts/local-pg-test.mjs destroy` removes the cluster. `.env` is not used and both target guards are
  unchanged. Remote suites run one at a time.
- Parity check (read-only on both sides): `node --env-file=.env scripts/verify-env-parity.mjs --expect-ref <ref>`.
  Result on 2026-12-13: **0 differences** in columns, constraints, indexes, enums, RLS, policies, table grants and
  triggers; PostgreSQL 17.12 on both.

**Differences that remain** (why the remote modes are still required):

| | Local | Personal Supabase |
|---|---|---|
| Round trip | under 1 ms | network, about 100 ms or more |
| Connection | direct | session pooler |
| `max_connections` | 100 | 60 |
| Database collation | `C` with ICU `en-US` | `en_US.UTF-8` with ICU |
| Application server | `next start` (production build) | `next dev` |
| Accounts present | 2 synthetic bystanders | the existing demo accounts and audit history |
| Supabase services, Data API | absent | present (`db:verify-security`, integrity run remotely only) |

Timing faults that need network delay (§23.27) and transaction time limits may not show locally. The demo-login
suites are not part of these modes (§23.21).

**Measured (2026-12-13, same suites, same check counts):** remote run of Package 2, 101 minutes; local development
mode 94 s; local package mode 103 s. Per suite at 20 rounds: shifts 19 min to 14 s, conflicts 17 min to 7 s,
scheduled assignments 16 min to 7 s, responses 14 min to 8 s; the lock test stays near 70 s because of its fixed
holds. Sensitivity check: weakening the assignee lock in acceptance to shared was caught locally, both
overlapping acceptances succeeding with no blocking observed.

## 12. Browser tests

```
npm.cmd run test:e2e                              recreate local databases, build, run Playwright
npm.cmd run test:e2e -- --no-build                reuse the current build
```

- Needs the local PostgreSQL of §11 and `npx playwright install chromium` once.
- Data goes only to the disposable database `iosis_rollback_test`; `playwright.config.ts` refuses any other
  target. Sessions of synthetic users are inserted directly. `.env` is not read and no sign-in guard is changed.
- One worker, no retries. The files share their records, so run the whole suite, not one file alone.
- The server uses port 3120. Screenshots are written to `e2e/screenshots` (not committed).
- `zz-attendance.spec.ts` runs last. It uses past shifts and writes their acceptance straight into the local
  database, because ended work can no longer be answered through the application.
- A build made by this command and one made for another database are interchangeable; do not build while a
  server from the same folder is running.

## 13. Attendance migrations 004-006

**Status: applied to the personal database on 2026-12-13 (§13.4). Do not run 004 or 005 there again. The shared
database is never a target.**

| Step | File | Transaction | Repeatable |
|---|---|---|---|
| 1 | `004_assignment_status_not_performed.sql` | own, committed (the enum value must be committed before use) | no |
| 2 | `005_attendance_schema_and_security.sql` | one atomic transaction with pre- and postconditions | no |
| 3 | `006_verify_attendance.sql` | READ ONLY, ends with ROLLBACK | yes |

`003_verify_scheduling.sql` describes the state before 005 and no longer passes afterwards (the status labels,
the lifecycle CHECK and the Team Lead index change). It is applied history and is not edited; use
`verify-db-scheduling.mjs`, which recognises both states.

### 13.1 Backup and restore test (before step 1)

1. Stop the local dev server.
2. Baseline: `node --env-file=.env scripts/verify-db-scheduling.mjs --expect-ref kvfultpnrzixxllsxbwl --baseline`.
3. Backup (§4.2 storage rules apply):
   `node --env-file=.env scripts/db-scheduling-backup.mjs --expect-ref kvfultpnrzixxllsxbwl --out-dir "C:\Users\<you>\iosis-db-backups" --pg-bin "C:\Tools\pgsql-17.12\pgsql\bin" --execute`
4. Restore test on the disposable local server (never reads `.env`):
   `node scripts/local-pg-test.mjs start`, then `node scripts/local-pg-test.mjs restore-current --dump "<file>"`.
   It must end with `restore test PASSED`, and the row counts must match the baseline.
5. Afterwards `node scripts/local-pg-test.mjs destroy`: the local copy holds personal data.

### 13.2 Apply

1. Dry run each file and record the SHA-256:
   `node --env-file=.env scripts/db-scheduling-run.mjs --expect-ref kvfultpnrzixxllsxbwl --file <name>`
2. Run 004, then 005, then 006, each with `--execute`.
3. `node --env-file=.env scripts/verify-db-scheduling.mjs --expect-ref kvfultpnrzixxllsxbwl` and
   `node --env-file=.env scripts/verify-db-security.mjs`.
4. Compare row counts with the baseline.

Stop on any refusal, failed condition, lock timeout or unexpected count, and report. Until 005 is applied, do not
run this branch's application against the database: its Prisma Client expects the new column and tables. If 004
succeeded and 005 failed, only the unused enum value exists; fix the cause and run 005 alone.

**Locks:** 005 takes a short ACCESS EXCLUSIVE lock on `Assignment` (one nullable column, a replaced CHECK, a
rebuilt partial index) and SHARE ROW EXCLUSIVE on `User`; `lock_timeout` makes it fail instead of waiting.

### 13.3 Rollback limitations

- `rollback/005_compensate_attendance.sql` (runner flag `--confirm-destructive-rollback`, separate approval)
  works only while the three new tables are empty, no `Assignment` is `NOT_PERFORMED` and no `withdrawal` value
  is set. After the feature has been used, going back means restoring the backup, which loses later changes.
- It locks `Shift`, `User`, `Assignment` and the three new tables before checking that they are unused, and keeps
  the locks until it commits. Stop the application first; a lock not granted within 5s aborts with nothing changed.
- The older `rollback/002_compensate_scheduling_schema.sql` checks without such locks: never run it while anything
  can write to the database.
- The enum value `NOT_PERFORMED` cannot be removed.
- Code from before this change does not know `NOT_PERFORMED`; its Prisma Client fails on reading such a row.

### 13.4 Apply log (personal database `kvfultpnrzixxllsxbwl`, commit `da3a6b6`, approved SQL)

| Step | SHA-256 | Result |
|---|---|---|
| backup `..._20261212T230530Z_pre-migration_da3a6b6.dump`, 82,400 bytes | `e99530c9eb84b57b55deca8e6cc3ac9d0a4e57d8138c7f0f8407c0f49f68de9c` | verified; restore test passed (9 tables byte-identical, 191/191); local copy destroyed |
| 004 | `1b4d85474b675d00a18119e0d0c90cf6375c34208ef747824f0a7729747c2125` | SUCCESS |
| 005 | `253aabb060630d4ff034238ec3b6a20edae9f81ed5b4864ed18019c87ff17ea1` | SUCCESS |
| 006 | `10df3e090bd7e1406772837fb90130be0b1f14274e29acc6ad5b5fec0c971e51` | SUCCESS |

After: `verify-db-scheduling.mjs` 235/235, `verify-db-security.mjs` 138/138. Rows before and after (content hashes
equal): User 22, EmployeeProfile 22, AuditEvent 1079, all other old tables 0; the three new tables are empty.
`rollback/002_compensate_scheduling_schema.sql` is unchanged and must not be run without separate approval and
concurrency protection.

## 14. Event Management migration 007-008

**Status: applied to the personal database on 2026-12-13 (§14.1). Do not run 007 there again. The shared database
is never a target.**

1. Stop the local dev server.
2. Baseline, backup and restore test exactly as in §13.1.
3. Dry run each file and compare the SHA-256 with the approved one:
   `node --env-file=.env scripts/db-scheduling-run.mjs --expect-ref kvfultpnrzixxllsxbwl --file <name>`
4. Run 007, then 008, each with `--execute`.
5. `verify-db-scheduling.mjs` and `verify-db-security.mjs`, then compare row counts and content with the baseline.

Stop on any refusal, failed condition, lock timeout or unexpected count, and report. Until 007 is applied, do not
run this branch's application against the database: its Prisma Client expects `Shift.eventId`.

**Locks:** a short ACCESS EXCLUSIVE lock on `Shift` (one nullable column, its foreign key and index) and SHARE ROW
EXCLUSIVE on `User`; `lock_timeout` makes it fail instead of waiting. No existing row changes.

**Rollback limitations:** `rollback/007_compensate_events.sql` works only while `Event` is empty and no shift is
linked. After events have been used, going back means restoring the backup, which loses later changes.

### 14.1 Apply log (personal database `kvfultpnrzixxllsxbwl`, commit `b3f3c39`, approved SQL)

| Step | SHA-256 | Result |
|---|---|---|
| backup `..._20261213T053726Z_pre-migration_b3f3c39.dump`, 104,035 bytes | `712a964dee66d43d439679c45fe7e781ca349a85da0ae53afa0e6d4634aaf487` | verified; restore test passed (12 tables byte-identical, 236/236); local copy destroyed |
| 007 | `a668f51656f71759337bc5e7b7b633a220a3f0badc6a3524b043d401c13dc3f2` | SUCCESS |
| 008 | `6493c398c2cf24cb2168ce7bf366b655fc4802b10a83aed3b10abe454bb1cb8e` | SUCCESS |

After: `verify-db-scheduling.mjs` 256/256, `verify-db-security.mjs` 150/150, content hashes of the 12 earlier tables
unchanged, `Event` empty.

**Recovery caveat.** `pg_dump` writes no grant statement for a table whose only holder is its owner. Restored into
a project whose default privileges give `service_role` rights on new tables (Supabase does), the owner-only tables
would receive `TRUNCATE, REFERENCES, TRIGGER, MAINTAIN` for that role. After any restore into Supabase, run
`REVOKE ALL ON TABLE <each owner-only table> FROM anon, authenticated, service_role, PUBLIC` and
`verify-db-security.mjs`. Owner-only tables: `Shift`, `ShiftRequirement`, `SchedulingOverride`,
`EmployeeUnavailability`, `WorkReport`, `AttendanceRecord`, `AttendanceRevision`, `Event`.
