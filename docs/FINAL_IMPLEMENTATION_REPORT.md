# IOSIS Operations Hub - consolidated implementation report

**Date:** 2026-12-13
**Branch:** `feature/employee-workload-management` (pushed; [Draft Pull Request #4](https://github.com/daryanew/ITmgmt101/pull/4) is open and not merged)
**Scope:** Member 2 - Employee Assignment & Workload, Attendance & Performance, Event Management, Management Dashboard

## 1. Summary

- All four modules are built, documented and committed.
- The full regression passed with 20 concurrency rounds, both on a disposable local database and on the personal
  Supabase development database.
- **The branch is not ready to merge.** `origin/main` now contains a Telegram bot that conflicts with it in eight
  files (§7), and the shared team database has none of this branch's migrations (§5).

## 2. What was delivered

| Module | What a user can do | Details |
|---|---|---|
| Employee Assignment & Workload | Shifts with duty requirements and a Team Lead; assign, accept, decline, withdraw, progress; conflict detection with manager decisions; time off; workload and staffing recommendations; manager and employee screens | [design §23](SCHEDULING_DESIGN.md), [screens](SCHEDULING_UI_PLAN.md) |
| Attendance & Performance | Work reports, manager review, attendance records with revisions, "not performed", individual indicators without ranking | [design §20.10](SCHEDULING_DESIGN.md) |
| Event Management | Events with a manual lifecycle, several shifts per event, consolidated staffing and hours, cancellation and completion rules, event facts on employee pages | [plan](EVENT_MANAGEMENT_PLAN.md) |
| Management Dashboard | Manager home page: events, staffing readiness, action centre, workload, planned against actual hours, attendance and completion, period and event filters, drill-down lists | [plan and KPI definitions](MANAGEMENT_DASHBOARD_PLAN.md) |

Access uses the central permissions and the two existing roles, `MANAGER` and `WORKER`
([routes and permissions](ROLES_AND_PERMISSIONS.md)).

**The dashboard** adds no table and no migration. Each count is the length of the list its drill-down opens.
Missing data is shown as "Not available" or "Not recorded", never as zero. Equipment shows "Equipment integration
pending". One defect found by its tests was fixed before the final runs: the inactive-manager indicator loaded
every open event, so many old drafts could have made the whole dashboard refuse to load.

## 3. Test results

### 3.1 Local (disposable PostgreSQL)

| Check | Result |
|---|---|
| Full package run, 20 rounds: offline suites, type check, lint, production build, database suites | all steps passed |
| Browser and accessibility tests (Playwright, axe) | 58 of 58 |

### 3.2 Personal Supabase development database, 20 rounds

All database suites, run one after another in a single run of 2 h 59 min. No failure and no rerun.

| Suite | Checks | Suite | Checks |
|---|---|---|---|
| Shifts | 83/83 | Deactivation | 28/28 |
| Conflicts and overrides | 49/49 | Events | 85/85 |
| Scheduled assignments | 62/62 | Dashboard | 38/38 |
| Schedule changes | 48/48 | Attendance and performance | 93/93 |
| Responses and progress | 61/61 | Workload and recommendations | 20/20 |
| Availability | 35/35 | Screen read views | 24/24 |
| Staffing | 27/27 | Lock concurrency | 31/31 |

**Total: 684 of 684.** This mode runs the database suites only; offline checks, type check, lint, build and browser
tests are the local results above. This closes the remote regression that was outstanding since Event Management.

### 3.3 Data and security, before and after

| Check | Result |
|---|---|
| Fingerprints of all 13 tables before and after the remote run | identical |
| Read-only scheduling schema verification | 256 of 256 |
| Read-only security verification (RLS, Data API privileges) | 150 of 150 |
| Secret scan of the Event Management and dashboard commits | no findings |

Writes used synthetic test accounts and data only. The shared database was not accessed and `.env` was not changed.

## 4. Remaining limitations

**Integration**

- Telegram integration and final team integration are not done (§7).
- Equipment readiness is not available until the equipment module exists.
- The shared database is not migrated, so the new screens do not work against it.

**Not verified**

- The Telegram Mini App has not been checked on a real phone
  ([checklist](SCHEDULING_UI_PLAN.md)). Telegram Web support is not claimed.
- The browser tests run against the local database only.

**By design**

- A shortage counts required duties that nobody holds. The headcount is a limit, not a requirement.
- "Availability" means declared time off. It does not promise that other employees are free.
- "Reported actual" hours are what employees reported; only attendance records are confirmed figures.
- Actual hours are marked approximate when records overlap, because breaks have no times.
- The dashboard refuses a selection above 500 events, 2000 shifts or 6000 assignments instead of showing a partial
  total.
- On phones the dashboard's event table scrolls sideways, with the event name kept in view.
- Event statuses change only by hand. Changing event dates moves no shift.
- A signed-out visitor who opens an assignment link lands on the home page after sign-in, not on the assignment.
- The screens are in English only and use Asia/Tashkent time.

## 5. Migration inventory

Files are in [prisma/sql/scheduling](../prisma/sql/scheduling/README.md). The dashboard adds none.

| Order | File | Purpose | Personal database | Shared database |
|---|---|---|---|---|
| 1 | `001_assignment_status_cancelled.sql` | status `CANCELLED` | applied 2026-12-12 | not applied |
| 2 | `002_scheduling_schema_and_security.sql` | scheduling tables, columns, constraints, RLS | applied 2026-12-12 | not applied |
| 3 | `003_verify_scheduling.sql` | read-only verification | run | not run |
| 4 | `004_assignment_status_not_performed.sql` | status `NOT_PERFORMED` | applied 2026-12-13 | not applied |
| 5 | `005_attendance_schema_and_security.sql` | attendance tables, constraints, RLS | applied 2026-12-13 | not applied |
| 6 | `006_verify_attendance.sql` | read-only verification | run | not run |
| 7 | `007_event_schema_and_security.sql` | `Event`, `Shift.eventId`, RLS | applied 2026-12-13 | not applied |
| 8 | `008_verify_events.sql` | read-only verification | run | not run |

- 001 and 004 have no rollback: PostgreSQL cannot drop an enum value.
- Compensation scripts for 002, 005 and 007 are in `rollback/`. They work only while the new objects are unused.
  Do not run any of them without separate approval and protection against concurrent writes.
- Procedure: [database runbook](operations/SCHEDULING_DATABASE_RUNBOOK.md). Never `prisma db push`.

New libraries: TanStack Query, FullCalendar 6 (MIT), Playwright and axe-core (tests only). No new environment
variable.

## 6. Pull Request readiness

[Draft Pull Request #4](https://github.com/daryanew/ITmgmt101/pull/4), status on 2026-12-13: open, draft, 52 commits,
264 changed files, both GitHub checks successful (Vercel deployment and preview comments), Vercel Preview ready,
merge conflicts with `main`. The checks show that the preview builds; they do not run this project's tests.

| # | Item | State |
|---|---|---|
| 1 | Four modules built and documented | done |
| 2 | Local and remote regression, 20 rounds | done |
| 3 | Data unchanged, security verified, no secrets found | done |
| 4 | This report reviewed | done: accepted 2026-12-13 |
| 5 | Branch pushed and Draft Pull Request opened | done: #4 |
| 6 | Conflicts with `origin/main` resolved (§7) | **blocking the merge**, needs approval |
| 7 | Telegram decision told to the bot's developer | open |
| 8 | Shared database: check its current state, back up, approve SQL, apply and verify | **blocking use after merge**, needs approval |
| 9 | Check which database the Vercel preview uses | open |
| 10 | Manual check of the Mini App on a phone | open |
| 11 | Team review | open |
| 12 | Mark the Pull Request ready and merge | waiting for items 6 to 11 and approval |

The work stays in one branch and one consolidated Pull Request. It stays a draft while item 6 or 8 is open.

## 7. Telegram bot: conflicts and integration plan

Full text: [TELEGRAM_BOT_INTEGRATION_PROPOSAL.md](TELEGRAM_BOT_INTEGRATION_PROPOSAL.md). **Nothing below has been
started.**

**Situation.** `origin/main` (`4c914aa`) contains the Telegram bot (PR #3). A trial merge in memory reports eight
conflicting files. The bot's developer confirmed that she made no change to the shared database: she only validated
her local Prisma schema and tried a schema comparison, which did not succeed. This is her statement; it was not
checked against the database.

**Why it matters.** Merged as it is, the bot would not work on this schema: creating a simple task would violate a
database constraint, `CANCELLED` would be offered without its required fields, and it writes a column that does not
exist here.

**Approved decisions.** Only shift assignments need accept or decline. Simple tasks get notifications and keep
their progress lifecycle. This branch's lifecycle, fields, rules, permissions and audit are the single source of
truth, and the bot calls the existing services. Buttons must refuse outdated details and must not work for anyone
but the assignee.

| Conflicting file | Recommended resolution |
|---|---|
| `prisma/schema.prisma` | Keep ours; drop the bot's two enums and four fields |
| `src/app/api/assignments/[id]/respond/route.ts` | Keep ours |
| `src/app/api/assignments/[id]/route.ts` | Keep ours; add the bot's task editing for simple tasks only |
| `src/app/api/me/schedule/route.ts` | Keep ours |
| `src/lib/assignments/service.ts` | Keep ours; port task editing with our locks and audit |
| `src/lib/assignments/validation.ts` | Keep ours; add the update parser |
| `src/components/team-workspace.tsx` | Keep ours; add the bot's edit form |
| `src/lib/operations-types.ts` | Keep ours |

**Order of work, after approval:** tell the developer; merge `origin/main` into a separate integration branch;
resolve as above; connect the bot to our services; run the whole regression plus webhook tests; test with a test bot
and a phone; open the Pull Request.

**Still to be agreed by the team:** the bot's sign-in by Telegram id behind a secret header, and who registers the
webhook and keeps the secrets.
