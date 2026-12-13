# Attendance & Performance: implementation plan

**Status (2026-12-13): implemented (Packages 1-4). Migrations 004-006 are applied to the personal development
database only; the shared database is not migrated.** What differs from this plan is listed in
[SCHEDULING_DESIGN.md](SCHEDULING_DESIGN.md) §20.10. The implementation clarifications refine two decisions of §9:

- **Decision 2:** `Assignment.withdrawal` is nullable instead of default false. NULL means not declined, or
  declined before the column existed. Nothing is backfilled, so an old decline is never silently reported as an
  initial one.
- **Decision 8:** actual travel is stored as it was travelled, not forced to zero. A journey is excluded from
  the person's hours only where it overlaps their **confirmed** transport attendance. A planned cover removes
  nothing when the transport assignment was not performed or has no record.

The approved design is [SCHEDULING_DESIGN.md](SCHEDULING_DESIGN.md) §20 (attendance), §5-§6 (lifecycle), §14
(permissions) and §15 (lock order). This plan applies it and lists what it does not settle (§9).

## 1. Scope

In: employee work reports; manager review, recording and correction; `NOT_PERFORMED`; planned versus actual time;
individual and team performance views; the screens for these.

Out: Telegram integration, final team integration, override revocation (§21.1), time-off withdrawal (M1), Event
links, pay, penalties, disciplinary tools, scores, rankings, GPS or QR tracking. The Management Dashboard is the
next stage and is planned separately.

## 2. Rules carried over

- Only a manager-confirmed `AttendanceRecord` is confirmed attendance. A report alone confirms nothing.
- No record means **not recorded**: never zero hours, never a no-show.
- A submitted report is never edited. A resubmission is a new version; a correction changes the record only.
- Outcomes: full and partial attendance close the assignment as `DONE`; no-show and excused absence close it as
  `NOT_PERFORMED` with zero minutes. A shift nobody answered is never a no-show.
- Records exist only for accepted, scheduled assignments after their effective start. Legacy tasks have none.
- `DONE` ↔ `NOT_PERFORMED` changes only through attendance correction, with a structured reason.
- An excused absence stores no medical detail.

## 3. Database changes

### 3.1 New objects

| Object | Content |
|---|---|
| Enums | `AttendanceOutcome`, `AttendanceSource`, `AttendanceCorrectionReason`, `WorkReportStatus`, return reason codes |
| `AssignmentStatus` | adds `NOT_PERFORMED` |
| `WorkReport` | assignment, submitter, version, status, actual start and end, breaks, travel before and after, working minutes, comment, reviewer, review time, return code and comment |
| `AttendanceRecord` | one per assignment: outcome, source, source report, actual times, breaks, travel, working minutes, confirmer, version |
| `AttendanceRevision` | record, revision number, full snapshot, correction reason and comment, actor, time |
| `Assignment.withdrawal` | new nullable flag (decision 2) |

Fields follow design §20.2. Working minutes are always computed by the server:
`end − start − breaks + travel before + travel after`.

### 3.2 Constraints, indexes, relations

- CHECKs, NULL-safe: full or partial ⇒ both times, end after start, minutes above zero; no-show or excused ⇒ no
  times and zero minutes; minutes not negative and within technical limits; breaks shorter than the interval; a
  report-based source ⇒ source report set; revision above 1 ⇒ correction reason; reason `OTHER` ⇒ comment.
- The `Assignment` lifecycle CHECK is replaced to allow `NOT_PERFORMED` only for accepted assignments.
- The one-active-Team-Lead index is rebuilt to ignore `NOT_PERFORMED` (decision 3).
- Unique: record per assignment; report `(assignment, version)`; at most one `SUBMITTED` report per assignment;
  revision `(record, number)`.
- A composite foreign key ensures a record's source report belongs to the same assignment. All new foreign keys
  are `RESTRICT`.
- Indexes: reports by `(status, submittedAt)`; records by actual start; foreign-key columns.
- Security: RLS on the three tables; all privileges revoked from `anon`, `authenticated` and `service_role`.

### 3.3 Migrations, backup, rollback

| File | Content |
|---|---|
| `004_assignment_status_not_performed.sql` | the enum value alone, committed first |
| `005_attendance_schema_and_security.sql` | everything else in one transaction, with pre- and postconditions |
| `006_verify_attendance.sql` | read-only verification |
| `rollback/005_compensate_attendance.sql` | removes 005 only while the new tables are empty and no `NOT_PERFORMED` row exists |

Order: (1) write the files and rehearse apply, rollback and re-apply on a disposable local database; (2) **you
approve the exact SQL**; (3) fresh backup of the personal database and a local restore test; (4) apply 004 and
005, run 006; (5) compare row counts and content hashes with the baseline. The enum value cannot be removed
afterwards. Applied files 001-003 are not edited. The shared database is not touched.

### 3.4 Effects on existing behaviour

| Area | Change |
|---|---|
| Lifecycle rules | `NOT_PERFORMED` is terminal, unreachable by progress updates or workers |
| Staffing, headcount, Team Lead | a no-show stops counting as coverage and frees its place and the lead |
| Deactivation | unchanged rule; recording attendance resolves overdue blockers |
| Planned workload | unchanged: `NOT_PERFORMED` still counts as planned history |
| Reschedule, shift cancel | closed rows are left untouched, like `DONE` |
| Travel cover | a `NOT_PERFORMED` transport assignment no longer covers a journey |
| Legacy screens and summaries | must accept the new status without breaking or counting it as done |
| Withdrawal | the respond service sets the new flag |

**Concurrency.** Every write locks in the approved order: `Shift` (share) → `User` rows of actor and assignee →
`Assignment` (update), then the attendance rows. Requests carry the expected version; a stale one gets 409. Audit
actions (`attendance.record`, `.confirm`, `.correct`, `work_report.submit`, `.review`) hold codes, ids, minutes
and times only, written in the same transaction.

## 4. API

| Route | Who | Purpose |
|---|---|---|
| `POST /api/me/assignments/[id]/work-reports` | assignee | submit or resubmit |
| `GET /api/me/attendance` | own | history: planned, reported, confirmed (paged) |
| `GET /api/me/performance` | own | own indicators |
| `GET /api/assignments/[id]/attendance` | manager | record, reports, revisions |
| `PUT /api/assignments/[id]/attendance` | manager | record or correct |
| `POST /api/work-reports/[id]/review` | manager | approve, correct or return |
| `GET /api/attendance` | manager | queues: to review, not recorded, recorded (paged) |
| `GET /api/performance`, `GET /api/performance/employees/[userId]` | manager | team and individual |

Additive fields on existing reads: own assignment detail (reports, confirmed values, allowed actions) and shift
assignments (attendance state). The workload reads are unchanged; the workload screens take actual time from the
performance reads.

Permissions reuse the existing, unused `work_completion.submit_own`, `view_own`, `view_all` and `manage`
(decision 1). Another person's record answers 404.

## 5. Screens

| Who | Page | Content |
|---|---|---|
| Employee | `/my/assignments/[id]` | report form, status, return reason, confirmed values |
| Employee | `/` | "Reports to send" |
| Employee | `/my/attendance` | history; linked from Home and Workload, no new bottom tab |
| Employee | `/my/workload` | confirmed actual beside planned, own indicators |
| Manager | `/attendance` | the three queues |
| Manager | `/schedule/assignments/[id]` | planned beside reported; record, approve, correct, return; revision history |
| Manager | `/schedule/[shiftId]` | attendance state per person |
| Manager | `/performance` | team table by name, no ranking |
| Manager | `/employees/[userId]`, `/workload` | individual indicators; planned versus actual |

Reused: the UI components, TanStack Query with no retries, version pinning in edit forms, paging that never cuts
a list silently. Desktop and both phone sizes.

## 6. Metric definitions

Period = Tashkent calendar dates. Counts use assignments whose planned start is in the period; hours are clipped
to the period as in the workload report. Cancelled assignments are excluded. Every figure is shown with its base
("3 of 12 recorded").

| Metric | Definition |
|---|---|
| Planned hours | unchanged workload definition |
| Reported actual hours | latest non-superseded report per assignment |
| Confirmed actual hours | records only |
| Difference | confirmed actual − confirmed planned, over recorded assignments only; breaks shown separately, because planned time has none |
| Not recorded | accepted assignments past their effective end without a record |
| Attendance | counts of full, partial, no-show and excused; excused is never counted as a no-show |
| Completion | `DONE` out of accepted assignments past their effective end; open ones are listed as open |
| Late acceptance, late withdrawal | counts of the existing flags |
| Declines | initial declines and withdrawals separately; reasons as in decision 5 |

A record crossing the period edge is split in proportion to the time on each side. Pages state that the figures
are information only and drive no pay or disciplinary decision.

## 7. Packages and estimate

| Package | Content | Estimate |
|---|---|---|
| 1. Database | schema, SQL 004-006, rollback, inventory and local database updates, rehearsal. **Stops for SQL approval.** | 1 h |
| 2. Backend | lifecycle and effects (§3.4), services, API, audit rules, offline, database and race tests | 1.5-2 h |
| 3. Screens | employee and manager pages, performance views, browser tests | 1-1.5 h |
| 4. Verification | full local regression, personal database apply and checks, targeted remote runs, documents | 1 h |

**About 4.5-5.5 hours of working time**, excluding the wait for approvals. Basis, from commit times: backend
packages of this project took about 1-2.5 hours each, the whole scheduling UI 1 h 35 min. The earlier estimate
of 12 hours for that UI was far too high. Database work is the least predictable part.

## 8. Testing

- Offline: lifecycle including every new transition, validation, time and metric calculations, permissions, SQL
  consistency with `schema.prisma`.
- Database and HTTP (local): every constraint, RLS and privileges, 401/403/404, privacy of each response.
- Races, 20 local rounds each: two managers recording; record versus report; review versus resubmission; two
  corrections; record versus cancel, reschedule and deactivation; no-show versus Team Lead change.
- Browser: submit, return, resubmit, approve, correct, record a no-show, history, performance, stale form,
  double click, lost connection, both phone sizes, accessibility checks.
- Regression: all existing suites; targeted runs on the personal database; baseline comparison and secret scan.
- The full remote 20-round run follows the Management Dashboard, before the Pull Request.

## 9. Decisions needed

Approving the plan approves the recommendation in each row unless you change it.

| # | Question | Recommendation |
|---|---|---|
| 1 | Permissions for reports and attendance | Reuse `work_completion.*`; no role change |
| 2 | Withdrawals cannot be told apart from declines today | Add `Assignment.withdrawal`; no backfill is needed on the personal database (no assignments), none exists on the shared one |
| 3 | A no-show Team Lead still holds the lead slot | `NOT_PERFORMED` frees the lead and its place; the same person still cannot be added twice |
| 4 | What employees see of a correction | Confirmed values and the reason code; the manager's comment stays internal |
| 5 | Decline reasons in performance | Per person: counts only. Reason breakdown only for the team as a whole, so illness or personal reasons are not attached to a person there |
| 6 | Do employees see their own indicators? | Yes, own only, without comparison |
| 7 | Cancel or reassign while a report awaits review | Refused until the manager reviews it |
| 8 | Travel already covered by a transport assignment | Actual travel on that side must be zero, so it is not counted twice |
| 9 | Return a recorded assignment to "not recorded"? | No; mistakes are corrected to another outcome |
| 10 | Enforce append-only history with a database trigger? | No; enforce in the service, as elsewhere. A trigger is stronger but adds locking and test-cleanup work |
