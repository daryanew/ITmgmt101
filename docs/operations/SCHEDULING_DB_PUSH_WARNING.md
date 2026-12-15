# Draft for the team: scheduling schema and `prisma db push`

Status: **draft prepared by Member 2, not sent.** Sharing it is the project owner's decision. The team-wide
migration tooling decision (N6) remains open; nothing here changes how other modules work today.

---

**Subject: Please don't run `prisma db push` with the scheduling schema (feature/employee-workload-management)**

Hi team,

The branch `feature/employee-workload-management` adds the scheduling schema for Employee Assignment &
Workload (new tables `Shift`, `ShiftRequirement`, `SchedulingOverride`, `EmployeeUnavailability` and new
columns on `Assignment`). It is applied with **reviewed SQL files** (`prisma/sql/scheduling/`), not with
`prisma db push`, and so far only to my personal development database (after approval). The shared team
database and production are **not** changed.

**Why SQL files instead of `db push`.** Part of the schema cannot be described in `schema.prisma`, so Prisma
does not know it exists:

- 26 CHECK constraints (valid time ranges, lifecycle combinations, decline reasons, cancellation data, …);
- 2 partial unique indexes (`Assignment_active_shift_assignee`, `Assignment_active_team_lead`);
- Row Level Security on the four new tables and revoked privileges for `anon`, `authenticated`,
  `service_role` and `PUBLIC`.

**Why an unreviewed `db push` may be unsafe.**

- On a database that already has these objects, `db push` may try to **drop** the partial indexes (and
  possibly other unmodelled objects) to "match" `schema.prisma`. We have not yet tested this on a disposable
  database, so we must assume it can happen.
- With this branch's `schema.prisma`, `db push` on a database **without** the SQL migration would create the
  new tables **without** the CHECK constraints, without RLS and with Supabase's default privileges.
- With `main`'s `schema.prisma`, `db push` on a database that **has** the scheduling objects would propose
  dropping the new tables and columns (data loss).
- A Prisma Client generated from this branch expects the new `Assignment` columns; running the app against
  a database without them breaks assignment pages. Please don't deploy or point this branch at a database
  that has not received the reviewed migration.

**What to do before changing `schema.prisma`.**

1. Never run `db push` against a database that has the scheduling objects. If you are unsure, ask me.
2. Before any `db push`, run `npx prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel prisma/schema.prisma --script`
   and read it. Do not continue if it contains `DROP` for anything you did not intend.
3. Never use `--accept-data-loss` or `--force-reset` on a shared database.
4. If your change touches `Assignment` or `User`, let's review it together so the SQL files stay in sync.

**Still open:** the team-wide decision on migration tooling (reviewed SQL vs. baselined Prisma Migrate vs.
`db push` with separate SQL). Until then, each of us keeps our current workflow for our own models, with the
precautions above.

Details: `docs/operations/SCHEDULING_DATABASE_RUNBOOK.md` and `docs/SCHEDULING_DESIGN.md` §23.

Thanks!
