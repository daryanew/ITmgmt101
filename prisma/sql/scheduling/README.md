# Scheduling SQL migrations (Stage 2, N6 option A)

Reviewed, version-controlled SQL for the scheduling schema. **Personal development database only.
001–003 were applied there on 2026-12-12 (Stage 2C, apply log in runbook §8); the shared team database is not
migrated.** Any further execution needs explicit approval and the procedure in
[docs/operations/SCHEDULING_DATABASE_RUNBOOK.md](../../../docs/operations/SCHEDULING_DATABASE_RUNBOOK.md).

| Order | File | Transaction | Purpose |
|---|---|---|---|
| 1 | `001_assignment_status_cancelled.sql` | own, committed | `AssignmentStatus` + `CANCELLED` (must be committed before use) |
| 2 | `002_scheduling_schema_and_security.sql` | one atomic transaction | enums, tables, Assignment columns, FKs, indexes, CHECK constraints, partial unique indexes, RLS, revokes, mandatory postconditions |
| 3 | `003_verify_scheduling.sql` | READ ONLY, rolled back | verification; raises one exception listing all failures |
| — | `rollback/002_compensate_scheduling_schema.sql` | one transaction | destructive compensation for 002, only while the new objects are empty and only with explicit confirmation |

Attendance migrations (runbook §13). **Applied to the personal development database on 2026-12-13 (runbook §13.4); never to the shared one.**

| Order | File | Transaction | Purpose |
|---|---|---|---|
| 1 | `004_assignment_status_not_performed.sql` | own, committed | `AssignmentStatus` + `NOT_PERFORMED` |
| 2 | `005_attendance_schema_and_security.sql` | one atomic transaction | enums, three tables, `Assignment.withdrawal`, lifecycle CHECK and Team Lead index replaced, RLS, revokes, postconditions |
| 3 | `006_verify_attendance.sql` | READ ONLY, rolled back | verification |
| — | `rollback/005_compensate_attendance.sql` | one transaction | compensation for 005, only while the new objects are unused and only with explicit confirmation |

`node scripts/rehearse-attendance.mjs` repeats the local rehearsal.

Event Management migration (runbook §14). **Applied to the personal development database on 2026-12-13 (runbook §14.1); never to the shared one.**

| Order | File | Transaction | Purpose |
|---|---|---|---|
| 1 | `007_event_schema_and_security.sql` | one atomic transaction | two enums, `Event`, `Shift.eventId`, constraints, indexes, RLS, revokes, postconditions |
| 2 | `008_verify_events.sql` | READ ONLY, rolled back | verification |
| — | `rollback/007_compensate_events.sql` | one transaction | compensation for 007, only while no event exists and no shift is linked, with explicit confirmation |

`node scripts/rehearse-events.mjs` repeats the local rehearsal.

- Run only through `scripts/db-scheduling-run.mjs` (target guard, file allowlist, SHA-256, redacted output).
- 001 has no rollback: PostgreSQL cannot drop an enum value.
- There is deliberately no script that disables RLS or restores privileges on the new tables.
- The Prisma-managed part of 002 must stay identical to the offline
  `prisma migrate diff` (schema file → schema file); `npm.cmd run verify:scheduling-sql` checks this and the
  inventory in `scripts/lib/scheduling-db-inventory.mjs`.
- Do not edit an applied file. Changes after application go into a new numbered file.
