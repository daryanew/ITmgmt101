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

- Run only through `scripts/db-scheduling-run.mjs` (target guard, file allowlist, SHA-256, redacted output).
- 001 has no rollback: PostgreSQL cannot drop an enum value.
- There is deliberately no script that disables RLS or restores privileges on the new tables.
- The Prisma-managed part of 002 must stay identical to the offline
  `prisma migrate diff` (schema file → schema file); `npm.cmd run verify:scheduling-sql` checks this and the
  inventory in `scripts/lib/scheduling-db-inventory.mjs`.
- Do not edit an applied file. Changes after application go into a new numbered file.
