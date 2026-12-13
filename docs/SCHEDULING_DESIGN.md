# Scheduling Design — Event-Based Assignment (Phase 2) and Workload (Phase 3)

Owner: Member 2 (Employee Assignment & Workload Management).
Status: **design approved; Stage 0 (this document) and Stage 1 (pure logic) implemented; Stage 2
(schema, reviewed SQL migrations, security, guard, backup, migration and verification) completed and
accepted on 2026-12-12 — §23, results in §23.12. Stage 3.0 (legacy compatibility gate) completed and
verified on 2026-12-12 — §23.6, results in §23.13. Stages 3.1-3.12 (scheduling backend and API) implemented;
verification in §23.21, §23.27 and §23.32. No scheduling UI yet.**

> **APPLIED ONLY TO THE PERSONAL DEVELOPMENT DATABASE** (`iosis-employee-dev`, ref `kvfultpnrzixxllsxbwl`) on
> 2026-12-12 (Stage 2C). The shared team database and production have **not** received the migration.
> `prisma/schema.prisma` contains the approved Stage 2 schema and `prisma/sql/scheduling/` the reviewed
> migrations (the authoritative SQL; §3 and §4 below are the design they were derived from). This branch's
> schema must not be deployed against a database that has not received the migration (§23.6), and
> `prisma db push` must not be run against a database that has (runbook §9).

Related: [ROLES_AND_PERMISSIONS.md](ROLES_AND_PERMISSIONS.md),
[EMPLOYEE_MANAGEMENT.md](EMPLOYEE_MANAGEMENT.md), [TEAM_INTEGRATION_PHASE1.md](TEAM_INTEGRATION_PHASE1.md).

---

## 1. Approved decisions

| # | Decision |
|---|---|
| D1 | Build the Shift layer now; integrate with the Event module (owned by another team member) later. No duplicate Event/Order module. **No `eventId` column or API field until the Event model exists** — arbitrary, unvalidated Event IDs are never accepted. Standalone shifts work without an Event. **Update 2026-12-13:** Member 2 now owns Event Management; the Event model and `Shift.eventId` are added by migration 007 ([EVENT_MANAGEMENT_PLAN.md](EVENT_MANAGEMENT_PLAN.md)). |
| D2 | Business time zone **Asia/Tashkent (UTC+5)** for scheduling, calendar dates, reporting periods, input interpretation, workload, late withdrawal and conflict detection. New timestamps use PostgreSQL `timestamptz`. Never the browser's time zone. Weeks start on Monday. Legacy `dueAt` behaviour is unchanged. |
| D3 | Event → Shift → Assignment. An Event has many Shifts; a Shift has many Assignments; an Assignment belongs to one employee. Legacy assignments without a shift are preserved. A Shift is a time-boxed block of operational work (setup, operation, dismantling, transport-only, other). |
| D4 | A structured decline reason is mandatory (`SCHEDULE_CONFLICT`, `ILLNESS`, `PERSONAL`, `LACKS_SKILL`, `TRAVEL`, `OTHER`). A comment is mandatory only for `OTHER`. Employees are never asked for diagnoses or sensitive personal details. Validated identically in UI, API, service and database. |
| D5 | Managers may record an employee's verbal acceptance or decline. Stored with `responseSource = MANAGER_ON_BEHALF`, the real responding actor and timestamp; never shown as if the employee submitted it. Same lifecycle, scheduling and validation rules apply. |
| D6 | Team Lead is an assignment-level operational designation only: no new role, no extra permissions, the lead remains a WORKER. At most one active lead per shift; the shift shows "Team Lead required" when the lead declines, is cancelled or reassigned. |
| D7 | Complexity `LOW` / `MEDIUM` / `HIGH` is descriptive only (§12.3). No weights, no weighted workload, never a performance score. Shown separately from hours. |
| D8 | Shifts longer than 24 hours produce a warning that requires an explicit, audited manager acknowledgement. No hard limit; overnight and multi-day work is supported; long work is never truncated or split. |
| D9 | Worker deactivation is blocked while unresolved assignments remain (§10). Nothing is cancelled automatically. Existing session revocation, self-deactivation protection and last-manager protection stay. |
| D10 | A material change of an accepted future assignment's effective interval resets the response to PENDING (reconfirmation), with the previous response kept in audit history. Non-material changes (title, description) never reset. Completed and in-progress work is never changed silently (§8). |
| D11 | Withdrawal (ACCEPTED → DECLINED) less than 12 hours before the effective start (travel included) is *late*. Exactly 12 hours is not late. Informational and audit only: no penalties, no salary effect, no scores, never a negative recommendation factor. Distinct from an initial decline. |
| D12 | Employees declare unavailability (time off). No "confirmed available" windows in the MVP. Availability states: `UNAVAILABLE`, `BUSY_CONFIRMED`, `BUSY_TENTATIVE`, `PRESUMED_FREE` (= nothing conflicting recorded, *not* a confirmation). |
| D13 | Transport time is attached to the individual assignment: `travelBeforeMinutes`, `travelAfterMinutes` (default 0, non-negative integers). Effective start = planned start − travel before; effective end = planned end + travel after. Used everywhere (§9). |
| D14 | Workload comparison: raw planned hours, team median, relative rank, confirmed vs tentative, complexity shown separately. No fixed thresholds, no 40-hour week, no labels such as "lazy" or "overloaded". |
| D15 | Keep the plain Node verify-script convention; no new test framework. |

### 1.1 Decisions N1–N11 (final review)

| # | Decision |
|---|---|
| N1 | **Approved.** Individual timing is stored as **relative offsets** to the shift (`startOffsetMinutes`, `endOffsetMinutes`), not fixed appointment times. The resulting planned and effective intervals are validated. |
| N2 | **Modified.** Travel minutes are non-negative integers. More than 1440 minutes on one side produces an overridable `LONG_TRAVEL` warning, not a business limit. Separate **technical** limits (§9.2) only prevent overflow and out-of-range dates. |
| N3 | **Approved.** Workers see only display name, Team Lead designation and assigned duty of their crew. |
| N4 | **Approved.** Reopening a completed legacy assignment is rejected when the assignee is inactive. All other legacy behaviour is preserved. |
| N5 | **Modified.** Deactivation blockers are all unresolved assignments regardless of time — future, ongoing and overdue (§10). |
| N6 | **Provisionally approved for the personal development database only:** option A, reviewed version-controlled SQL migrations with `schema.prisma` kept in sync (§4.4). This is **not** a change of the team's migration tooling. |
| N7 | **Provisionally approved.** Configurable 14-day recommendation comparison window (§13). |
| N8 | **Modified.** Workers see only that a warning was explicitly acknowledged by a manager, plus the warning type. Manager comments stay internal. A separate sanitized employee-facing explanation would need approval. |
| N9 | **Approved with conditions.** A manager may complete an ACCEPTED scheduled assignment directly (TODO → DONE) with a mandatory reason and a dedicated audit record (`assignment.manager_complete`). No actual hours or employee confirmation are invented. |
| N10 | **Approved with conditions.** Acceptance is allowed after the effective start and strictly before the effective end, while the assignment is TODO. It is marked as a *late acceptance* (informational), keeps the real response timestamp and does not set IN_PROGRESS. |
| N11 | **Approved with conditions.** Scheduled IN_PROGRESS → TODO is an explicit correction with a mandatory reason and audit record (`assignment.progress_correction`). The acceptance is not reset. |

---

## 2. Conceptual architecture

```
Event (Event module, future)                  — client, venue, event dates, event status
 └─ Shift (Member 2)                          — time-boxed operational block, complexity, headcount
     ├─ ShiftRequirement                      — required specialization × quantity
     └─ Assignment                            — one employee on one shift (response + progress)
          ├─ SchedulingOverride (append-only) — structured manager decision for one warning
          └─ (AuditEvent)                     — every change, same transaction
EmployeeUnavailability                        — employee-declared time off
```

- **Legacy assignments** (`shiftId IS NULL`) keep today's behaviour: no response, `dueAt`, TODO/IN_PROGRESS/DONE (+ CANCELLED).
- **Workload and availability are computed** from assignment intervals and unavailability; totals are never stored.
- **Pure core (Stage 1)** — the single source of rules for later services, API routes and UI:

| Module | Responsibility |
|---|---|
| `src/lib/time/business-time.ts` | Asia/Tashkent parsing/formatting, day/week/month periods, recommendation window, supported range |
| `src/lib/time/intervals.ts` | Half-open interval algebra (overlap, clip, union, subtract, multi-coverage) |
| `src/lib/scheduling/types.ts` | Domain literals identical to the proposed Prisma enums; complexity definitions |
| `src/lib/scheduling/effective-time.ts` | Planned/effective intervals, travel validation, offsets, long-duration/long-travel, withdrawal and acceptance timing |
| `src/lib/scheduling/assignment-facts.ts` | Shared eligibility and explicit travel-coverage rules |
| `src/lib/scheduling/conflicts.ts` | Warning detection with canonical facts; override evaluation |
| `src/lib/assignments/lifecycle.ts` | Valid combinations, response/progress transitions, decline input, schedule-change classification, reschedule preview, deactivation blockers |
| `src/lib/workload/calculate.ts` | Workload metrics, median, ranking |

---

## 3. Proposed Prisma schema (NOT APPLIED)

```prisma
enum AssignmentStatus   { TODO IN_PROGRESS DONE CANCELLED }        // + CANCELLED (additive)
enum AssignmentResponse { NOT_REQUIRED PENDING ACCEPTED DECLINED }
enum ResponseSource     { EMPLOYEE MANAGER_ON_BEHALF }
enum DeclineReason      { SCHEDULE_CONFLICT ILLNESS PERSONAL LACKS_SKILL TRAVEL OTHER }
enum ShiftKind          { SETUP OPERATION DISMANTLE TRANSPORT OTHER }
enum ShiftStatus        { PLANNED CANCELLED }
enum Complexity         { LOW MEDIUM HIGH }
enum TimingMode         { INHERIT OFFSET }
enum SchedulingWarning  { OVERLAP UNAVAILABLE SPECIALIZATION_MISMATCH LONG_DURATION LONG_TRAVEL TRAVEL_DUPLICATES_TRANSPORT TRAVEL_COVER_INVALID }
enum UnavailabilityReason { TIME_OFF SICK OTHER_WORK OTHER }

model Shift {
  id                     String      @id @default(cuid())
  // eventId added only together with the Event FK (D1)
  title                  String
  locationLabel          String?
  kind                   ShiftKind   @default(OPERATION)
  status                 ShiftStatus @default(PLANNED)
  startsAt               DateTime    @db.Timestamptz(3)
  endsAt                 DateTime    @db.Timestamptz(3)
  complexity             Complexity  @default(MEDIUM)
  headcount              Int?
  notes                  String?
  longDurationAckReason  String?     // D8 acknowledgement, bound to the exact interval below
  longDurationAckById    String?
  longDurationAckAt      DateTime?   @db.Timestamptz(3)
  longDurationAckStartsAt DateTime?  @db.Timestamptz(3)
  longDurationAckEndsAt  DateTime?   @db.Timestamptz(3)
  cancelledAt            DateTime?   @db.Timestamptz(3)
  cancelledById          String?
  cancelReason           String?
  version                Int         @default(0)
  createdById            String
  createdAt              DateTime    @default(now())
  updatedAt              DateTime    @updatedAt
  requirements           ShiftRequirement[]
  assignments            Assignment[]
  @@index([startsAt])
  @@index([status, startsAt])
}

model ShiftRequirement {
  id             String @id @default(cuid())
  shiftId        String
  specialization String // EmployeeProfile specialization code
  quantity       Int
  shift          Shift  @relation(fields: [shiftId], references: [id], onDelete: Restrict)
  assignments    Assignment[]
  @@unique([shiftId, specialization])
}

model Assignment {
  // --- existing fields unchanged: id, title, description, status, dueAt, assigneeId, createdById, timestamps
  shiftId                 String?
  timingMode              TimingMode @default(INHERIT)
  startOffsetMinutes      Int        @default(0)
  endOffsetMinutes        Int        @default(0)
  plannedStartAt          DateTime?  @db.Timestamptz(3) // materialized from shift + offsets
  plannedEndAt            DateTime?  @db.Timestamptz(3)
  travelBeforeMinutes     Int        @default(0)
  travelAfterMinutes      Int        @default(0)
  travelBeforeCoveredById String?    // explicit duplicate-journey link to a TRANSPORT assignment (§9.3)
  travelAfterCoveredById  String?
  dutySpecialization      String?    // composite FK (shiftId, dutySpecialization) -> ShiftRequirement
  isTeamLead              Boolean    @default(false)
  responseStatus          AssignmentResponse @default(NOT_REQUIRED) // legacy rows need no backfill
  responseSource          ResponseSource?
  respondedAt             DateTime?  @db.Timestamptz(3)
  respondedById           String?
  lateAcceptance          Boolean    @default(false)
  declineReasonCode       DeclineReason?
  declineComment          String?
  lateWithdrawal          Boolean    @default(false)
  cancelledAt             DateTime?  @db.Timestamptz(3)
  cancelledById           String?
  cancelReason            String?
  replacesAssignmentId    String?    @unique // reassignment chain; assignee is never rewritten
  version                 Int        @default(0)
  @@index([assigneeId, plannedStartAt])
  @@index([shiftId])
  @@index([responseStatus, plannedStartAt])
}

model SchedulingOverride {            // append-only, never updated
  id                      String            @id @default(cuid())
  assignmentId            String
  warningType             SchedulingWarning
  relatedAssignmentId     String?
  relatedUnavailabilityId String?
  factsFingerprint        String            // canonical facts of the warning (§7.3)
  reason                  String            // internal manager reason (not shown to other workers, N8)
  createdById             String
  createdAt               DateTime          @default(now())
  @@index([assignmentId])
}

model EmployeeUnavailability {
  id          String               @id @default(cuid())
  userId      String
  startsAt    DateTime             @db.Timestamptz(3)
  endsAt      DateTime             @db.Timestamptz(3)
  reason      UnavailabilityReason
  note        String?              // owner and managers only
  createdById String
  createdAt   DateTime             @default(now())
  updatedAt   DateTime             @updatedAt
  @@index([userId, startsAt])
}
```

All actor columns (`createdById`, `respondedById`, `cancelledById`, `longDurationAckById`) reference `User`
with `onDelete: Restrict`; `replacesAssignmentId`, the cover links and override references are FKs with
`onDelete: Restrict`. Existing rows are preserved: every change is additive (new tables, nullable columns,
columns with defaults, one enum value).

---

## 4. Proposed database constraints (NOT APPLIED)

### 4.1 NULL-safe CHECK constraints

A PostgreSQL CHECK passes when its expression is NULL. Every rule therefore uses `IS NOT NULL`,
`IS DISTINCT FROM`, boolean equality of `IS NULL` tests, and `~ '[^[:space:]]'` (contains a
non-whitespace character) instead of `<> ''`.

Example of the trap avoided: `CHECK (status <> 'CANCELLED' OR "cancelReason" ~ '[^[:space:]]')`
**passes** for a cancelled row with a NULL reason (`FALSE OR NULL` = NULL). The correct form is
`CHECK (status <> 'CANCELLED' OR ("cancelReason" IS NOT NULL AND "cancelReason" ~ '[^[:space:]]'))`.

**Assignment**

```sql
-- kind consistency
CHECK (("shiftId" IS NULL) = ("plannedStartAt" IS NULL))
CHECK (("plannedStartAt" IS NULL) = ("plannedEndAt" IS NULL))
CHECK ("plannedStartAt" IS NULL OR "plannedEndAt" > "plannedStartAt")
CHECK (NOT "isTeamLead" OR "shiftId" IS NOT NULL)
CHECK ("dutySpecialization" IS NULL OR "shiftId" IS NOT NULL)   -- composite FK is MATCH SIMPLE and skips NULLs
CHECK ("shiftId" IS NOT NULL OR ("travelBeforeMinutes" = 0 AND "travelAfterMinutes" = 0
       AND "travelBeforeCoveredById" IS NULL AND "travelAfterCoveredById" IS NULL))
-- response x progress combinations (§5)
CHECK (
  ("shiftId" IS NULL AND "responseStatus" = 'NOT_REQUIRED')
  OR ("shiftId" IS NOT NULL AND (
        ("responseStatus" = 'PENDING'  AND status IN ('TODO','CANCELLED'))
     OR ("responseStatus" = 'ACCEPTED')
     OR ("responseStatus" = 'DECLINED' AND status = 'TODO')))
)
-- response metadata
CHECK (("responseStatus" IN ('ACCEPTED','DECLINED')) = ("respondedAt" IS NOT NULL))
CHECK (("respondedAt" IS NULL) = ("responseSource" IS NULL) AND ("respondedAt" IS NULL) = ("respondedById" IS NULL))
CHECK (("responseStatus" = 'DECLINED') = ("declineReasonCode" IS NOT NULL))
CHECK ("declineReasonCode" IS DISTINCT FROM 'OTHER'
       OR ("declineComment" IS NOT NULL AND "declineComment" ~ '[^[:space:]]'))
CHECK ("declineComment" IS NULL OR "declineReasonCode" IS NOT NULL)
CHECK (NOT "lateWithdrawal" OR "responseStatus" = 'DECLINED')
CHECK (NOT "lateAcceptance" OR "responseStatus" = 'ACCEPTED' OR status = 'CANCELLED')
-- cancellation metadata
CHECK ((status = 'CANCELLED') = ("cancelledAt" IS NOT NULL))
CHECK ((status = 'CANCELLED') = ("cancelledById" IS NOT NULL))
CHECK (status <> 'CANCELLED' OR ("cancelReason" IS NOT NULL AND "cancelReason" ~ '[^[:space:]]'))
-- numbers (technical limits only, §9.2)
CHECK ("travelBeforeMinutes" BETWEEN 0 AND 43200 AND "travelAfterMinutes" BETWEEN 0 AND 43200)
CHECK ("startOffsetMinutes" BETWEEN -43200 AND 43200 AND "endOffsetMinutes" BETWEEN -43200 AND 43200)
CHECK ("timingMode" = 'OFFSET' OR ("startOffsetMinutes" = 0 AND "endOffsetMinutes" = 0))
CHECK (version >= 0)
CHECK ("replacesAssignmentId" IS DISTINCT FROM id)
```

**Shift**: `"endsAt" > "startsAt"`; `headcount IS NULL OR headcount > 0`; `version >= 0`; cancellation
metadata as for Assignment (`(status = 'CANCELLED') = ("cancelledAt" IS NOT NULL)`, non-blank reason);
long-duration acknowledgement all-or-nothing (all five columns NULL, or all set with a non-blank reason and
`"longDurationAckEndsAt" > "longDurationAckStartsAt"`).

**ShiftRequirement**: `quantity > 0`; `specialization ~ '^[A-Z][A-Z_]{0,63}$'`.

**EmployeeUnavailability**: `"endsAt" > "startsAt"`; `note IS NULL OR note ~ '[^[:space:]]'`.

**SchedulingOverride**: `reason IS NOT NULL AND reason ~ '[^[:space:]]'`;
`"factsFingerprint" ~ '[^[:space:]]'`;
`("warningType" IN ('OVERLAP','TRAVEL_DUPLICATES_TRANSPORT')) = ("relatedAssignmentId" IS NOT NULL)`;
`("warningType" = 'UNAVAILABLE') = ("relatedUnavailabilityId" IS NOT NULL)`;
`"warningType" <> 'TRAVEL_COVER_INVALID'` (informational, never overridden).

### 4.2 Partial unique indexes

```sql
-- one active assignment per employee per shift (DONE stays in: the same person is never added twice;
-- DECLINED and CANCELLED rows are history and do not block a new invitation)
CREATE UNIQUE INDEX "Assignment_active_shift_assignee"
  ON "Assignment" ("shiftId", "assigneeId")
  WHERE "shiftId" IS NOT NULL AND status <> 'CANCELLED' AND "responseStatus" IN ('PENDING','ACCEPTED');
-- at most one active Team Lead per shift (completed leads keep the slot for history)
CREATE UNIQUE INDEX "Assignment_active_team_lead"
  ON "Assignment" ("shiftId")
  WHERE "isTeamLead" AND status <> 'CANCELLED' AND "responseStatus" IN ('PENDING','ACCEPTED');
```

### 4.3 Rules enforced in the service (cross-table, under locks)

- `headcount IS NULL OR headcount >= Σ ShiftRequirement.quantity` — hard validation error.
- A cancelled shift contains no TODO/IN_PROGRESS assignments (shift cancellation cancels them in the same transaction).
- Assignee is an active WORKER; a duty belongs to the same shift (also guaranteed by the composite FK).
- Cover links (R1/R2, §9.3): only a scheduled non-TRANSPORT assignment with travel on that side may carry a
  link, and only to an eligible TRANSPORT assignment of the same employee that overlaps the travel leg.

**Cover-link integrity, split by layer (Stage 2 / Stage 3):**

| Rule | Database (Stage 2) | Service under locks (Stage 3) | Pure code (Stage 1, done) |
|---|---|---|---|
| No self-reference | CHECK `"travelBeforeCoveredById" IS DISTINCT FROM id` (same for after) | — | `SELF_REFERENCE` |
| Same employee | composite FK `("travelBeforeCoveredById", "assigneeId") → "Assignment"(id, "assigneeId")` (needs `UNIQUE (id, "assigneeId")`), ON DELETE RESTRICT; `assigneeId` is immutable | — | `CROSS_EMPLOYEE` / `TARGET_NOT_FOUND` |
| Link only on a side with travel, only on scheduled rows | CHECK `"travelBeforeCoveredById" IS NULL OR ("travelBeforeMinutes" > 0 AND "shiftId" IS NOT NULL)` (same for after) | — | `NO_TRAVEL_LEG`, `SOURCE_NOT_SCHEDULED` |
| Source is not TRANSPORT, target is TRANSPORT (prevents circular links) | not expressible as a CHECK (shift kind lives on `Shift`) | validated on every link write **and** on every shift-kind change of either side; rejected with 422 | `SOURCE_IS_TRANSPORT`, `TARGET_NOT_TRANSPORT` |
| Target eligible and overlapping | state, not integrity (may change later) | link write requires it; later changes only produce `TRAVEL_COVER_INVALID` | `TARGET_INELIGIBLE`, `NO_OVERLAP` |

The pure functions detect every case at read time as defence in depth, so a link that slipped through never
removes time silently.

### 4.4 Migration strategy (N6 — option A provisionally approved for the personal dev database only)

The schema is currently applied with `prisma db push`; there is no `prisma/migrations` history. The CHECK
constraints and partial unique indexes above are not modelled in `schema.prisma`. Whether Prisma 6.19 diffing
proposes to drop such manually created objects must be **verified empirically on the personal dev database in
Stage 2** (inspect `prisma migrate diff` output) — it is not assumed either way here.

| Criterion | A. Versioned, reviewed SQL migrations + `schema.prisma` kept in sync | B. Baselined Prisma Migrate | C. `db push` + separate SQL scripts (today) |
|---|---|---|---|
| Existing production data | Preserved: additive SQL only, reviewed line by line | Preserved if the baseline is exact; a wrong baseline is dangerous | Preserved only if every push is reviewed; push can propose drops |
| Compatibility with teammates | High: others can keep `db push` for their own models if they review `migrate diff` first | Low until everyone switches at once (shadow DB, `migrate deploy` in deployment) | High (current habit) |
| CHECK constraints | Kept: they live in the SQL files; Prisma does not manage CHECKs | Kept in migration files | Kept, but must be re-applied/verified after pushes |
| Partial unique indexes | Kept in SQL files; risk that a teammate's `db push` drops them → guarded by `verify-db-constraints` | Risk: a later `migrate dev` may generate `DROP INDEX` for unmodelled indexes, which must be removed from each generated migration by hand | Highest risk: every push may drop them |
| RLS and privileges | Included in the same versioned files (`secure-*.sql`) | Included in migration files | Separate scripts, easy to forget |
| Reproducibility | Good: ordered files + `prisma db execute` + verification queries | Best (`migrate deploy`) | Weak: final state depends on push order |
| Migration history | In git (file names with sequence numbers) plus an optional applied-log table | `_prisma_migrations` table + git | None |
| Rollback | Hand-written rollback files; **adding an enum value cannot be undone** without recreating the type; dropping new columns loses their data | Prisma has no automatic down migrations; same limits | Same limits, no record of what to roll back |
| Deployment risk | Low, manual and reviewed; must be coordinated with the team leader for the shared DB | Medium during adoption; low afterwards | Medium–high on a shared DB |

**Decision (provisional, personal development database only — not a team-wide decision):** option **A**.
Stage 2 requirements that stay in force: additive changes only, reviewed SQL, explicit verification of the target
database before anything is applied, preservation of existing data, CHECK and partial-index preservation, RLS and
privilege verification, reproducible migration files and documented rollback limitations.
Ordered, additive files such as `prisma/sql/scheduling/001_enums.sql`, `002_tables_columns.sql`,
`003_constraints.sql`, `004_rls.sql`, each with a rollback file, generated as a starting point with
`prisma migrate diff --from-schema-datasource … --to-schema-datamodel … --script`, reviewed, and applied with
`prisma db execute --file`. Afterwards: `prisma migrate diff` must show no remaining structural difference except
the known unmodelled objects; `verify-db-constraints` and `db:verify-security` must pass. This keeps option B open
(the same files can become the first migrations after a baseline) and does not force teammates to change tools.

Whichever option is chosen, a new `scripts/verify-db-constraints.mjs` (read-only) fails when any expected object is missing:

```sql
SELECT conname FROM pg_constraint WHERE contype = 'c' AND conrelid = '"Assignment"'::regclass ORDER BY 1;
SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'Assignment' AND indexdef LIKE '%WHERE%';
```

`ALTER TYPE "AssignmentStatus" ADD VALUE 'CANCELLED'` must run outside the transaction that first uses it.
Never use `--accept-data-loss` or `--force-reset`.

**Stage 2B refinement (M10):** instead of separate table / constraint / RLS files, the implemented layout is
`001` (enum value, own committed transaction) + `002` (schema, constraints, indexes, RLS and revokes in **one**
atomic transaction with mandatory postconditions) + `003` (read-only verification) — so new tables are never
committed without their security. The read-only checker is `scripts/verify-db-scheduling.mjs` (§23).

---

## 5. Valid response × progress combinations

| Kind / response | TODO | IN_PROGRESS | DONE | CANCELLED |
|---|---|---|---|---|
| Legacy / NOT_REQUIRED | ✔ | ✔ | ✔ | ✔ |
| Legacy / PENDING, ACCEPTED, DECLINED | ✘ | ✘ | ✘ | ✘ |
| Scheduled / NOT_REQUIRED | ✘ | ✘ | ✘ | ✘ |
| Scheduled / PENDING | ✔ | ✘ | ✘ | ✔ cancelled before a response |
| Scheduled / ACCEPTED | ✔ | ✔ | ✔ | ✔ cancelled after acceptance (history kept) |
| Scheduled / DECLINED | ✔ "declined, never started" | ✘ | ✘ | ✘ already inactive |

Implemented by `isValidCombination` and mirrored by the CHECK in §4.1. Cancelling keeps the historical
response (PENDING or ACCEPTED); a DECLINED row is never cancelled.

## 6. Lifecycle transition matrix

One shared policy (`src/lib/assignments/lifecycle.ts`). In Stage 3 the existing
`PATCH /api/assignments/[id]` and all new endpoints call it, so old endpoints cannot bypass the scheduled rules.

### 6.1 Response axis (scheduled only)

| Transition | Actor | Conditions | Result |
|---|---|---|---|
| PENDING → ACCEPTED | assignee, or manager on behalf (D5) | status TODO; shift PLANNED; now < effective end; every acceptance-gating warning (§7) covered by a valid override | `lateAcceptance` when now ≥ effective start (N10) |
| PENDING → DECLINED | assignee, or manager on behalf | status TODO; reason code; comment when OTHER | initial decline (never "late") |
| ACCEPTED → DECLINED | assignee, or manager on behalf | status TODO; now < effective start; reason as above | withdrawal; `lateWithdrawal` when start − now < 12 h (D11) |
| ACCEPTED → PENDING | system only | material schedule change of future work (§8) | reconfirmation |
| DECLINED → anything | — | never (terminal for this record) | manager reassigns → new record |
| NOT_REQUIRED → anything | — | legacy has no response | — |

### 6.2 Progress axis

| Transition | Legacy | Scheduled |
|---|---|---|
| TODO → IN_PROGRESS | assignee, manager | assignee, manager; requires ACCEPTED |
| IN_PROGRESS → DONE | assignee, manager | assignee, manager; requires ACCEPTED |
| IN_PROGRESS → TODO | assignee, manager (no reason) | assignee, manager; **reason**, audit `assignment.progress_correction`, acceptance kept (N11) |
| TODO → DONE | manager | manager only; ACCEPTED; **reason**, audit `assignment.manager_complete` (N9) |
| DONE → TODO / IN_PROGRESS | manager (existing reopen); **rejected if assignee inactive** (N4) | **forbidden** (any future reopen needs separate approval) |
| TODO / IN_PROGRESS → CANCELLED | manager; reason | manager; reason; response PENDING or ACCEPTED |
| DONE → CANCELLED | forbidden | forbidden |
| CANCELLED → anything | forbidden (terminal) | forbidden (terminal) |

### 6.3 Inactive assignee (R4)

Both policies take a required `assigneeActive` input; a missing value is rejected (`ASSIGNEE_STATE_UNKNOWN`),
never assumed to be true.

| Action when the assignee is inactive | Result |
|---|---|
| Accept (employee or manager on behalf, including late acceptance) | denied `ASSIGNEE_INACTIVE` |
| Any response or progress change by the employee | denied `ASSIGNEE_INACTIVE` |
| Manager records a decline / withdrawal on behalf | allowed (administrative resolution) |
| Manager cancels (reason) | allowed (legacy and scheduled) |
| Manager completes scheduled work (TODO → DONE with reason, IN_PROGRESS → DONE) | allowed (administrative resolution) |
| Manager starts or resets scheduled work (→ IN_PROGRESS, IN_PROGRESS → TODO) | denied `ASSIGNEE_INACTIVE` |
| Legacy manager changes | unchanged except reopening DONE (N4) |

Terminal-state errors (`CANCELLED`, `RESPONSE_FINAL`, `INVALID_STATE`) take precedence. Records in an invalid
combination are refused by the policy (`INVALID_STATE`) and are prevented by the Stage 2 CHECK constraints; any
pre-existing inconsistency needs a reviewed data correction, not a policy bypass.

**Service requirement (Stage 3):** the service must read `User.isActive` (and role) **inside the same transaction**,
after taking the assignee's User lock from §15 (`FOR NO KEY UPDATE` for responses, which conflicts with
deactivation's `FOR UPDATE`), and pass that value to the policy. A value read before the transaction is never
used.

PENDING and DECLINED scheduled assignments can never enter IN_PROGRESS or DONE. Reassignment never rewrites
`assigneeId`: the old record is cancelled (reason "reassigned") or stays DECLINED, and a new record with
`replacesAssignmentId` is created in the same transaction.

---

## 7. Scheduling warnings and overrides

### 7.1 Hard errors (never overridable)
Invalid intervals or travel, unauthorized actor, inactive or non-WORKER assignee, duplicate active assignment
for the same employee and shift, second active Team Lead, invalid lifecycle transition or combination, cancelled
shift, rescheduling completed or (silently) ongoing work.

### 7.2 Operational warnings (overridable by an authorized manager)

| Warning | Raised when | Acceptance-gating |
|---|---|---|
| `OVERLAP` | effective occupancy overlaps another eligible assignment of the employee | **yes** if the other assignment is ACCEPTED; visible otherwise |
| `UNAVAILABLE` | overlaps declared unavailability | **yes** |
| `SPECIALIZATION_MISMATCH` | the assigned duty is not in the employee's profile | no |
| `LONG_DURATION` | planned interval > 24 h (D8) | no |
| `LONG_TRAVEL` | travel > 1440 min on a side (N2) | no |
| `TRAVEL_DUPLICATES_TRANSPORT` | uncovered travel overlaps a TRANSPORT-kind assignment of the same employee | no |
| `TRAVEL_COVER_INVALID` | a cover link of the subject is invalid or currently removes nothing (facts carry side, target and issue code) | no — informational; the manager corrects or removes the link instead of overriding it |

An employee may accept a conflicting assignment **only** when every acceptance-gating warning has a valid
manager override; the employee may always decline. This resolves the earlier inconsistency where a manager could
override at creation but the employee could not accept.

### 7.3 Override validity (warning-specific facts)

Each warning carries `type`, `subjectId`, `relatedId` and a canonical `facts` string. An override is valid only
when **all four match exactly**:

| Warning | Facts that must be unchanged |
|---|---|
| OVERLAP | subject occupancy segments; related occupancy segments; related response |
| UNAVAILABLE | subject occupancy segments; unavailability interval |
| SPECIALIZATION_MISMATCH | duty code; sorted profile specializations |
| LONG_DURATION | planned interval |
| LONG_TRAVEL | travel minutes before / after |
| TRAVEL_DUPLICATES_TRANSPORT | travel segments; transport interval; related response |

Progress changes of the related assignment (TODO → IN_PROGRESS) do not change the conflict and are not facts;
cancellation or decline makes the warning disappear. When any fact changes, the override is **stale** and a new
manager decision is required; a new conflict has no override at all. Overrides are **append-only and immutable**
— staleness is computed, never stored, so no override row is ever updated or locked; a manager withdraws
a decision by cancelling or reassigning. The record holds the manager, time, reason (internal), warning type and
related record. Workers see only "acknowledged by a manager" plus the warning type (N8).

---

## 8. Individual timing and schedule changes

- **INHERIT**: planned = shift interval. **OFFSET**: planned start = shift start + `startOffsetMinutes`,
  planned end = shift end + `endOffsetMinutes` (e.g. −60 = one hour before). Offsets are relative, so the
  individual intent survives a shift move; they are **not** fixed appointment times (N1).
- `plannedStartAt`/`plannedEndAt` are materialized for queries and recalculated when the shift changes.
- Before a shift time change is applied, `planShiftReschedule` builds a manager-facing preview:

| Effect | Applies to | Action |
|---|---|---|
| `UNCHANGED` | nothing changed | none |
| `APPLY` | planned changed but effective interval identical | update, no reconfirmation |
| `KEEP_PENDING` | material change of PENDING work | update, recheck conflicts/overrides |
| `RECONFIRM` | material change of future ACCEPTED+TODO work | update, response → PENDING, previous response in audit, recheck |
| `ONGOING_END_ADJUST` | dedicated "adjust end of ongoing assignment" operation, end only | update end, keep ACCEPTED/IN_PROGRESS, audit |
| `BLOCKED_ONGOING` | IN_PROGRESS, or ACCEPTED with now ≥ effective start | reject |
| `BLOCKED_COMPLETED` | DONE | reject (history protected) |
| `SKIP_TERMINAL` | CANCELLED or DECLINED | never modified |

If any row is blocked, nothing is applied. Travel changes go through the same classification (D13).
Title/description changes never reset acceptance.

## 9. Transportation time

### 9.1 Representation
Effective interval = `[plannedStart − travelBefore, plannedEnd + travelAfter)`; operational, travel-before and
travel-after segments are reported separately. The effective interval is used for workload, occupancy,
availability, conflict detection, calendar display and late withdrawal.

### 9.2 Limits
- **Business**: non-negative whole minutes; > 1440 per side → `LONG_TRAVEL` warning (N2).
- **Technical (not business rules)**: `TECHNICAL_MAX_TRAVEL_MINUTES = 43200` and `TECHNICAL_MAX_OFFSET_MINUTES
  = 43200` (30 days) prevent absurd values and overflow; the effective interval must stay inside the supported
  date range (§11).

### 9.3 Duplicate journeys
An overlapping travel segment and a TRANSPORT-kind assignment are **not assumed to be the same journey**. The
system raises `TRAVEL_DUPLICATES_TRANSPORT`, keeps both intervals and includes the overlap in conflict analysis.
Transport time is de-duplicated only when a manager records a structured decision: `travelBeforeCoveredById` /
`travelAfterCoveredById` points to the TRANSPORT assignment that represents that journey (audited). No automatic
subtraction exists, and unrelated overlapping journeys are never merged.

**Coverage rule (corrected in R1/R2, implemented in `src/lib/scheduling/assignment-facts.ts`):**

1. A link is **valid** only when the source is a scheduled, non-TRANSPORT assignment with travel on that side, and
   the target exists, is not the source, belongs to the same employee, is TRANSPORT-kind, is eligible (scheduled,
   not cancelled, PENDING or ACCEPTED; DONE stays eligible as history) and overlaps the travel leg.
2. A valid link removes **only** `travel leg ∩ target planned operational interval`. Any uncovered part of the
   leg still counts. A TRANSPORT assignment longer than the leg removes only the overlapping part.
3. The removed time is counted **exactly once — as part of the TRANSPORT assignment** (which counts in full).
   Historical planned and effective intervals are never changed; coverage is computed at read time.
4. An invalid link removes nothing and is reported (`coverageIssues` in workload, `TRAVEL_COVER_INVALID` in
   conflict analysis): structural codes `SOURCE_NOT_SCHEDULED`, `SOURCE_IS_TRANSPORT`, `NO_TRAVEL_LEG`,
   `SELF_REFERENCE`, `TARGET_NOT_FOUND`, `CROSS_EMPLOYEE`, `TARGET_NOT_TRANSPORT`; state codes `TARGET_INELIGIBLE`,
   `NO_OVERLAP`. When the target later becomes ineligible (declined, cancelled), the travel counts again.
5. Because only non-TRANSPORT assignments may carry links and links may only point to TRANSPORT assignments,
   self-references and cycles are impossible by construction.
6. **Conflict analysis applies the same rule pairwise:** a covered leg is not reported as overlapping *its own*
   TRANSPORT assignment, but is still compared with every other assignment, so unrelated conflicts are never
   suppressed. Transport overlapping the operational time remains an `OVERLAP`. Unavailability is checked against
   the full effective interval (the employee is busy either way).

**Different response statuses (rule APPROVED in the Stage 0–1 final approval).** The covered time is counted
once and belongs to the TRANSPORT assignment's bucket; the uncovered rest of the leg stays in the covered
assignment's bucket:

| Covered assignment | TRANSPORT assignment | Covered part counts as | Rest of the leg counts as |
|---|---|---|---|
| ACCEPTED | ACCEPTED | confirmed | confirmed |
| ACCEPTED | PENDING | **tentative** (pending transport is never confirmed) | confirmed |
| PENDING | ACCEPTED | confirmed (the employee confirmed that journey) | tentative |
| PENDING | PENDING | tentative | tentative |
| any | DECLINED / CANCELLED | link inactive → whole leg counts in the covered assignment's bucket | — |
| DECLINED / CANCELLED | any | covered assignment not counted; TRANSPORT counts on its own | — |

The invariants Assigned = Confirmed + Tentative, Occupied ≤ Assigned and Conflict ≥ 0 hold in every case
(tested on fixed cases and 300 random datasets).

Example: 4 h operational 10:00–14:00 + 2 h travel 08:00–10:00, linked to a 1 h TRANSPORT 08:30–09:30 →
4 h + 1 h uncovered travel + 1 h transport = **6 h** (the earlier implementation wrongly gave 5 h).

**Future UI requirement (not implemented):** when an ACCEPTED operational assignment has a travel leg covered by a
linked TRANSPORT assignment that is still PENDING, manager views (and the employee's own assignment view) show a
non-blocking warning such as "Transport for this assignment is not yet confirmed". It disappears when the transport
is accepted; if the transport is declined or cancelled, `TRAVEL_COVER_INVALID` is shown instead.

## 10. Employee deactivation (D9, N5)

Blocking assignments (any time — future, ongoing or overdue; a past planned end never excuses them):
- legacy `TODO` / `IN_PROGRESS`;
- scheduled `PENDING` / `ACCEPTED` with `TODO` / `IN_PROGRESS`.

Never blocking: DECLINED, CANCELLED, DONE (they remain history). Display categories:
`UNSCHEDULED_LEGACY`, `FUTURE`, `ONGOING`, `OVERDUE` (`classifyBlocker`). The deactivation dialog lists them; the
manager resolves each through normal lifecycle operations (reassign, cancel, complete with reason); the blocker
check is repeated inside the deactivation transaction and returns a structured 409 listing the blockers.
Nothing is cancelled or completed automatically. Pure policy is implemented (`isDeactivationBlocker`,
`deactivationImpact`); database/API enforcement is Stage 5.

---

## 11. Business time

- Asia/Tashkent is the business time zone. Its offset **was not always UTC+5** (IANA data shows other offsets
  and daylight saving time in the Soviet period, e.g. 1990-07-01 00:00 UTC is 07:00 local). Since the early
  1990s it has been UTC+5 without DST.
- The implementation uses a fixed UTC+5 offset **only inside the supported range: business dates
  2000-01-01 … 2099-12-31**. Inputs and conversions outside the range are rejected.
- `scripts/verify-workload.mjs` cross-checks the fixed offset against `Intl` / IANA `Asia/Tashkent` at 3 202
  sampled instants across the whole range; any future tzdata change (e.g. DST) fails the check.
- Wall-time input (`YYYY-MM-DDTHH:mm[:ss]`) is interpreted as Tashkent time; strings with `Z` or an offset are
  rejected there as ambiguous and handled by a separate strict ISO parser. Results never depend on the machine
  time zone (verified under UTC, America/New_York and Asia/Tokyo).
- Periods are half-open: day `[00:00, next 00:00)`, Monday-start week, calendar month.
- **Input validation (R3):** every exported function that accepts a `BusinessDate` validates it first (whole
  numbers, a real calendar date, year 2000–2099) and throws `RangeError` otherwise; invalid dates such as
  2026-02-30, 2026-04-31, 2026-13-01 or 2025-02-29 are never normalised. `daysInMonth` rejects months outside
  1–12; `periodContaining` rejects unknown period kinds; `addBusinessDays` rejects non-integer days.
- **Range boundaries:** a period or result that would extend outside 2000-01-01 00:00 … 2100-01-01 00:00 is
  **rejected, never clipped**, so a report never covers fewer days than its label says. Examples: the day
  periods of 2000-01-01 and 2099-12-31 and the months January 2000 and December 2099 are valid; the week
  containing 2000-01-01 (starts 1999-12-27) and the week containing 2099-12-31 (ends 2100-01-04) are rejected, as
  are recommendation windows reaching outside the range and `addBusinessDays` past either end.

## 12. Workload methodology

### 12.1 Metrics (per employee, per period P; integer milliseconds, rounded only for display)

Eligible rows: scheduled, not CANCELLED, response PENDING or ACCEPTED, valid schedule. Each eligible row
contributes its occupancy segments (operational + uncovered travel), clipped to P.

| Metric | Definition |
|---|---|
| Assigned Hours | Σ clipped segments of eligible rows (ACCEPTED + PENDING) |
| Confirmed Hours | Σ for ACCEPTED rows (TODO, IN_PROGRESS, DONE) |
| Tentative Hours | Σ for PENDING rows; **Assigned = Confirmed + Tentative** |
| Occupied Hours | length of the union of all segments (unique scheduled time) |
| Conflict Hours | Assigned − Occupied: **excess assignment-hours** caused by overlaps (≥ 0) |
| Overlapping clock time | unique clock time covered by ≥ 2 segments — a different metric (three simultaneous 2-hour assignments: Conflict 4 h, overlapping clock time 2 h) |
| Operational / travel before / travel after | reported separately, without double counting |
| Complexity distribution | count of eligible rows intersecting P by LOW/MEDIUM/HIGH, confirmed and tentative separately; never weighted |
| Outstanding unscheduled tasks | count of legacy TODO/IN_PROGRESS — a **current backlog**, not attributed to any period |

### 12.2 Counting rules and limitations
- Completed scheduled rows count by their historical **planned** interval; actual hours worked are out of scope
  (Phase 4). Scheduled hours are not hours worked.
- Cancelled and declined rows are excluded from period hours, even if cancelled late (limitation: late
  cancellations disappear from planned history; the audit log keeps them).
- Unscheduled legacy tasks never contribute hours and are not assigned to a period (no date-attribution rule).
- Adjacent intervals do not overlap (half-open).

### 12.3 Complexity definitions (descriptive, D7)
- **LOW** — routine work in a single discipline with standard equipment, a familiar venue and no unusual time pressure.
- **MEDIUM** — coordination across several disciplines, a larger equipment volume, or moderate time pressure.
- **HIGH** — large or complex rigs, work at height or with heavy loads, tight turnaround, outdoor or overnight work, or live broadcast.

### 12.4 Comparison (D14)
- Median: none for an empty team; the single value for one employee; mean of the two middle values for even counts.
- Ranking: ascending competition ranking ("1-2-2-4"); equal values share a rank; ties displayed by employee id;
  zero hours ranked like any value. Difference from the median is shown.
- Population is supplied by the caller: historical reporting may include inactive employees who had assignments
  in the period (flagged); recommendation eligibility uses active WORKERs only. These are never mixed.

## 13. Explainable staffing recommendations (implemented in Stage 3.11, §23.30)

Deterministic, rule-based, every candidate shows its reasons; no machine learning or opaque scores; the manager
makes the final decision. Order of evaluation: (1) active WORKER, (2) not already active on the shift,
(3) scheduling conflicts, (4) declared unavailability, (5) required specialization / unfilled requirements,
(6) confirmed workload, (7) tentative workload, (8) recent HIGH-complexity assignments as context.
Hard failures are not assignable; warnings are visible and overridable only under §7.

**Comparison window (N7, provisional, configurable):** for business date D of the shift start,
`[D−7 00:00, D+7 00:00)` Asia/Tashkent = exactly 14 business days (D−7 … D+6), implemented as
`recommendationWindow(D, 7, 7)`. Rationale: covers both recent load and already-committed upcoming load and
avoids calendar-week edge effects (a Monday shift would otherwise see an empty week). Limitations: fixed width
regardless of contract type; ignores load outside the window; small teams make medians unstable.

Never penalized: illness, personal circumstances, decline reasons, late withdrawal.

## 14. RBAC matrix

Existing permissions are reused (`src/lib/auth/permissions.ts`); one new permission is proposed:
**`availability.manage_own`** (WORKER), so a read permission is never used for writes.

| Capability | MANAGER | WORKER | Rule |
|---|---|---|---|
| View all shifts / assignments | ✔ | ✘ | `schedule.view_all`, `assignments.view_all` |
| View own assignments | — | ✔ own | `assignments.view_own` + ownership from DB |
| View crew of own shift (name, lead flag, duty only — N3) | ✔ | ✔ if assigned | new record rule `shiftCrew` |
| Create / edit / cancel shift, requirements | ✔ | ✘ | `schedule.manage` |
| Create / reassign / cancel assignment, set lead, overrides | ✔ | ✘ | `assignments.manage` |
| Accept / decline / withdraw | on behalf (D5) | ✔ own | `assignments.manage` / `assignments.respond_own` |
| Progress updates | ✔ | ✔ own | existing `updateStatus` rule + lifecycle policy |
| Manage own unavailability | — | ✔ own | `availability.manage_own` (new) |
| Manage anyone's unavailability | ✔ | ✘ | `schedule.manage` |
| Workload overview / comparison | ✔ | ✘ | `workload.view_all` |
| Own workload | ✔ | ✔ own | `workload.view_own` |

Never exposed to other workers: decline reasons and comments, unavailability reasons and notes, manager notes,
override reasons, phone numbers, workload. Audit metadata contains codes and IDs only — never free text,
with one approved exception (decided 2026-12-12, during Stage 3.7). N9 and N11 require a reason, and no column
exists for it, so `metadata.reason` of `assignment.manager_complete` and `assignment.progress_correction` holds
the 1-500 character text. The only API that returns it is the manager-only assignment history (§23.33). N9 is
written by managers; N11 by the assignee or a manager (§6). Every other action and key still refuses text with
spaces or punctuation. Since Package 3 each action and key also has its own value rule (code list, record id,
count, flag or time, §23.28); record ids are only checked for their shape, so services must still never pass user
input into any other key.

**Mandatory UI requirement:** any screen, export or API that shows audit records must show the N9 and N11 reasons
to **managers only**. Employees must never receive them, and the field where the reason is typed must say that
managers will read it.

Specialization and Team Lead are never used for authorization. Authentication, sessions, Telegram login and
dev-auth safeguards are unchanged.

**Audit actions (all inside the business transaction):** `shift.create`, `shift.update`, `shift.cancel`,
`shift.long_duration_ack`, `assignment.create`, `assignment.respond` (`{from, to, source, reasonCode,
withdrawal, lateWithdrawal, lateAcceptance}`), `assignment.status_change`, `assignment.progress_correction`,
`assignment.manager_complete`, `assignment.cancel`, `assignment.reassign`, `assignment.reschedule`
(`{shiftId, effect, previousResponse, previousStartsAt, previousEndsAt}`, and on a reconfirmation also
`previousResponseSource, previousRespondedAt, previousRespondedById`), `assignment.lead_change`, `assignment.travel_cover`, `scheduling.override`
(`{warningType, relatedId}`), `availability.create/update/delete`, and for Attendance & Performance
`work_report.submit`, `work_report.review`, `attendance.record`, `attendance.confirm`, `attendance.correct`
(codes, ids and minutes only; no report, return or correction text).

## 15. Transactions and lock order (design candidate — not yet proven deadlock-free)

**Global order:** `Shift` (ascending id) → `User` (ascending id, one statement, one mode per row, no
upgrades) → `Assignment` (ascending id) → `EmployeeUnavailability` (ascending id). `SchedulingOverride` and
`AuditEvent` are insert-only. When the Event model exists, `Event` precedes `Shift`.

**Lock modes.** `FOR NO KEY UPDATE` on an employee's `User` row is the *employee scheduling lock*: it conflicts
with `FOR SHARE`, `FOR NO KEY UPDATE` and `FOR UPDATE` (so competing scheduling writes for the same employee and
deactivation are serialized) but not with the `FOR KEY SHARE` taken by unrelated FK inserts. A shared lock alone
never serializes competing scheduling writes.

**Discover → lock → revalidate.** Operations that start from an assignment id read `shiftId` and
`assigneeId` without locks (both immutable — reassignment creates a new row), lock in global order, then
revalidate `version` / expected state and, for shift operations, the full assignment set; any difference → 409
with a structured body. Transactions stay short; audit writes stay in the same transaction.

| Operation | Shift | User | Assignment | Other |
|---|---|---|---|---|
| Legacy create (existing) | — | actor + assignee `FOR SHARE` | insert | audit |
| Scheduled create / multi-create | `NO KEY UPDATE` | actor + all assignees `NO KEY UPDATE` | insert | overrides, audit |
| Shift create (**Stage 3.2**) | new row | actor `FOR SHARE` | — | requirements, audit |
| Shift edit of text or complexity; long-duration acknowledgement (**3.2**) | `NO KEY UPDATE` | actor `FOR SHARE` | — | audit |
| Shift update: requirements, headcount, kind (**3.2**); times (3.9) | `NO KEY UPDATE` | actor + assignees of the **active** rows `NO KEY UPDATE` | **active** shift rows `FOR UPDATE` (§23.16) | audit |
| Shift cancel (**3.2**) | `NO KEY UPDATE` | actor `FOR SHARE` | **active** shift rows `FOR UPDATE` | audit |
| Accept / decline / withdraw | `FOR SHARE` | assignee (+ actor) `NO KEY UPDATE` | `FOR UPDATE` | override check, audit |
| Progress update (incl. manager-complete, correction), scheduled | — | — | `FOR UPDATE` | audit |
| Legacy status change incl. reopen DONE → open (`PATCH /api/assignments/[id]`, **implemented in Stage 3.0**) | — | assignee + actor `FOR SHARE` in **one statement, ascending id** (single row when equal); actor re-checked active with an unchanged role; assignee must be active to reopen (N4) | `FOR UPDATE` | audit |
| Reassignment | `NO KEY UPDATE` (scheduled) | actor, old and new assignee `NO KEY UPDATE` | old row `FOR UPDATE`, insert new | audit |
| Assignment cancel | `FOR SHARE` (scheduled) | — | `FOR UPDATE` | audit |
| Team Lead change | `NO KEY UPDATE` | — | old + new lead `FOR UPDATE` (ascending); clear old first | audit |
| Travel cover link | `FOR SHARE` on every involved shift (one statement, §23.16) | assignee `NO KEY UPDATE` | both rows `FOR UPDATE` | audit |
| Employee deactivation (existing + blocker check) | — | active managers + target + actor `FOR UPDATE` (existing) | read only | audit |
| Profile update (existing) | — | target + actor `FOR UPDATE` (existing) | — | audit |
| Unavailability create / update / delete | — | owner + actor `NO KEY UPDATE` | — | row `FOR UPDATE`, audit |
| Override creation / validation | part of the containing operation | assignee lock already held | — | insert only |

**Review of state that other operations depend on:**
- *Assignment eligibility / accepted workload / conflict validity* change on accept, decline, withdraw,
  reschedule, reassignment and unavailability changes — all hold the employee scheduling lock. Cancellation only
  removes load; it holds `Shift FOR SHARE` + the row lock, so concurrent readers can only see an extra
  (conservative) warning or blocker, never a missing one.
- *Specialization-mismatch validity* changes with profile updates, which take `User FOR UPDATE` and therefore
  serialize with every scheduling operation for that employee.
- *Deactivation blockers*: every path that creates, accepts, reassigns to, reschedules or reopens work for an
  employee holds a lock on that employee's `User` row that conflicts with deactivation's `FOR UPDATE`, so the
  in-transaction blocker re-check is race-free. Progress updates and manager completion do not create blockers.
- *Shift cancellation state*: accept/decline take `Shift FOR SHARE`; shift cancel/update take `NO KEY UPDATE`,
  so they serialize; progress updates race only on the row lock and are rejected if the row is CANCELLED.
- *Active staffing coverage / lead uniqueness*: changes that add coverage hold the shift lock; partial unique
  indexes are the last line of defence (`P2002` → 409).
- No operation takes a `Shift` lock after a `User` lock, or a `User` lock after an `Assignment` lock.

**Implicit foreign-key locks are row locks too (mandatory rule, learned in Stage 3.0).**
- **The rule:** an INSERT, or an UPDATE of a foreign-key column, that references a `User` row takes
  `FOR KEY SHARE` on that row when it runs. Examples: `AuditEvent.actorId`, `Assignment.createdById`,
  `assigneeId`, `respondedById`, `cancelledById`. Every such referenced `User` row, the actor included, must
  already be locked in the operation's single ordered `User` statement, before any `Assignment` lock.
  Otherwise the foreign-key check takes a `User` lock late and out of order.
- **What happened:** exactly this caused the Stage 3.0 deadlock (40P01). The legacy PATCH first locked only
  the assignee, and its audit INSERT then locked the actor (a manager) after the assignment. Meanwhile, a
  concurrent deactivation held all active managers `FOR UPDATE` and waited for the assignee.
- **Which statements are exempt:** an UPDATE that changes no key or foreign-key column takes no lock on the
  referenced rows. Plain reads take no row locks.
- **Current state:** the scheduling SQL (001/002) defines no triggers or rules, and none exist in the
  personal database (verified 2026-12-12). New triggers would need the same review.

**Required Stage 3 concurrency tests** (dev database only): accept vs shift cancel; accept vs deactivation; two
accepts of overlapping assignments; legacy PATCH reopen vs deactivation; scheduled create vs legacy create for the
same worker; shift reschedule vs accept; lead change vs lead decline; cancel vs progress update; unavailability
create vs accept; profile specialization edit vs assignment create; reassignment vs deactivation of the new
assignee; two managers adding the same worker to one shift; old `PATCH /api/assignments/[id]` vs new respond
endpoint on the same row. Each must end without deadlock, HTTP 5xx or `P2024`. Each test judges its outcome by
the business rules of the two operations:
- **When the operations exclude each other** (two managers adding the same worker to one shift, or two
  accepts of overlapping assignments), exactly one wins and the other gets a structured 409.
- **When both can legitimately succeed in one order** (for example a reopen before a deactivation), both
  succeeding is the correct result, and no 409 is required.
- **In every case:** the final state must match one of the serial orders, and the test must exercise both
  orders.

**Stage 3.1 lock helper (mandatory for every new scheduling mutation).**
- **One session per transaction:** every new scheduling service takes its row locks through
  `createLockSession(tx)` (`src/lib/scheduling/locks.ts`), one session per transaction. The session refuses at
  runtime:
  - a lower-ranked table after a higher one (`ORDER_VIOLATION`);
  - a second lock statement on the same table, which also rules out any lock upgrade (`RELOCK`);
  - unlisted modes (`INVALID_MODE`);
  - invalid ids (`INVALID_ID`).

  Ids are de-duplicated, sorted and bound as parameters, and rows are locked with `ORDER BY id`.
- **Referenced users must be locked first:** before any INSERT or foreign-key UPDATE that references users, the
  service calls `assertUsersLocked(ids)`. `recordSchedulingAudit` does this for the actor automatically. A
  missing user lock is `FK_LOCK_NOT_COVERED`.
- **Errors in the helper are programming errors:** a `LockOrderError` means HTTP 500, never a business answer.
- **No retries:** nothing in `src/lib/scheduling` retries a transaction.
- **The legacy PATCH keeps its own tested Stage 3.0 lock statement** (§23.13). It already follows these rules
  and was deliberately not rewritten.

## 16. Staffing requirements

- `ShiftRequirement (shiftId, specialization, quantity)` rows plus an overall `Shift.headcount`.
  Relational rows were chosen over a JSON map: quantities can be constrained, referenced by assignments and
  queried; the cost is one more table and join.
- Each assignment fills **at most one** duty (`dutySpecialization`), so a multi-skilled person never covers two
  simultaneous positions; the composite FK guarantees the duty belongs to the same shift.
- Concepts kept apart: employee specialization (profile) · required specialization (requirement) · assigned duty
  (assignment) · Team Lead (assignment flag).
- Coverage per shift: required headcount; assigned / accepted / pending headcount; per requirement accepted,
  pending and remaining = max(0, quantity − accepted − pending); missing specializations; "Team Lead required"
  or "Team Lead not yet confirmed". DECLINED and CANCELLED never count as coverage.

## 17. Event Management integration contract

| Item | Owner | Contract |
|---|---|---|
| Event ID | Event module | stable string id |
| Title, location | Event module | read via `getEventSummary(id)` |
| Start / end | Event module | `timestamptz`; shifts may lie outside the event window (setup, transport) |
| Status | Event module | e.g. PLANNED / CONFIRMED / CANCELLED / COMPLETED |
| Event cancellation | Event module triggers | calls `cancelShiftsForEvent(tx, eventId, actor, reason)` inside its own transaction (lock order Event → Shift → …) |
| Event schedule change | Event module triggers | calls `previewEventReschedule(eventId, newWindow)`; shifts are **never moved automatically** — a manager reviews and applies shift changes (§8) |
| Shift ↔ Event link | Member 2 | `Shift.eventId` + FK (`onDelete: Restrict`) added only when the Event model exists; service validates existence and status |
| Synchronization | both | Event module owns event fields; Member 2 owns shifts, staffing, responses and workload. No copying of event fields into shifts beyond the FK. |

Until then the API accepts no event identifiers.

## 18. Roadmap

| Stage | Scope | Database |
|---|---|---|
| 0 | This design | — |
| 1 | Pure time, interval, workload, conflict and lifecycle core + `verify:workload` | — |
| 2 | Schema, constraints, RLS, `verify-db-constraints`, migration-tooling decision (N6) | dev DB, separate approval |
| 3 | Lifecycle wired into the assignment service; legacy PATCH protection; respond / cancel / reassign APIs; concurrency tests | dev DB |
| 4 | Shifts, requirements, conflicts and overrides APIs | dev DB |
| 5 | Deactivation impact and blocking (D9) | dev DB |
| 6–7 | Manager UI (Schedule, Create Shift, Shift Details, Staffing, Employee Selection, Conflict Review) and worker UI (Needs Response, My Schedule, My Availability, Assignment Details) | — |
| 8 | Unavailability | dev DB |
| 9 | Workload service and Workload Overview | — |
| 10 | Recommendations | — |
| 11 | Event FK integration | coordinated |
| 12 | Regression, documentation, PR | — |

**Current roadmap (approved 2026-12-13).** Member 2 also owns Event Management, which replaces the separate
owner assumed in §17 and row 11. One Pull Request at the end, from the same branch:

| # | Stage | State |
|---|---|---|
| 1 | Employee Assignment & Workload | done |
| 2 | Attendance & Performance ([plan](ATTENDANCE_PERFORMANCE_PLAN.md)) | done (§20.10) |
| 3 | Event Management | authorized 2026-12-13; migration 007 rehearsed locally, awaiting SQL approval ([plan](EVENT_MANAGEMENT_PLAN.md)) |
| 4 | Management Dashboard | after Event Management |

Telegram integration and final team integration are excluded. The full remote 20-round regression follows
stage 4, before the Pull Request.

**Event Management scope.** Event → shifts → assignments → attendance and performance. An event has a generated
id, name, type, optional client name and contact, venue, optional address, planned start and end, responsible
manager, description and technical requirements, internal notes, status and creation, update and cancellation
audit. It offers list, search and filters, create and edit, a controlled lifecycle, a detail page, shift
creation from the event, several shifts per event, consolidated staffing, planned versus actual labour hours,
attendance and completion summary, history, and event information on assignment pages. Standalone shifts stay.
No scheduling entity is duplicated; setup, dismantling and transport shifts may lie outside the event interval;
changing event dates never reschedules shifts silently.

Equipment allocation is future work (Event → allocation). The event page says "Equipment integration pending";
equipment readiness is unavailable, never zero. No inventory or allocation tables, unvalidated foreign keys, QR
codes or equipment APIs.

**Management Dashboard scope.** Upcoming and active events, staffing readiness, shortages, missing Team Leads,
pending responses, conflicts, workload, planned versus actual hours, attendance and completion, missing
attendance, date filters and drill-down. No invented metrics and no financial or disciplinary functions.

## 19. Testing strategy

- **Stage 1 (done):** `npm run verify:workload` — pure checks for time, intervals, travel, warnings and
  overrides, lifecycle, workload and ranking, including a time-zone-independence run and a coverage matrix.
  Existing pure suites (`verify:permissions`, unit parts of `verify:assignments` / `verify:employees`,
  `verify:dev-auth` without `--url`) remain green.
- **Later stages (dev database only):** HTTP integration for every endpoint; RBAC/ownership; database
  constraint violations (each CHECK and partial index); the concurrency list in §15 including old vs new
  endpoints; Phase 1 regression; `verify:dev-auth --expect-disabled` against production (read-only).
- **Mandatory test-isolation requirement (from Stage 3.0, §23.13).** Every new or changed test that does
  something destructive to an employee account (deactivation, role or profile changes, session revocation,
  deletion) must use dedicated synthetic accounts that the same run creates, marks and deletes. It must not
  use the existing demo accounts (`dev-manager-*`, `dev-worker-*`) or any real account. Demo accounts may only
  sign in and act as actors. Existing suites that still deactivate demo accounts (`verify:employees`
  mutual-manager race; `verify:assignments` worker-04 session checks) must be migrated to synthetic accounts
  before they are extended. Until then, they can revoke sessions that existed before the run.
- **Concurrency tests** must show that the requests really overlap in time, must exercise both transaction
  orders where both are valid (for example, with an alternating head start), must assert zero 5xx responses,
  and must never hide a deadlock behind an automatic retry.

## 20. Phase 4 — Attendance and actual working hours (implemented, §20.10)

**Status.** Implemented on 2026-12-13. §20.1-20.9 are the approved direction as it was written before the work;
where they differ from §20.10, §20.10 describes the system.

### 20.1 Requirement
Managers record what actually happened after a shift: an employee who accepted may not attend, arrive late, leave
early, attend part of the shift or work longer. Managers can record and correct actual hours, including zero for
a no-show. Planned intervals and the response history are **never** deleted or overwritten.

Example: an employee accepts an 8-hour assignment and does not attend → planned hours 8, accepted planned hours 8,
manager-confirmed actual hours 0, outcome `NO_SHOW`; the assignment and its acceptance history stay intact.

### 20.2 Proposed model (separate from Assignment)

```prisma
enum AttendanceOutcome { FULL_ATTENDANCE PARTIAL_ATTENDANCE NO_SHOW EXCUSED_ABSENCE } // NOT_RECORDED is derived
enum AttendanceSource  { MANAGER_RECORDED EMPLOYEE_REPORT_APPROVED EMPLOYEE_REPORT_CORRECTED }
enum AttendanceCorrectionReason { DATA_ENTRY_ERROR LATE_INFORMATION TIMESHEET_RECONCILIATION EMPLOYEE_CLARIFICATION OTHER }

model AttendanceRecord {                 // MANAGER-CONFIRMED values only; 0..1 per Assignment
  id                       String   @id @default(cuid())
  assignmentId             String   @unique
  outcome                  AttendanceOutcome
  source                   AttendanceSource
  sourceReportId           String?  // the WorkReport it was based on (approved or corrected)
  actualStartAt            DateTime? @db.Timestamptz(3) // operational
  actualEndAt              DateTime? @db.Timestamptz(3)
  actualTravelBeforeMinutes Int      @default(0)
  actualTravelAfterMinutes  Int      @default(0)
  breakMinutes             Int      @default(0)
  actualWorkingMinutes     Int      // operational − breaks + actual travel; 0 for NO_SHOW / EXCUSED_ABSENCE
  confirmedById            String
  confirmedAt              DateTime @db.Timestamptz(3)
  version                  Int      @default(0)
  createdById              String
  createdAt                DateTime @default(now())
  updatedAt                DateTime @updatedAt
}

model AttendanceRevision {               // append-only correction history
  id                 String   @id @default(cuid())
  attendanceRecordId String
  revision           Int      // 1 = first recording
  snapshot           Json     // full field values of this revision (no free text copied to AuditEvent)
  correctionReason   AttendanceCorrectionReason? // required for revision > 1
  correctionComment  String?  // required when reason = OTHER
  actorId            String
  createdAt          DateTime @default(now())
  @@unique([attendanceRecordId, revision])
}

enum WorkReportStatus { SUBMITTED RETURNED SUPERSEDED APPROVED CORRECTED }

model WorkReport {                       // employee self-report; rows are never edited except status/review fields
  id                        String   @id @default(cuid())
  assignmentId              String
  submittedById             String   // must equal the assignee
  version                   Int      // 1, 2, ... per assignment
  status                    WorkReportStatus
  actualStartAt             DateTime @db.Timestamptz(3)
  actualEndAt               DateTime @db.Timestamptz(3)
  breakMinutes              Int      @default(0)
  actualTravelBeforeMinutes Int      @default(0)
  actualTravelAfterMinutes  Int      @default(0)
  reportedWorkingMinutes    Int
  comment                   String?  // optional operational comment (no medical or personal details requested)
  submittedAt               DateTime @default(now())
  reviewedById              String?
  reviewedAt                DateTime? @db.Timestamptz(3)
  returnReasonCode          String?  // when RETURNED: e.g. TIMES_UNCLEAR, MISSING_BREAKS, OTHER
  @@unique([assignmentId, version])
}
```

- **NOT_RECORDED is derived**: no `AttendanceRecord` row means *not recorded* (an employee report alone is not a
  confirmation). A missing record is never interpreted as a no-show or as zero hours, and "not recorded" is
  always distinguishable from "confirmed 0 minutes".
- Proposed CHECKs (NULL-safe): `FULL/PARTIAL ⇒ actualStartAt, actualEndAt NOT NULL, actualEndAt > actualStartAt,
  actualWorkingMinutes > 0`; `NO_SHOW/EXCUSED_ABSENCE ⇒ actual times NULL and actualWorkingMinutes = 0`;
  minutes ≥ 0 with technical limits; `source <> 'MANAGER_RECORDED' ⇒ sourceReportId IS NOT NULL`;
  correction reason required for every revision after the first; `WorkReport.actualEndAt > actualStartAt`.
- `EXCUSED_ABSENCE` (e.g. illness reported in time) is kept separate from `NO_SHOW`; no medical details are stored.
- Every create/confirm/correct writes an `AttendanceRevision` and an `AuditEvent` (`attendance.record`,
  `attendance.confirm`, `attendance.correct` with codes/ids only) in the same transaction.
- Locking: `Assignment FOR UPDATE` → `AttendanceRecord FOR UPDATE`, with `version` checks (fits the global order).

### 20.3 Closing accepted assignments that did not happen

Problem: an ACCEPTED assignment whose employee did not attend must not end as DONE (that would mean completed
work) or as CANCELLED (that is a manager decision before the work), and must not stay TODO forever (it would
block deactivation and look like open work).

**Decision: option 1 (`NOT_PERFORMED`) is approved** for Phase 4. A confirmed NO_SHOW or EXCUSED_ABSENCE gives
zero actual minutes, keeps the planned hours and the acceptance history, closes the assignment, removes it from
active staffing coverage and from deactivation blockers, and is never shown as completed work or as a manager
cancellation. A PENDING assignment that was never accepted never becomes a no-show automatically.

Options considered:
1. **New terminal progress status `NOT_PERFORMED`** (approved). Reached only through attendance recording
   with outcome NO_SHOW or EXCUSED_ABSENCE, from ACCEPTED + TODO after the effective start. Valid combination:
   SCHEDULED / ACCEPTED / NOT_PERFORMED only.
2. Separate closure field (`closedAt`, `closureOutcome`) on Assignment — keeps the enum but every "open work"
   query, blocker rule and coverage rule must remember the extra field; easy to miss.
3. Reuse DONE or CANCELLED — rejected: misrepresents completion or a manager cancellation.

Mapping with option 1: FULL / PARTIAL attendance → DONE (+ attendance record); NO_SHOW / EXCUSED_ABSENCE →
NOT_PERFORMED. A PENDING assignment whose shift passed without a response is not a no-show: the manager cancels it
with a reason (history keeps PENDING + CANCELLED). Correcting a FULL attendance to NO_SHOW later moves DONE →
NOT_PERFORMED (or back) **only** through the attendance-correction operation (approved, §20.6).

### 20.4 Implications (to be implemented in Phase 4, not now)

| Area | Implication |
|---|---|
| Lifecycle rules | Add `NOT_PERFORMED` to the progress enum and combination matrix; terminal except via attendance correction; never reachable by ordinary progress updates or by workers. |
| Deactivation blockers | Unchanged rule (only TODO/IN_PROGRESS block) — closing a no-show with NOT_PERFORMED resolves the blocker without cancelling or completing it. |
| Historical planned workload | Unchanged Phase 3 methodology: NOT_PERFORMED rows keep counting as planned and confirmed planned hours (history), exactly like DONE. |
| Actual workload | Comes only from attendance records (§20.5). |
| Staffing coverage | Past shifts: NOT_PERFORMED is shown as "accepted but did not attend", not as coverage. Ongoing shifts: a recorded no-show immediately stops counting as coverage. |
| Performance indicators | No-show, partial-attendance and late-withdrawal counts are informational context only (Phase 4/5); excused absences are never counted as no-shows; no automatic penalties, salary deductions, disciplinary decisions or scores; medical or personal reasons are never used negatively. |
| Assignment completion | DONE keeps meaning "work was performed"; a manager's direct completion (N9) still requires a reason and leaves actual hours NOT_RECORDED until attendance is confirmed. |
| Database constraints | Combination CHECK extended; attendance CHECKs as in §20.2; `NOT_PERFORMED ⇒ an AttendanceRecord with outcome NO_SHOW/EXCUSED_ABSENCE exists` is cross-table → enforced in the service under the row lock (or a deferred constraint trigger, if approved). |
| Audit history | Planned interval, response history and every attendance revision remain; nothing is overwritten. |

### 20.5 Future actual-workload reporting

| Metric | Definition |
|---|---|
| Planned Hours | Phase 3 Assigned Hours (unchanged) |
| Confirmed Planned Hours | Phase 3 Confirmed Hours (unchanged) |
| Employee-reported Actual Hours | latest non-superseded `WorkReport` per assignment, clipped to the period by its actual interval |
| Manager-confirmed Actual Hours | `AttendanceRecord.actualWorkingMinutes`, clipped by the actual interval (0 for NO_SHOW / EXCUSED_ABSENCE) |
| Planned vs Actual Variance | manager-confirmed actual − confirmed planned, **only over assignments with a record**; the number of assignments still NOT_RECORDED is always shown next to it |
| Unrecorded attendance | accepted assignments past their effective end without an `AttendanceRecord` |
| No-show / Excused absence / Partial attendance counts | counts by outcome in the period (excused absences are never counted as no-shows) |
| Late Withdrawal Count | count of `lateWithdrawal = true` declines in the period (informational) |

Planned hours are never presented as actual working hours. The Phase 3 planned methodology is not changed. Using
historical actual workload as extra context in staffing recommendations requires separate business approval.

**Privacy and fairness (binding for Phase 4):** no automatic penalties, salary deductions, disciplinary decisions
or negative scores; medical or personal circumstances are never used negatively and are not stored (an excused
absence carries no medical detail); no GPS tracking and no QR attendance registration.

### 20.6 Attendance correction (approved exception)

A manager may correct an erroneous attendance outcome, including the controlled transitions DONE → NOT_PERFORMED
and NOT_PERFORMED → DONE. This is an **attendance correction, not a reopen**:

- requires the attendance-management permission (centralized RBAC, managers only) and a structured
  `AttendanceCorrectionReason` (comment required for OTHER);
- appends an `AttendanceRevision` (previous and new outcome, minutes and times; actor; timestamp) and writes an
  `AuditEvent` `attendance.correct` (codes, ids and minute values only) in the **same transaction**;
- never moves the assignment to TODO or IN_PROGRESS, never changes the response, the acceptance history or the
  planned interval, and is refused for any assignment that is not SCHEDULED + ACCEPTED with progress DONE or
  NOT_PERFORMED;
- locks `Assignment FOR UPDATE` → `AttendanceRecord FOR UPDATE` with `version` checks; deactivation blockers are
  unaffected (both statuses are closed);
- needs no stored recalculation: actual workload and attendance indicators are computed from the records.

### 20.7 Valid combinations (Phase 4)

| Attendance | Assignment (scheduled, ACCEPTED) | Actual minutes | Actual times |
|---|---|---|---|
| NOT_RECORDED (no record) | TODO, IN_PROGRESS, DONE | unknown (null — **not** 0) | — |
| FULL_ATTENDANCE | DONE | > 0 (may exceed planned: overtime) | start and end set |
| PARTIAL_ATTENDANCE | DONE | > 0 (late arrival, early leave, part of shift) | start and end set |
| NO_SHOW | NOT_PERFORMED | 0 | none |
| EXCUSED_ABSENCE | NOT_PERFORMED | 0 | none |

Invalid: NOT_PERFORMED without a record; a record on PENDING, DECLINED, CANCELLED or legacy assignments; a record
before the effective start; NO_SHOW / EXCUSED_ABSENCE on IN_PROGRESS work (the manager first corrects the progress
with a reason). FULL / PARTIAL recorded on TODO or IN_PROGRESS work closes it as DONE.

### 20.8 Employee self-reporting (approved)

Employees may report their own actual work for their own ACCEPTED scheduled assignments after the effective start:
actual start and end, breaks, actual travel where applicable, working time and an optional operational comment.

```
(no report) --submit--> SUBMITTED --approve----------> APPROVED   -> AttendanceRecord (source EMPLOYEE_REPORT_APPROVED)
                         |  \--correct (reason)------> CORRECTED  -> AttendanceRecord with the manager's values
                         |                                            (source EMPLOYEE_REPORT_CORRECTED; report kept unchanged)
                         |--return (reason code)---> RETURNED --employee submits v+1--> SUPERSEDED
                         |                                            (keeps reviewer, reason, comment; v+1 is SUBMITTED)
                         \--employee resubmits before review--> SUPERSEDED (v+1 is SUBMITTED)
manager may at any time: record attendance independently (source MANAGER_RECORDED), including NO_SHOW / EXCUSED_ABSENCE
```

- Employee-reported values are **never** automatically manager-confirmed; only an `AttendanceRecord` is confirmed.
- The original submission is preserved; a manager correction changes the record, never the report.
- After a record exists, new employee reports are refused; disagreements go to the manager, whose corrections
  follow §20.6.
- Employees submit and view only their own reports (`own` scope, server-side); managers review according to
  centralized RBAC. New permissions (e.g. `work_report.submit_own`, `attendance.manage`) need approval in Phase 4.

### 20.9 Future integration points

`isValidCombination`, `canTransitionProgress` (NOT_PERFORMED terminal; attendance correction as a separate policy
function), `isDeactivationBlocker` (unchanged rule), staffing coverage (NOT_PERFORMED not counted for ongoing or
past shifts), workload (NOT_PERFORMED keeps counting as planned history like DONE), the combination CHECK
constraint, RBAC rules and audit action names.

### 20.10 As implemented (2026-12-13)

**Code.** Rules and figures `scheduling/attendance.ts`; input `attendance-validation.ts`; writes
`attendance-service.ts`; reads `attendance-views.ts`, `performance-service.ts`. Routes and permissions:
`ROLES_AND_PERMISSIONS.md`. The existing `work_completion.*` permissions are used; no new one.

**Schema.** As migrations 004 and 005. Additions to §20.2: `WorkReport.returnComment`,
`Assignment.withdrawal` (NULL = not declined, or declined before the column existed).

**Transactions.** `Shift` → the `User` rows of actor and assignee (one statement) → the `Assignment` row. The
attendance rows take no lock of their own: every writer of them holds that assignment row first (replaces the
`AttendanceRecord FOR UPDATE` of §20.2 and §20.6). Submitting locks the shift `SHARE`; reviewing, recording and
correcting lock it `NO KEY UPDATE`, because they can free or reclaim a place.

**`NOT_PERFORMED`.** Frees the headcount place, duty coverage, the Team Lead slot and deactivation blocking. The
row, its lead flag, its planned time and its history stay; planned workload still counts it. The same employee
cannot be added to the shift again. It is not cancelled, reassigned, rescheduled or used as transport cover.
Shift cancellation leaves it untouched.

**Correcting `NOT_PERFORMED` back to `DONE`.** If the row carries the Team Lead flag, the request must confirm it
and name the lead the manager saw (`expectedLeadAssignmentId`, null for nobody); a different situation is
refused. With another lead appointed, only the corrected row loses the flag. A full shift needs
`confirmOverHeadcount`. No other assignment is ever changed.

**Pending reports.** While a report awaits review, cancellation, reassignment, shift cancellation and independent
recording are refused (`REPORT_PENDING_REVIEW`).

**Actual travel.** Stored as travelled. A travel leg is left out of a person's hours only where it overlaps their
own **confirmed** transport attendance. A planned cover removes nothing from actual time.

**Figures.** Computed on each request. No record is "not recorded", never zero; a confirmed absence is zero.
Counts use assignments whose planned start is in the period and are shown with their base. A record crossing the
period edge is split in proportion and marked approximate. No score, rank, pay or disciplinary meaning. Team
decline reasons appear only as totals when at least three different people declined.

**Limitations.**

- Attendance needs an accepted assignment, and work that has ended can no longer be answered. Work nobody recorded
  an answer for before its end cannot get attendance.
- Declines made before `withdrawal` existed are shown as "declined or withdrawn (older records)".
- Append-only history is enforced by the service, not by a database trigger.
- A record cannot be removed again; mistakes are corrected to another outcome.
- Breaks have no timestamps, hence the proportional split above.

**Verification (2026-12-13).** Local `package` run, 20 rounds: all offline suites, type check, lint, build and
every database, HTTP and concurrency suite passed (attendance: 93/93, 13 races). Browser tests 46/46. Personal
database, `integration` run of attendance, scheduled-assignments, responses, staffing and deactivation at 6 rounds:
271/271; row contents of all twelve tables identical before and after; schema 235/235, security 138/138. The full
remote 20-round run is still required before the final Pull Request.

## 21. Stage 1 review findings (all corrected)

A focused review after Stage 1 found the following. **All five are corrected** (approved) and covered by
regression tests in `scripts/verify-workload.mjs` (rule tags `R1-*` … `R5-*`).

| # | Correction made |
|---|---|
| R1 | Only `travel leg ∩ TRANSPORT interval` is removed; the rest of the leg counts; a non-overlapping or ineligible link removes nothing and is reported; same rule in workload and (pairwise) in conflicts; response-status allocation defined (§9.3). The wrong 5 h test now expects 6 h. |
| R2 | Links only from scheduled non-TRANSPORT assignments with travel to eligible TRANSPORT assignments of the same employee; self, circular, TRANSPORT→TRANSPORT, wrong-kind, cross-employee and missing targets are detected and reported (`TRAVEL_COVER_INVALID`); DB/service enforcement planned (§4.3). |
| R3 | `assertBusinessDate` at the start of every exported date helper; `daysInMonth` and `periodContaining` validate input; periods outside the supported range are rejected (§11). |
| R4 | Required `assigneeActive` input in both policies; `ASSIGNEE_INACTIVE` for any acceptance and any employee action; managers can still resolve (§6.3). |
| R5 | `assertAssignmentFacts` rejects unknown complexity (and other enum values) with `AssignmentFactsError` `INVALID_COMPLEXITY`; null stays `UNSPECIFIED`. |

Original findings, for the record:

| # | Severity | Finding | Proposed correction |
|---|---|---|---|
| R1 | High | An explicit travel-cover link removes the **whole** travel side even when the TRANSPORT assignment covers only part of it, or does not overlap it at all (probe: 2 h travel with a 1 h van gives 5 h instead of 6 h; a van on another day removes all travel). Violates "cover only the overlapping interval / do not remove unrelated transport". The existing test encoded the wrong expectation. | Remove only `travel ∩ transport.operational` (`subtract`); a link without overlap has no effect and raises a `TRAVEL_COVER_MISMATCH`-style warning in the service; update the test to 6 h and add partial/non-overlapping cases. |
| R2 | Medium | Cover links are accepted from TRANSPORT assignments to other TRANSPORT assignments, so circular links (A↔B) are possible. | Only non-TRANSPORT assignments may carry cover links (pure rule + future CHECK/service rule); same-employee ownership enforced in the service (the pure code already ignores ids outside the employee's own list). |
| R3 | Low | `businessWeekPeriod`, `businessMonthPeriod`, `recommendationWindow`, `addBusinessDays` and `businessDayOfWeek` silently normalise an invalid `BusinessDate` object (e.g. 2026-02-30 → 2026-03-02). String parsers and `businessDayPeriod` already reject it. | Validate the `BusinessDate` (and the supported range) at the start of every exported function that accepts one; add tests. |
| R4 | Low | `canTransitionResponse` has no input for "assignee active", although an inactive assignee is a documented hard error (relevant to manager-recorded responses). | Add an `assigneeActive` policy input; deny with `ASSIGNEE_INACTIVE`. |
| R5 | Nit | `computeEmployeeWorkload` would throw on an unknown complexity string (data is enum-constrained, so not reachable from the DB). | Map unknown values to `UNSPECIFIED` or reject explicitly. |

Reviewed without defects: terminal-state protection, reconfirmation, late acceptance, late withdrawal,
manager-recorded responses, manager direct completion, deactivation blockers, legacy compatibility, invariants of
confirmed/tentative metrics (also under R1, since both buckets use the same segments), supported date boundaries
and numeric limits.

**Overrides.** Facts per warning type cover all relevant factors (§7.3). Observation: `LONG_DURATION` is produced
per assignment (individual offsets and travel can make one assignment long) while the shift keeps its own
interval-bound acknowledgement; both stay valid only for the exact interval.

### 21.1 Override revocation (approved design direction, NOT implemented)

Append-only overrides cannot be withdrawn while the warning facts are unchanged, so a separate append-only record
is approved for a later stage:

```prisma
model SchedulingOverrideRevocation {
  id          String   @id @default(cuid())
  overrideId  String   @unique          // at most one revocation per override; the override row is never edited
  revokedById String
  reason      String                     // required, non-blank (CHECK), internal like the override reason
  createdAt   DateTime @default(now())
}
model AcceptanceOverrideUse {            // insert-only: which overrides an acceptance relied on
  assignmentId String
  overrideId   String
  acceptedAt   DateTime @db.Timestamptz(3)
  @@id([assignmentId, overrideId])
}
```

- **Who:** managers with the same permission that creates overrides (`schedule.manage`), server-side.
- **Recorded:** actor, timestamp and mandatory reason; `AuditEvent` `scheduling_override.revoke` (ids and codes
  only) in the same transaction.
- **Effect on later acceptance:** `evaluateOverrides` ignores revoked overrides, so the warning is uncovered again
  and an acceptance attempt is refused until a new manager decision exists.
- **Existing acceptances are never undone.** Accepted assignments whose `AcceptanceOverrideUse` references a
  revoked override are flagged "accepted under a revoked acknowledgement — review" in the manager views; the
  manager decides (keep, cancel with reason, reassign or record a new override).
- **Locks:** revocation takes the assignee's User lock (`FOR NO KEY UPDATE`) like acceptance, so a revocation and
  a concurrent acceptance are serialized.

## 22. Open items and risks

- Phase 4 implementation of the approved attendance design (§20) and override revocation (§21.1).
- Pending-transport warning for accepted assignments (§9.3) — future UI work.
- Event module owner, timeline and contract confirmation (D1).
- N6 team-wide tooling remains open; option A is approved only for the personal dev database; verification that
  teammates' `db push` never drops the manual constraints (needs a disposable database, §23.9).
- Stage 2C gate: closed on 2026-12-12 (client tools, verified backup with local restore test, approval); see §23.12.
- Applying the migration to the shared team database needs its own plan and team agreement (not part of Stage 2).
- Stage 3 legacy compatibility gate before any scheduled or CANCELLED row can be written (§23.6).
- Lock order is a reviewed design candidate; it must be proven by the Stage 3 concurrency tests.
- Complexity definitions and the 14-day window should be validated with managers after first use.
- Workload is planned time only; communicating that it is not a performance measure is part of the UI work.

## 23. Stage 2 — database and security (completed; applied to the personal dev database only)

### 23.1 Approved decisions M1–M10 and how they are implemented

| # | Decision | Implementation |
|---|---|---|
| M1 | Keep `ON DELETE RESTRICT` for unavailability referenced by overrides; historical evidence of a manager decision is preserved. Future *logical withdrawal* (`withdrawnAt`, `withdrawnById`) is deferred. | FK `SchedulingOverride_relatedUnavailabilityId_fkey` RESTRICT/RESTRICT; write test "referenced unavailability cannot be deleted". Future: two nullable columns + CHECK `(withdrawnAt IS NULL) = (withdrawnById IS NULL)`; withdrawn rows stop affecting availability/conflicts but stay visible in history and keep satisfying the FK. No withdrawal field, API or UI exists now. |
| M2 | Least privilege: RLS on the 4 new tables; revoke everything from `anon`, `authenticated`, `PUBLIC`; revoke unnecessary `service_role` privileges; existing tables and default privileges untouched; no permissive policies; no FORCE RLS without assessment. | Code search: the application never uses `service_role`, a Supabase client or `SUPABASE_*` keys — only Prisma as `postgres`. So 002 runs `REVOKE ALL … FROM anon, authenticated, service_role, PUBLIC` (removes the inherited `Dxtm` = TRUNCATE, REFERENCES, TRIGGER, MAINTAIN). Postconditions check *effective* privileges (`has_table_privilege`, `has_any_column_privilege`, incl. inherited and PUBLIC) for every privilege including MAINTAIN on PG17. FORCE RLS not enabled: `postgres` owns the tables and has BYPASSRLS, so FORCE would not restrict it and the existing tables do not use it; RLS does not restrict roles with BYPASSRLS (`postgres`, `service_role`) — privileges do. |
| M3 | Only `Shift(startsAt)`. | `Shift_startsAt_idx`; no `(status, startsAt)`. |
| M4 | Business instants `timestamptz(3)`; technical `createdAt`/`updatedAt` stay `timestamp(3)` like the existing tables; Asia/Tashkent business zone; `dueAt` unchanged. | See §23.8. |
| M5 | Extra constraints: supported date range, response actor, non-blank shift title, 500-character reason/comment limits, lifecycle combinations, legacy compatibility, transport, staffing, cancellation. | §23.5. The 500 limit applies to `declineComment`, `Assignment.cancelReason`, `Shift.cancelReason` and `SchedulingOverride.reason` (= Stage 1 `REASON_MAX_LENGTH`). No other length limits were approved, so none were invented. |
| M6 | Versioned reviewed SQL; future execution with `prisma db execute` behind the target guard; personal dev DB only; separate approval. | `scripts/db-scheduling-run.mjs` (guard, allowlist, SHA-256, rebuilt environment, redaction). Executed in Stage 2C (§23.12). |
| M7 | Free Plan, no scheduled backups → manual logical backup before Stage 2C. | `scripts/db-scheduling-backup.mjs` + runbook §4. Backup created and verified before Stage 2C; restore tested on an isolated local PostgreSQL 17.12 (§23.12). |
| M8 | `ON UPDATE RESTRICT` on the new relationships; existing FKs unchanged. | All 17 new FKs RESTRICT/RESTRICT (required for the composite FKs: CASCADE would rewrite the referencing row's `assigneeId`). Existing `Assignment_assigneeId_fkey` / `_createdById_fkey` keep `ON UPDATE CASCADE`; 002 verifies that every existing constraint definition is unchanged. |
| M9 | Team warning; no `db push` on a database with these objects until verified. | `docs/operations/SCHEDULING_DB_PUSH_WARNING.md` (draft, not sent); runbook §9; header of `schema.prisma`. |
| M10 | Enum addition in its own committed transaction; everything else in one atomic transaction whose postconditions abort it. | `001` / `002`; RLS and revokes run immediately after `CREATE TABLE`, postconditions last, then `COMMIT`. |

### 23.2 Files

| File | Role | Executed (2B offline; 2C/2D see §23.12) |
|---|---|---|
| `prisma/schema.prisma` | approved Stage 2 schema (Prisma-managed part) | validate/format/generate; client generated in 2D |
| `prisma/sql/scheduling/001_…`, `002_…`, `003_…`, `rollback/002_…`, `README.md` | reviewed migrations | 001–003 applied in 2C (personal DB); rollback rehearsed locally only |
| `scripts/lib/scheduling-db-inventory.mjs` | single list of expected objects | used offline |
| `scripts/lib/db-target-guard.mjs` | fail-closed target guard | tested offline |
| `scripts/db-scheduling-run.mjs` | guarded runner for the SQL files | dry run / refusals only, synthetic env |
| `scripts/db-scheduling-backup.mjs` | guarded `pg_dump` + archive verification | helpers tested offline |
| `scripts/verify-db-target-guard.mjs` | offline guard tests | yes |
| `scripts/verify-scheduling-sql.mjs` | offline diff/inventory/static-safety checks | yes |
| `scripts/verify-assignment-summary.mjs` | offline regression of the legacy summary | yes |
| `scripts/verify-db-scheduling.mjs` | read-only database verification (+ `--baseline`) | 2C/2D: 190/190 |
| `scripts/verify-db-scheduling-integrity.mjs` | controlled, rolled-back write tests (`--allow-writes`) | 2D: 86/86 |
| `scripts/verify-db-security.mjs` | Data API role denial, RLS and ACL checks, extended to all 9 tables in 2D | 2D: 102/102 |
| `scripts/local-pg-test.mjs`, `scripts/lib/local-test-target.mjs` | restore test and migration rehearsal on an isolated local PostgreSQL 17 (127.0.0.1:54329 only) | before 2C |
| `src/lib/assignments/service.ts` | approved compatibility guard in `getAssignmentSummary` | — |
| `docs/operations/SCHEDULING_DATABASE_RUNBOOK.md`, `SCHEDULING_DB_PUSH_WARNING.md` | operations, team draft | — |

### 23.3 Final schema inventory

- **Enums:** `AssignmentStatus` + `CANCELLED`; new `AssignmentResponse`, `ResponseSource`, `DeclineReason`,
  `ShiftKind`, `ShiftStatus`, `Complexity`, `TimingMode`, `SchedulingWarning`, `UnavailabilityReason`
  (labels identical to the Stage 1 literals in `src/lib/scheduling/types.ts`; checked offline against the
  generated Prisma enums).
- **New tables:** `Shift` (22 columns), `ShiftRequirement` (4), `SchedulingOverride` (9, append-only),
  `EmployeeUnavailability` (9). Field list with types, nullability and defaults:
  `scripts/lib/scheduling-db-inventory.mjs` (also asserted by `003` and `verify-db-scheduling.mjs`).
- **Assignment:** 25 additive columns, all nullable or with a constant default (§3), plus
  `UNIQUE (id, assigneeId)` as the composite-FK target. No column is removed or changed.
- **User:** eight Prisma back-relation fields only; **no physical change** to the `User` table.
- **Not included (deferred):** `Event`/`eventId`, attendance models, `NOT_PERFORMED`,
  `SchedulingOverrideRevocation`, `AcceptanceOverrideUse`, unavailability withdrawal fields, performance
  indicators, notifications.

### 23.4 Prisma-managed versus manually managed objects

| Object | Managed by | Note |
|---|---|---|
| Enums, tables, columns, PKs, FKs (incl. RESTRICT actions), ordinary and plain unique indexes | `schema.prisma` **and** 002 (verbatim offline diff) | `verify:scheduling-sql` proves 002 = diff |
| 26 CHECK constraints | **SQL only** (002) | Prisma does not model CHECKs |
| `Assignment_active_shift_assignee`, `Assignment_active_team_lead` (partial unique) | **SQL only** | Prisma 6.19 cannot model partial indexes; a `db push` may try to drop them |
| RLS on the 4 new tables, privilege revocations | **SQL only** | invisible to Prisma |
| Session settings (`lock_timeout`, …) | per migration | not persistent |

### 23.5 Constraint and index matrix

Expected PostgreSQL behaviour on violation: the INSERT/UPDATE is rejected — SQLSTATE `23514` (CHECK), `23505`
(unique / partial unique), `23503` (foreign key). Existing rows: every existing assignment satisfies every
constraint with the column defaults (legacy, `NOT_REQUIRED`, no times, travel 0), so adding the constraints
cannot fail on them; 002 also asserts it (postcondition 3.7) and validates every constraint (`convalidated`).
**NULL handling:** a CHECK passes on NULL, so each rule is written with `IS [NOT] NULL`, `IS [NOT] DISTINCT
FROM`, equality of `IS NULL` tests or `x IS NOT NULL AND x ~ '[^[:space:]]'`; numeric/boolean columns used in
the rules are NOT NULL. Prisma represents none of the CHECKs or partial indexes. Exact SQL: `002`.

| Name | Protects | ✔ valid / ✘ invalid example | Stage 3 service also needed |
|---|---|---|---|
| `Assignment_schedule_kind_chk` | legacy ⇔ no planned times; scheduled ⇔ both | ✔ legacy all NULL · ✘ shift without `plannedEndAt` | planned = shift ± offsets |
| `Assignment_planned_interval_chk` | end > start; **effective** interval (travel included) inside 2000-01-01 … 2100-01-01 (+05) | ✔ start 00:30 + 30 min travel on 2000-01-01 · ✘ start 00:10 + 30 min travel | — |
| `Assignment_legacy_fields_chk` | legacy rows carry no scheduling data (INHERIT, offsets 0, travel 0, no links, no duty, not lead, no late flags, no replacement) | ✔ legacy defaults · ✘ legacy with travel or Team Lead | — |
| `Assignment_timing_chk` | offsets only in OFFSET mode; ±43 200 min technical limit | ✔ OFFSET −60 · ✘ INHERIT with offset | relative offsets vs shift |
| `Assignment_travel_chk` | 0 … 43 200 minutes per side (> 1 440 is only a warning) | ✔ 1 441 · ✘ −1 | — |
| `Assignment_lifecycle_chk` | §5 combinations | ✔ PENDING+TODO, ACCEPTED+DONE · ✘ PENDING+IN_PROGRESS, legacy+ACCEPTED | transitions (§6) |
| `Assignment_response_meta_chk` | response time/source/actor all set exactly for ACCEPTED/DECLINED | ✘ ACCEPTED without `respondedAt` | responder is a manager for on-behalf |
| `Assignment_response_actor_chk` | EMPLOYEE response by the assignee; on-behalf not by the assignee | ✘ EMPLOYEE by another user | — |
| `Assignment_decline_chk` | reason code exactly when DECLINED; comment only with a code; non-blank comment for OTHER; ≤ 500 | ✔ ILLNESS, no comment · ✘ OTHER with NULL or blank comment | — |
| `Assignment_flags_chk` | late withdrawal only on DECLINED; late acceptance only on ACCEPTED (or a cancelled row) | ✘ lateWithdrawal on ACCEPTED | late timing rules |
| `Assignment_cancellation_chk` | `cancelledAt`/`cancelledById`/`cancelReason` exactly when CANCELLED; non-blank ≤ 500 | ✘ CANCELLED with NULL reason, reason on a TODO row | DONE never cancelled; terminal |
| `Assignment_cover_links_chk` | no self-link; link only on a side with travel (R2) | ✘ link to itself; link with 0 travel | source not TRANSPORT, target TRANSPORT, eligible, overlapping |
| `Assignment_replaces_chk` | no self-replacement | ✘ `replacesAssignmentId = id` | longer cycles, same shift, old row closed |
| `Assignment_version_chk`, `Shift_version_chk` | counters ≥ 0 | | optimistic concurrency |
| `Shift_interval_chk` | end > start; inside the supported range | ✘ end = start | > 24 h acknowledgement (warning) |
| `Shift_title_chk` | non-blank title | ✘ `'  '` | — |
| `Shift_headcount_chk` | headcount NULL or > 0 | ✘ 0 | headcount ≥ Σ requirement quantities |
| `Shift_cancellation_chk` | cancellation metadata exactly when CANCELLED | ✘ CANCELLED without reason | open assignments cancelled in the same transaction |
| `Shift_long_duration_ack_chk` | acknowledgement all five fields or none, non-blank reason, valid interval | ✘ reason without interval | ack matches current interval |
| `ShiftRequirement_quantity_chk` / `_code_chk` | quantity > 0; code format `^[A-Z][A-Z_]{0,63}$` | ✘ 0; `sound` | code in the specialization catalogue |
| `SchedulingOverride_text_chk` | non-blank reason ≤ 500; non-blank facts | ✘ blank reason | facts computed by the pure core |
| `SchedulingOverride_related_chk` | related assignment exactly for OVERLAP / TRAVEL_DUPLICATES_TRANSPORT; unavailability exactly for UNAVAILABLE; never TRAVEL_COVER_INVALID; related ≠ subject | ✘ OVERLAP without related row | validity (stale facts) |
| `EmployeeUnavailability_interval_chk` / `_note_chk` | end > start inside the range; note NULL or non-blank | ✘ blank note | overlap with accepted work → warning |
| `Assignment_active_shift_assignee` (partial unique) | one active row per employee and shift; **DONE+ACCEPTED included**, DECLINED and CANCELLED excluded (history) | ✔ new invitation after DECLINED · ✘ second PENDING | `P2002` → 409 |
| `Assignment_active_team_lead` (partial unique) | at most one active lead per shift (completed lead keeps the slot) | ✘ two PENDING/ACCEPTED leads | lead change clears old first |
| Composite FK `travel*CoveredById, assigneeId` | cover target belongs to the same employee; target `(id, assigneeId)` cannot change while referenced (RESTRICT) | ✘ link to another employee's transport | `assigneeId` immutable |
| Composite FK `shiftId, dutySpecialization` | duty is a requirement of the same shift | ✘ duty not required on the shift | one duty per assignment |

Staffing note: one assignment fills at most one duty, so a multi-skilled employee is never counted for two
positions; total headcount versus the sum of requirements is a Stage 3 rule.

### 23.6 Legacy compatibility and the mandatory Stage 3 gate

- Existing rows stay readable and writable: the existing services write only existing columns; defaults make
  every row a valid legacy assignment; no backfill is needed or performed.
- `CANCELLED` exists in the Prisma enum but **not** in the legacy `assignmentStatuses` (TODO, IN_PROGRESS,
  DONE), so the existing API, validation and UI cannot select or move to it. The only production change in
  Stage 2B is the approved guard in `getAssignmentSummary`: CANCELLED rows are excluded from the legacy
  summary counts and total (cancellation history stays in the database; future reporting may show it
  separately). Covered by `npm run verify:assignment-summary` (13 checks).
- **Deployment rule:** a Prisma Client generated from this schema selects the new `Assignment` columns; it
  must not run against a database without migration 002 (assignment pages would fail).

**Mandatory Stage 3 compatibility gate — must be implemented and tested before any service can create a
scheduled or CANCELLED assignment:**

1. Legacy mutation endpoints (`PATCH /api/assignments/[id]`, legacy create) explicitly reject scheduled
   assignments (`shiftId` not NULL) and CANCELLED assignments, with a structured 409/422.
2. Legacy transition logic never reopens or modifies cancelled or scheduled assignments
   (`WORKER_TRANSITIONS` and the manager reopen path assume the three legacy values).
3. Existing manager and worker list views handle or exclude scheduled and cancelled rows safely (their label
   maps have no entry for CANCELLED).
4. Legacy summary semantics stay distinguishable from future scheduling and history reporting.
5. Existing permissions and ownership checks remain enforced on every path.

**Stage 3.0 status: implemented and verified on the personal dev database (2026-12-12). Results are in §23.13.**

| Item | Implementation |
|---|---|
| 1, 2 | `updateAssignmentStatus` first locks the assignee's and the acting user's User rows in one statement (`ORDER BY id FOR SHARE`). It then re-checks the actor's active status and role, and locks the assignment (`FOR UPDATE`). The actor lock prevents a deadlock with deactivation (40P01), because the audit INSERT's foreign key would otherwise lock the actor late and out of order. The update then rejects scheduled rows (409 `USE_SCHEDULED_ENDPOINT`) and cancelled rows (409 `ASSIGNMENT_CANCELLED`). It routes legacy transitions through `canTransitionProgress`, using the assignee's activity read under the lock, which adds N4 (409 `ASSIGNEE_INACTIVE`). The legacy create and PATCH bodies reject all 25 scheduling columns (`SCHEDULING_FIELDS`). |
| 3 | `listAssignments` returns legacy rows only (`shiftId IS NULL`, U1). Both list components label CANCELLED and show it read-only, without a status control. |
| 4 | `getAssignmentSummary` counts legacy rows only (`shiftId IS NULL`, CANCELLED excluded). |
| 5 | The ownership check runs before any scheduling-specific answer. Audit is unchanged and stays in the same transaction. |

Coverage: `npm run verify:legacy-gate` (offline). The HTTP checks and the targeted concurrency checks are in
`verify:assignments -- --url` (dev database), and all of them passed.

### 23.7 Security notes

- New tables: RLS on, no policies, owner `postgres`, no privilege for `anon`, `authenticated`,
  `service_role` or `PUBLIC` (table and column level), verified inside the migration transaction.
- Authorization stays server-side (centralized RBAC, `src/lib/auth/permissions.ts`); sensitive columns
  (`Shift.notes`, override `reason`, unavailability `reason`/`note`, `EmployeeProfile.phone` / `managerNotes`,
  `User.telegramId`) are reachable only through the server.
- **Pre-existing, reported separately (not changed, needs team approval):** `service_role` holds TRUNCATE,
  REFERENCES, TRIGGER and MAINTAIN on the five existing tables (from the `postgres` default ACL in `public`);
  the `supabase_admin` default ACL in `public` grants `anon`/`authenticated` everything on objects it creates
  (irrelevant while migrations run as `postgres`, which every file checks).

### 23.8 Timestamps (M4)

New business instants (`startsAt`, `endsAt`, `plannedStartAt`, `plannedEndAt`, `respondedAt`, `cancelledAt`,
acknowledgement times) are `timestamptz(3)`: absolute instants, independent of the session time zone.
Technical `createdAt`/`updatedAt` are `timestamp(3) without time zone`, like all existing tables: Prisma writes
`DateTime` values as UTC; the database default `CURRENT_TIMESTAMP` is converted using the **session
TimeZone**, which is UTC on the server (verified in Stage 2A; checked again by `003` and the read-only
verifier). Migrations set `TimeZone = 'UTC'` locally; the range CHECKs use literals with an explicit `+05`
offset and do not depend on it. Business-time interpretation (Asia/Tashkent) stays in the pure core
(§11). Existing columns and `dueAt` are not converted.

### 23.9 Verification matrix

| Check | Command | Final status (2026-12-12) |
|---|---|---|
| Schema validity / formatting | `npx prisma validate`, `npx prisma format --check` | executed in 2B (dummy URLs) |
| Client generation | `npx prisma generate` | executed (2B offline; 2D) |
| SQL = offline diff, inventory, static safety, scope | `npm run verify:scheduling-sql` | 218/218 |
| Target guard (Supabase + local), runner refusals, backup helpers | `npm run verify:db-target-guard` | 73/73 (synthetic URLs) |
| Legacy summary regression | `npm run verify:assignment-summary` | 13/13 |
| Workload core + existing offline suites | `verify:workload`, `verify:permissions`, `verify:assignments`, `verify:employees`, `verify:dev-auth` | 402 + 215 + 68 + 172 + 41, all passed |
| Local HTTP regression (dev database, `dev:local`) | `verify:dev-auth`, `verify:employees`, `verify:assignments` with `--url` | 60 + 245 + 218, all passed |
| tsc, lint, build | `tsc --noEmit`, `npm run lint`, `npm run build` | passed |
| Pre-migration baseline (read-only) | `verify-db-scheduling.mjs --baseline` | 10/10 (2C) |
| Post-migration schema/security (read-only) | `003_verify_scheduling.sql`, `verify-db-scheduling.mjs` | SUCCESS; 190/190 (2C and 2D) |
| Constraint write tests incl. NULL traps, staffing, transport, M1, M8 | `verify-db-scheduling-integrity.mjs --allow-writes` | 86/86, all rolled back (2D) |
| `db:verify-security` extension to the 4 new tables | `scripts/verify-db-security.mjs` | 102/102 (2D) |
| `db push` preservation | read-only datasource diff (personal DB); execution test on a disposable local DB | diff empty (2D); local push test kept all manual objects |
| Restore test and migration rehearsal | `scripts/local-pg-test.mjs` (isolated local PostgreSQL 17.12) | restore 70/70; 001–003, repeat-run refusals, rollback, lock timeout passed |
| HTTP integration of scheduling endpoints, concurrency | Stage 3 | deferred |

### 23.10 Stage 3 transactional dependencies (additions to §15)

- **Immutability after insert:** `assigneeId`, `shiftId`, `replacesAssignmentId`; cover-link changes go through
  a dedicated operation. With Prisma, clear a cover link by setting the scalar
  (`travelBeforeCoveredById: null`), never via relation `disconnect` (the composite relation shares
  `assigneeId`).
- **Shift creation/cancellation:** lock `Shift`; cancellation cancels open assignments (reason, actor, time)
  in the same transaction; requirements and headcount validated together.
- **Assignment creation / multi-create:** lock shift, then assignee `User` rows `FOR NO KEY UPDATE` in id
  order; re-read `isActive` and role inside the transaction (R4); duplicate/lead races end in `P2002` → 409.
- **Accept / decline / on-behalf:** shift `FOR SHARE`, assignee `NO KEY UPDATE`, row `FOR UPDATE`; re-check
  activity, override validity (facts recomputed under the lock), timing (late flags).
- **Reassignment:** old row closed and new row inserted in one transaction; reject cycles by walking
  `replacesAssignmentId` (bounded), require the same shift.
- **Deactivation:** blocker re-check inside the transaction under `User FOR UPDATE` (§10).
- **Transport coverage:** on link write and on every shift-kind change of either side: source not TRANSPORT,
  target TRANSPORT, same employee, eligible, overlapping; cancellation/decline of the target only makes the
  link inactive (counted again, `TRAVEL_COVER_INVALID`).
- **Override validity, staffing coverage, unavailability changes:** recomputed under the employee scheduling
  lock; overrides append-only.
- The lock order of §15 remains a **candidate, not proven deadlock-free**.

Concurrency test inventory (Stage 3, dev database only): concurrent assignment creation; duplicate staffing
attempts (two managers, same worker); concurrent Team Lead assignment; deactivation vs creation; deactivation
vs acceptance; shift reschedule vs acceptance; shift cancellation vs acceptance; concurrent cover-link changes;
shift-kind change vs existing cover links; unavailability creation vs acceptance; override creation vs
changing conflict facts; reassignment vs status updates; old `PATCH` vs new respond endpoint (plus the §15
list). Each must end without deadlock or `P2024`, with one winner and a structured 409 for the loser.

### 23.11 Deferred (unchanged scope)

Phase 4 attendance and actual hours (§20), unavailability logical withdrawal (M1), override revocation
(§21.1), Event integration (§17), performance indicators, Telegram notifications.

### 23.12 Stage 2C/2D results and limitations

**Backup and restore (before 2C).** Custom-format `pg_dump` of schema `public`: 38,453 bytes, SHA-256
`b0b3f996930d9b8b1462bd92f6dbe84e1fa4d4f75ab8426d97370d941d78a2c3`, stored outside the repository. Restored into
an isolated local PostgreSQL 17.12 (127.0.0.1:54329, never Supabase): 70/70 checks — rows, enums, 5 primary
keys, 5 foreign keys, 14 indexes, RLS, ACLs, default privileges, empty Prisma diff against the pre-Stage-2
schema, and a byte-identical data round trip.

**Local migration rehearsal.** 001–003 as non-superuser `postgres`: SUCCESS; 190/190; 86/86 write tests;
001/002 repeat runs refused; compensation restored the pre-migration catalog except `CANCELLED`; 002 aborted
after the 5 s lock timeout without committing and succeeded on retry; `db push` (unchanged schema and one
harmless change) kept all 26 CHECK constraints, both partial unique indexes and RLS.

**Stage 2C (personal DB, 2026-12-12 06:06–06:07 UTC).** Applied files (SHA-256): `001` `3082212530d5e4b6563ba8a788b8f6f000213f8cad1a5f82ecc52bae7151ef81`,
`002` `6a2a790483cd94b36d7943fdee7bd55395d726187c0daccd72c9741ca57ac83f`, `003` `73f7f9c4b64a57ef83d353c0fbfda090e24fef39c4078fa1eac051976692f348`
— identical to the locally tested versions; all SUCCESS. Row counts unchanged (User 22, EmployeeProfile 22,
AuthSession 1, AuditEvent 622, Assignment 0); no data-changing statement on existing tables.

**Stage 2D (personal DB).** 2,103 passed checks, 0 failures: integrity 86, security 102, read-only schema
190, offline suites 1,202, local HTTP suites 523. Read-only `migrate diff` empty before and after the HTTP
tests. No synthetic rows remain; User, EmployeeProfile, Assignment and AuthSession are content-identical to
before the tests (excluding `updatedAt`). Expected history: the HTTP suites added 126 `AuditEvent` rows
(kept by design); their 13 test sessions were removed.

**Fixes made during verification (test harness only, no SQL or production change).** Prisma reports a unique
violation without the constraint name, so the integrity tests re-raise it with the name; PostgreSQL evaluates
CHECK constraints in name order, so two cases that violate two CHECKs accept either name.

**Limitations.**
- The shared team database and production are not migrated; a client generated from this branch's schema
  fails there. Migrating them needs a separate plan.
- An empty diff proves only today's schema; the rule "no `prisma db push` against a migrated database"
  stays until tooling (N6) is decided.
- `CANCELLED` cannot be removed (enum values are permanent). The backup is a `public`-schema logical dump,
  not a full Supabase project backup; the local restore used owners and ACLs, so a Supabase restore with
  `--no-owner` is not exercised.
- The local instance approximates Supabase (no Supabase schemas, extensions, event triggers or pooler;
  `postgres` role attributes assumed).
- Rules that need the Stage 3 service (cover-target shift kind, reassignment cycles, headcount sums) and
  concurrency are not covered by database tests. The legacy compatibility gate (§23.6) is required before
  Stage 3 writes scheduled or `CANCELLED` rows.

### 23.13 Stage 3.0 results: legacy compatibility gate (personal dev database, 2026-12-12)

**Scope.** The §23.6 gate items 1–5, N4, and U1 for the legacy views. Only the legacy paths changed: no new
endpoint, no new screen, no schema change.

**Deadlock found and fixed.**
- **First database run:** the new reopen-versus-deactivation race failed in 4 of 5 rounds with HTTP 500
  (PostgreSQL `40P01`).
- **Cause:** see §15, "Implicit foreign-key locks". The legacy PATCH locked the assignee only. Its audit INSERT
  then took `FOR KEY SHARE` on the acting manager after the assignment lock, while the concurrent deactivation
  held all active managers `FOR UPDATE` and waited for the assignee.
- **Fix:** the assignee and the actor are locked in one `ORDER BY id FOR SHARE` statement before the
  assignment, and the actor's active status and role are re-checked under that lock (403 otherwise).
- **Not used:** automatic retries.

**Lock-order requirements now enforced for the legacy PATCH:**
1. discover the assignee without a lock;
2. check ownership;
3. lock `User` rows (assignee + actor, ascending id, one statement, `FOR SHARE`);
4. lock the `Assignment` (`FOR UPDATE`);
5. revalidate (row present, assignee unchanged, actor active, same role), then apply the gate and the
   lifecycle policy;
6. UPDATE the status only, then write the audit in the same transaction.

**Final verification (after the fix):**

| Check | Result |
|---|---|
| Offline suites | 1,343/1,343 (legacy-gate 135, assignments 74, summary 13, employees 172, permissions 215, workload 402, dev-auth 41, scheduling-sql 218, target guard 73) |
| `tsc`, lint, production build (dummy database URLs, no connection attempt) | pass |
| HTTP: `verify:assignments` / `verify:employees` / `verify:dev-auth` | 292/292, 245/245, 60/60 |
| Read-only schema verification / security verification | 190/190, 102/102 |
| Reopen-versus-deactivation race, 20 rounds with alternating head start | 20/20 overlapping; 10 reopen-first (200 then 200), 10 deactivation-first (200, then reopen 409 `ASSIGNEE_INACTIVE`); 0 deadlocks; 0 HTTP 5xx; one reopen audit per successful reopen |
| Parallel legacy PATCHes on a scheduled row / on a cancelled row | 5/5 and 5/5 → 409; rows byte-identical; no audit record |
| Server log for the whole run | 0 HTTP 5xx, 0 `40P01`, 0 `P2024`/`P2034`. The only Prisma errors were the 2 deliberate duplicate-Telegram-ID tests (409). |

**Database compared with the baseline.**
- **Unchanged:**
  - User, EmployeeProfile, Assignment and the 4 scheduling tables: count, content (excluding `updatedAt`) and
    ids;
  - every user's active status and role.
- **No synthetic records remain.**
- **Expected history:** +199 `AuditEvent` rows, kept by design:

  | Action | Count |
  |---|---|
  | `employee.deactivate` | 51 |
  | `employee.activate` | 49 |
  | `assignment.status_change` | 35 |
  | `assignment.create` | 21 |
  | `employee.profile.update` | 21 |
  | `auth.dev_login` | 16 |
  | `employee.register` | 6 |

  Demo accounts that were deactivated and reactivated have a newer `updatedAt`.

**Session-revocation side effect (existing test design, not a Stage 3.0 defect).**
- **What happened:** the one `AuthSession` that existed before the run (demo account `dev-manager-001`) was
  revoked.
- **Why:** the existing `verify:employees` race "two managers deactivate each other" has a random winner. In
  this run manager-02 won, and deactivating manager-01 correctly revoked all of manager-01's sessions. In Stage
  2D the other manager lost, so that session survived.
- **Effect:** session tokens are stored only as hashes, so the session cannot be restored. Its user has to sign
  in again.
- **Follow-up:** this led to the mandatory test-isolation requirement in §19. Destructive employee tests must use
  dedicated synthetic accounts, never the existing demo accounts.

**Limitations.**
- **Deactivation is not yet blocked by open work** (Stage 3.3). The reopen-versus-deactivation race will be
  re-specified then.
- **Legacy `CANCELLED` rows** can only be created by the Stage 3.5 cancel endpoint. Until then they exist only
  as test fixtures.
- **Verification ran on the personal dev database only;** the shared database is not migrated.

### 23.14 Stage 3.1 status: shared infrastructure and permissions (offline and database verified)

**Scope.** This step adds infrastructure only. It adds no endpoint, no screen, no schema change and no
change to existing behaviour. The tested legacy assignment locking (§23.13) is unchanged, and so is the employee
registration and authentication contract. Invitation-based registration is not part of Stage 3.1; it needs a
separate approved integration design with the Telegram bot owner.

**Modules (`src/lib/scheduling/`).**

| Module | Purpose |
|---|---|
| `locks.ts` | Lock session with order enforcement (§15, "Stage 3.1 lock helper") |
| `transaction.ts` | `runSchedulingTransaction`: same short timeouts as the existing services, one lock session, no retry |
| `errors.ts`, `http.ts` | `SchedulingError(code, message, details)`. Its details hold codes, ids, numbers and flags only, never free text. Responses look like `{ error, code, details? }`. `P2002` becomes 409 `UNIQUE_CONFLICT` without the constraint name. Deadlocks, lock-order errors and unknown errors are **not** mapped: they surface as 500 |
| `audit.ts` | `recordSchedulingAudit`. It allows only the §14 action names, each with its own list of metadata keys. Free text, nested values, decline comments and manager reasons are refused. The actor must already be locked. It writes through the existing `recordAudit` in the same transaction |
| `access.ts` | Record-level checks: `assertRecordAccess` and `canViewShiftCrew`. Managers see every crew. A worker sees a crew only if they are an active member of it (pending or accepted, not cancelled) |
| `repository.ts` | Loads the pure-core inputs **after** locking: assignment facts, unavailability intervals, overrides and profile specializations. The selects contain no free text, and the window is the effective interval ± the maximum technical travel time |
| `dto.ts` | Fixed allowlists of fields for each view. Manager view; the employee's own view (N8: only "acknowledged by a manager" plus the warning type; no shift notes; the own cancel reason is added in Stage 3.5, §23.15); the crew view (N3: display name, Team Lead flag and duty only); unavailability (owner and managers only) |

**Permissions.**
- `availability.manage_own` (WORKER, U5) is new.
- `RECORD_ACCESS.availability`:
  - read: `schedule.view_all` / `schedule.view_own`;
  - manage: `schedule.manage` / `availability.manage_own`.
- `RECORD_ACCESS.shiftCrew`:
  - read: `schedule.view_all` / `schedule.view_own`;
  - manage: `assignments.manage`.
- Membership itself is checked by `canViewShiftCrew`.

**Offline verification.** `verify:scheduling-service` covers:
- lock order, relock and upgrade refusal, id handling and the SQL shape;
- the foreign-key lock rule;
- audit allowlists, error mapping, permissions, DTO privacy, repository mappers and loaders;
- static rules: no raw row locks outside `locks.ts`, no unsafe raw SQL, no retries.

**Database test** (`db:scheduling:locks`, `scripts/verify-scheduling-locks-db.mjs`; instructions in runbook
§10.6):

| Scenario | What it checks | Expected outcome |
|---|---|---|
| S1 | Ordered multi-user locks with ids in opposite orders | Both succeed and serialize (20 rounds) |
| S2 | Shared lock plus audit insert vs a deactivation-style `FOR UPDATE` | Both succeed in either order, 0 deadlocks (20 rounds) |
| S3 | `NO KEY UPDATE` vs a foreign-key insert, and `FOR UPDATE` vs a foreign-key insert | `NO KEY UPDATE` does not block the insert; `FOR UPDATE` blocks it |
| S4 | `FOR SHARE` vs `FOR UPDATE` | `FOR SHARE` blocks `FOR UPDATE` |
| S5 | Out-of-order use of the helper on a live transaction | Refused |
| S6 | Isolated negative control: raw out-of-order locks | Exactly one `EXPECTED_CONTROL_DEADLOCK`, counted separately from unexpected deadlocks, which must be 0 |

How the test protects the database:
- it locks only synthetic users that the run creates itself;
- every scenario write is rolled back;
- before deleting the users, it proves that no committed `AuditEvent` refers to them. `actorId` is
  `ON DELETE SET NULL`, so a committed audit row would otherwise have its history silently rewritten;
- afterwards it compares the row counts of 9 tables with the baseline.

**Database results (2026-12-12, personal dev database `kvfultpnrzixxllsxbwl` only).**

| Check | Result |
|---|---|
| Lock test, run 2 | 31/31: S1 and S2 20/20 overlapping, both orders 10/10, `pg_blocking_pids` confirmed the wait in 20/20; S3–S5 as expected |
| Deadlocks / timeouts / other failures / retries | 0 / 0 / 0 / 0 (S1–S5) |
| `EXPECTED_CONTROL_DEADLOCK` (S6) | 1, as intended |
| Read-only schema verification / security verification | 190/190, 102/102 |
| Baseline comparison (all 9 tables: counts, ids, content; user statuses; no new sessions) | identical |

The first run was 30/31: in one of 20 S1 rounds the waiting transaction was serialized correctly (acquired the
lock only after the holder released it) but the observer did not sample it in `pg_stat_activity`. The hold time
was raised from 400 ms to 800 ms to give the remote observer time to sample; the assertion was not changed.

**Limitations.**
- No scheduling endpoint uses these modules yet. That starts in Stage 3.2.
- The legacy services keep their own lock code on purpose.
- Observing blocking depends on the observer connection sampling while the wait lasts, so a very slow connection
  could still miss a sample; the separate acquisition-order check does not depend on that.
- Supabase session pooler only; behaviour under load was not tested.

### 23.15 Requirement for Stage 3.5: cancellation reason visibility (decided 2026-12-12)

**Rule.** An employee sees the cancellation reason of **their own** assignment (scheduled or legacy, including
rows cancelled together with their shift). An employee never sees internal manager notes, or the cancellation
reason of another employee's assignment.

**Separation of data.**

| Data | Who may see it |
|---|---|
| `Assignment.cancelReason` | The assignee (own rows only) and managers |
| `Shift.notes`, `Shift.cancelReason`, `SchedulingOverride.reason`, `EmployeeProfile.managerNotes` | Managers only |

**What Stage 3.5 must implement.**
1. Add `cancelReason` to the employee's own assignment view (`OWN_ASSIGNMENT_KEYS`,
   `toOwnAssignmentDto`); crew views and other employees' data never include it. The Stage 3.1 DTO and its test
   currently exclude it, so both change in that step.
2. The cancel endpoint takes `cancelReason` as **employee-visible** text and says so in its request contract and
   UI label (for example "Reason (the employee will see this)"). It must not be used for confidential remarks.
3. A shift cancellation copies one reason onto each cancelled assignment, so that text reaches every affected
   employee; it must be written with that audience in mind. It must not name other employees or their private
   circumstances.
4. Privacy tests: a worker sees their own reason, never another worker's, and never any manager-only field.
5. The audit record keeps codes and ids only, as today (no reason text).
6. **Warning to managers (mandatory):** every screen or client that cancels an assignment or a whole shift must
   show, next to the reason field, that the employee will read the text (for a shift: every affected employee).

No private cancellation note and no new database column are introduced; that would need a separate approval.

**Confidential cancellation notes** have no column today. If managers need a private note separate from the
employee-visible reason, that needs a schema change and a separate approval.

### 23.16 Stage 3.2 status: shift management and staffing requirements (offline and database verified)

**Approved decisions (2026-12-12).**
- Shift times cannot be edited until Stage 3.9. A wrong time is fixed by cancelling and creating again.
- A shift longer than 24 hours needs an acknowledgement bound to its exact interval. Stage 3.5 must refuse
  assignments on an unacknowledged one.
- **At most 200 people per shift** (not per event). Stage 3.2 applies it to `headcount`, each quantity and the sum of
  quantities.
- **Active assignment** = scheduled, progress TODO or IN_PROGRESS **and** response PENDING or ACCEPTED. A headcount
  or a required quantity cannot be lowered below the active count. Completed, declined and cancelled rows are
  history: they are not counted and never changed.
- A requirement that **any** assignment refers to, cancelled ones included, cannot be removed or renamed.
- A shift's kind cannot change to or from TRANSPORT while travel-cover links of non-cancelled assignments depend
  on it.
- `cancelReason` of a shift cancellation is copied to each cancelled assignment and is employee-visible (§23.15).
- The Telegram bot is to be fully interactive. Its authentication and webhook design still need team approval;
  Stage 3.2 adds nothing for it, but the shift services take only an actor `{id, role}` and parsed input.

**Endpoints** (manager only): `GET/POST /api/shifts`, `GET/PATCH /api/shifts/[id]`,
`PUT /api/shifts/[id]/requirements`, `POST /api/shifts/[id]/cancel`, `POST /api/shifts/[id]/long-duration-ack`.
Every change to an existing shift sends `expectedVersion`.

**Locking.** The §15 table is updated. Two refinements of the earlier design:
- Only **active** rows are locked. History therefore cannot exhaust the 500-id limit of one lock statement.
- A shift cancel locks the actor: `cancelledById` and the audit records refer to that row.

**Foreign-key locking assumptions.** Each was confirmed on the personal database (2026-12-12) by
`scripts/verify-shifts-db.mjs`, section F.

| # | Assumption | Test |
|---|---|---|
| F1 | Updating a shift or assignment row **once**, without changing `createdById` or `assigneeId`, takes no lock on the creator or assignee | F1 |
| F2 | Setting `cancelledById` / `longDurationAckById` locks the actor's `User` row | F2 |
| F3 | Inserting audit rows (one or many) locks the actor's `User` row | F3 |
| F4 | A **second** update of a row in the same transaction re-checks its foreign keys, locking the creator. Services therefore write each row once | F4 |

**Obligations for later stages** (the Stage 3.2 lock sets depend on them):
- **Every write that can make an assignment active** must lock its shift: creation and reassignment
  (`NO KEY UPDATE`), responses (`FOR SHARE`). Scheduled DONE work is never reopened (`canTransitionProgress`); if that
  ever changes, the writer must lock the shift too.
- **Stage 3.5:** enforce the 200 limit on active assignments under the shift lock, **also when `headcount` is
  null**, and refuse assignments on an unacknowledged shift longer than 24 hours.
- **Stage 3.6:** travel-cover link writes lock the involved shifts `FOR SHARE` first (kind changes rely on it).
- **Stage 3.7:** the scheduled progress endpoint locks the assignment row and applies `canTransitionProgress` to the
  values read under that lock, so a cancelled assignment can never become DONE. Migration 002's
  `Assignment_cancellation_chk` also rejects such a write.

**Audit.** `shift.create`, `shift.update`, `shift.cancel`, one `assignment.cancel` per cancelled row, and
`shift.long_duration_ack`. The rows of a cancellation are inserted in one statement (`recordAuditMany`), so 200
assignments do not need 200 round trips inside the transaction.

**Known discrepancy with the Telegram bot contract draft (recorded 2026-12-12).** The implemented shift cancel
endpoint takes `{ "cancelReason", "expectedVersion" }` and refuses unknown fields. The draft
(`docs/TELEGRAM_BOT_API_CONTRACT_DRAFT.md`, cancellation example) shows the planned request field as `reason`. A client
built from the draft would get 400 `VALIDATION_FAILED`. The draft is to be corrected in its next approved revision;
it was not changed here. The single-assignment cancel endpoint is not built yet (Stage 3.5) and should use the same
field name, `cancelReason`.

**Verification (2026-12-12).**
- **Offline:** `verify:shifts` 215/215 and all earlier offline suites; tsc, lint and build.
- **Personal database:** `db:shifts:verify` 83/83, including HTTP. Assumptions F1-F4 were confirmed. Seven races ran 20
  rounds each, 10 in each order, with PostgreSQL showing the second transaction blocked in every round. No
  deadlock, timeout, 5xx or retry.
- **Size:** cancelling 200 active assignments took 3.5 s in the service transaction (800 rows on the shift) and
  3.7 s over HTTP, against a 20 s limit. With 802 rows, only the 100 active ones were locked.
- **Atomicity:** an injected failure before COMMIT, and one at the audit insert, both left no change.
- **Afterwards:** all nine tables identical to the baseline; schema 190/190, security 102/102.
- **First run:** stopped part way on a scoping mistake in the test script (not in application code); the script was
  fixed and the whole suite run again.
- **Not measured:** behaviour under many concurrent users, and the shared database (not migrated).

### 23.17 Stage 3.3: deactivation protection (D9, N5)

`setEmployeeActive` refuses to deactivate an employee with unresolved work: legacy TODO / IN_PROGRESS rows and
scheduled PENDING / ACCEPTED rows with TODO / IN_PROGRESS, whatever their time (overdue included). DONE, DECLINED
and CANCELLED never block. The check runs after the User `FOR UPDATE` lock, which every work-creating path
conflicts with. Nothing is cancelled automatically.

- Refusal: 409 `{ error, code: "DEACTIVATION_BLOCKED", details: { total, assignmentIds, categories } }` (at most
  200 ids). Categories: `UNSCHEDULED_LEGACY`, `FUTURE`, `ONGOING`, `OVERDUE`.
- `GET /api/employees/[userId]/deactivation-impact` (`employees.manage`) lists the same blockers with their title,
  status and effective times.
- Self-deactivation, last-manager protection, session revocation and audit are unchanged.
- **Visible change:** open legacy tasks also block deactivation.

### 23.18 Stage 3.4: unavailability

`GET/POST /api/availability` (`?userId=` for another employee) and `PATCH/DELETE /api/availability/[id]`.

- A worker manages only their own records; a manager manages anyone's. Another worker's record is reported as
  404 on writes. Reason and note reach only the owner and managers; audit holds no free text.
- Locks: owner and actor User `NO KEY UPDATE` (one statement), then the record `FOR UPDATE`.
- `PATCH` and `DELETE` require `expectedUpdatedAt`; a concurrent change gives 409 `STALE_VERSION`.
- Create and update return `overlappingAssignmentIds` (the owner's open assignments that the period overlaps).
  Nothing is changed on those assignments.
- **M1:** a record referenced by a manager override cannot be deleted (409 `UNAVAILABILITY_IN_USE`; the foreign
  key is the last line). It can still be edited, which makes the override stale.

### 23.19 Stage 3.5: scheduled assignments

| Endpoint | Permission |
|---|---|
| `POST /api/shifts/[id]/assignments` — 1 to 200 people, all or nothing | `assignments.manage` |
| `POST /api/assignments/[id]/cancel` — legacy and scheduled (U3) | `assignments.manage` |
| `POST /api/assignments/[id]/reassign` — scheduled only | `assignments.manage` |
| `GET /api/me/schedule` — `from`, `to`, `cursor` | `schedule.view_own` |
| `GET /api/shifts/[id]/crew` — N3 fields only | managers, or an active member of that shift |

- **Rules** (one shared function for create and reassign): planned shift; active WORKER; duty among the shift's
  requirements; no second open row for the person; one Team Lead; at most 200 active people, also when
  `headcount` is null; headcount respected; a shift over 24 hours must be acknowledged; valid offsets and travel.
  Requirement quantities are staffing targets, not caps: only `headcount` and the 200 limit cap the number.
- **Warnings** (U4) are returned and never block creation.
- **Cancel:** `cancelReason` required. Scheduled rows need `expectedVersion`; legacy rows, which have no version
  increments, need `expectedStatus`. DONE, DECLINED (scheduled) and CANCELLED rows are refused.
- **Reassign:** an open row is cancelled (reason `reassigned` unless given), a DECLINED row stays; the new row
  carries `replacesAssignmentId` and inherits duty, lead, offsets and travel unless overridden. A row is replaced
  at most once; rows are never rewritten to another assignee.
- **Reason visibility (§23.15):** the employee's own view and the legacy list include `cancelReason` for their own
  cancelled rows. It never appears in the crew view or in other employees' data. There is no scheduling UI yet, so
  the "the employee will read this" warning is an obligation for the future manager screens and bot.
- **Lock sets (correction to §15):** cancel locks the shift `FOR SHARE` (scheduled), actor and assignee
  `FOR SHARE` (one statement), then the row `FOR UPDATE`.

**Still obligations for later stages:** those of §23.16 for 3.6 and 3.7. Override writes must lock the referenced
unavailability row. Employees cannot accept or decline yet (3.7), so every new scheduled row stays PENDING.

### 23.20 API contract differences to reconcile

`docs/TELEGRAM_BOT_API_CONTRACT_DRAFT.md` was not changed. Compared with what is implemented:

| Draft | Implemented |
|---|---|
| Cancel body `{ "reason", "expectedVersion" }` | `cancelReason`; legacy rows use `expectedStatus` instead of `expectedVersion` |
| `PATCH`/`DELETE /api/availability`, identification undecided | `/api/availability/[id]`, body with `expectedUpdatedAt` |
| Unavailability object without `updatedAt` | includes `updatedAt`; writes also return `overlappingAssignmentIds` |
| Schedule query parameters undecided | `from`, `to`, `cursor`; response has `nextCursor` |
| Create, cancel and reassign bodies not specified | as in §23.19; crew response `{ "crew": [...] }` matches |
| Error codes | adds `UNAVAILABILITY_IN_USE`, and `DEACTIVATION_BLOCKED` on the employee status routes |

### 23.21 Package 1 verification (Stages 3.3-3.5, 2026-12-12)

- **Offline:** 14 suites, 1,976 checks; tsc, lint and production build.
- **Personal database:** `db:shifts:verify` 83/83, `db:deactivation:verify` 28/28, `db:availability:verify` 35/35,
  `db:scheduled-assignments:verify` 62/62, locks 31/31, schema 190/190, security 102/102, integrity 86/86.
  Critical races ran 20 rounds, 10 in each order, with PostgreSQL showing the second transaction blocked in every
  round. No deadlock, timeout, 5xx or retry. All nine tables identical to the baseline afterwards.
- **Demo-login suites** (`verify-dev-auth` 60/60, `verify-employees` 245/245, `verify-assignments` 293/293 with
  `--url`) ran against a disposable local PostgreSQL built from the migration files, from a temporary copy of the
  code whose development-database guard also accepted that one local address. The repository guard is unchanged;
  the copy and the cluster were deleted.
- **Size:** a 200-person batch took 5.0 s in the service transaction against a 20 s limit.
- **Changed expectations (D9):** `verify-assignments` and race R6 of `verify-shifts-db` no longer expect a person
  with open work to be deactivated. Where N4 needs an inactive employee with open work (possible only for accounts
  deactivated before D9), the test sets that state directly.

### 23.22 Stage 3.6: conflicts, overrides and travel cover

| Endpoint | Permission | Body |
|---|---|---|
| `GET /api/assignments/[id]/conflicts` | `assignments.manage` | — |
| `POST /api/assignments/[id]/overrides` — 201 created, 200 already recorded | `assignments.manage` | `warningType`, `relatedId`, `factsFingerprint`, `reason` |
| `POST /api/assignments/[id]/travel-cover` | `assignments.manage` | `side`, `transportAssignmentId` (null removes), `expectedVersion` |

- Warnings are computed from live facts; an override is valid only while its fingerprint matches them, otherwise it
  is reported as stale. Overrides are append-only, and repeating a valid one changes nothing.
- Before an override is written, the facts are recomputed under lock and a referenced unavailability row is locked.
  A different result is `FACTS_CHANGED`. None is written for DONE, DECLINED or CANCELLED rows.
- `TRAVEL_COVER_INVALID` is never overridable: setting an invalid link is refused (422), and a link that stops
  working later is reported as a warning until corrected.
- Coverage may be partial; a cancelled or declined transport row covers nothing.
- The employee's own view lists only warnings with a currently valid override, never the reason.

### 23.23 Stage 3.7: responses and progress

| Endpoint | Permission | Body |
|---|---|---|
| `POST /api/assignments/[id]/respond` | own, or `assignments.manage` on behalf | `response`, `expectedVersion`; decline: `reasonCode`, `comment` |
| `POST /api/assignments/[id]/progress` | own, or `assignments.manage` | `status`, `expectedVersion`, `reason` (N9, N11) |

- Acceptance recomputes warnings and overrides inside the transaction and answers `ACCEPTANCE_GATED` with warning
  types and record ids only.
- Actor, source and time are stored for every response. Late acceptance and late withdrawal are flags; nothing is
  penalized. The decline comment stays in its column and out of the audit log.
- Other workers receive `NOT_FOUND`. The legacy PATCH still refuses scheduled rows (`USE_SCHEDULED_ENDPOINT`).
- Locks: respond takes Shift SHARE, actor and assignee NO KEY UPDATE, the row FOR UPDATE; progress takes users
  SHARE, then the row FOR UPDATE.

### 23.24 Stage 3.8: staffing coverage and Team Lead

| Endpoint | Permission | Body |
|---|---|---|
| `GET /api/shifts/[id]/staffing` | `schedule.view_all` | — |
| `POST /api/shifts/[id]/team-lead` | `assignments.manage` | `assignmentId`, `expectedLeadAssignmentId` (both required, nullable) |

- Coverage separates confirmed (accepted) from tentative (pending). Each person counts for at most the one duty on
  their assignment. Requirement quantities are targets; `headcount` and the 200 limit are hard caps.
- At most one active Team Lead per shift, also enforced by the partial unique index. The role adds no permission.

### 23.25 Stage 3.9: schedule changes

| Endpoint | Permission | Body |
|---|---|---|
| `POST /api/shifts/[id]/reschedule/preview` | `schedule.manage` | `startsAt`, `endsAt`, `expectedVersion` |
| `POST /api/shifts/[id]/reschedule` | `schedule.manage` | the same, `previewFingerprint`, `longDurationAckReason` |
| `PATCH /api/assignments/[id]/timing` | `assignments.manage` | `expectedVersion`, start/end offset and travel minutes |
| `POST /api/assignments/[id]/end` | `assignments.manage` | `expectedVersion`, `endOffsetMinutes`, `travelAfterMinutes` |

- Preview writes nothing and reports each row's effect, new times, warnings, overrides that would go stale and
  travel links that would stop working. Apply recomputes under lock; a different result is `FACTS_CHANGED`.
- Started or completed work blocks the whole shift change. CANCELLED and DECLINED rows are never touched. A
  material change to an accepted row returns it to PENDING; the previous answer is kept in the audit record.
- Offsets move with the shift. Removing travel on a side also removes that side's cover link.
- `end` is the only change allowed to ongoing work: answer and progress are kept. There is no shift-level
  extension of an ongoing shift.
- Overrides are not edited by a schedule change; they become stale through their fingerprint.
- Locks: shift change takes Shift NO KEY UPDATE, actor and active assignees, active rows FOR UPDATE; a single-row
  change takes Shift SHARE, actor and assignee NO KEY UPDATE, the row FOR UPDATE.

### 23.26 API contract differences from Stages 3.6-3.9

`docs/TELEGRAM_BOT_API_CONTRACT_DRAFT.md` was not changed. To reconcile with the bot developer:

- Request bodies are those in §23.22-23.25; all writes on an assignment use `expectedVersion`.
- Error codes to handle: `ACCEPTANCE_GATED`, `FACTS_CHANGED`, `OVERRIDE_NOT_ALLOWED`, `TRAVEL_COVER_INVALID` (422),
  `STALE_VERSION`, `TRANSITION_NOT_ALLOWED`, `INVALID_STATE`.
- A schedule change can return an accepted assignment to PENDING, so the bot must ask again.

### 23.27 Package 2 verification (Stages 3.6-3.9, 2026-12-13)

- **Offline:** 18 suites, 2,200 checks; tsc, lint and production build.
- **Personal database** (20 rounds per race, 10 in each order, PostgreSQL showing the block in every round):
  `db:shifts` 83/83, `db:deactivation` 28/28, `db:availability` 35/35, `db:scheduled-assignments` 62/62,
  `db:conflicts` 49/49, `db:responses` 61/61, `db:staffing` 27/27, `db:reschedule` 48/48, locks 31/31 (after the
  harness fix below), schema 190/190, security 102/102, integrity 86/86. No deadlock, timeout, 5xx or retry in the
  race suites. All nine tables identical to the state before the run.
- **Demo-login suites** on a disposable local PostgreSQL, as in §23.21: `verify-dev-auth` 60/60,
  `verify-employees` 245/245, `verify-assignments` 293/293.
- **N9/N11 audit exception (§14):** every approved action and key refuses free text except those two reasons; no
  application code reads audit records; over HTTP the reason appears in no employee or manager response.
- **Two test-harness defects found and fixed.** Both ordered two operations by a fixed head start; assertions are
  unchanged and nothing is retried.
  - Lock test: first run 30/31 (one S1 block not observed); an unchanged rerun gave 27/31 (the same, and in S3 the
    insert ran before the holder had locked). With the order taken from the lock itself: 31/31 in three runs.
  - N4 race in `verify-assignments`: the two requests overlapped in 18 of 20 rounds (15 ms head start against
    14-41 ms requests). With requests queued on a held row: 293/293 in three runs.

### 23.28 Package 2 review findings (2026-12-13)

- **Audit values are validated per action** (`src/lib/scheduling/audit.ts`). Every action lists its allowed keys,
  and every key has one rule: a fixed code list, a record id, a whole count, a flag or an ISO time. The only text
  rule belongs to the N9 and N11 `reason` (§14). A refused value is `INVALID_METADATA_VALUE`.
- **The real profile edit is raced against acceptance.** `db:responses` now calls `updateEmployeeProfile` instead
  of holding a plain row lock. Both succeed in either order, one has to wait, and both changes are checked.
- **Manager-only access to the N9 and N11 reasons** is a mandatory UI requirement (§14).

### 23.29 Stage 3.10: workload

| Endpoint | Permission | Query |
|---|---|---|
| `GET /api/workload` | `workload.view_all` | `period=day\|week\|month&date=YYYY-MM-DD` (default: the current week), or `from=&to=` (both inclusive, at most 366 days) |
| `GET /api/me/workload` | `workload.view_own` | the same |

- Computed on every request by the core of §12; nothing is stored. Times are integer milliseconds and dates are
  Asia/Tashkent business dates; intervals are clipped to the period. Unknown or repeated parameters are refused.
- Returned: assigned, confirmed, tentative, occupied, conflict and overlapping clock time; assigned, confirmed and
  tentative time split into operational and travel; complexity counts; `eligibleAssignmentCount`; and the legacy
  open tasks as `unscheduledBacklogCount`, never mixed into hours. A journey covered by a transport assignment is
  counted once, also when the cover is partial.
- **Manager report:** every active WORKER, including those with nothing scheduled, plus inactive ones who had
  scheduled time in the period (`isActive: false`). It adds the team median, a rank and the difference from the
  median for assigned and confirmed time (equal values share a rank), travel cover problems and invalid rows.
- **Own report:** the employee's numbers only. No median, rank or colleague.
- Reads take no locks: the report shows the data at about the time of the request.

### 23.30 Stage 3.11: recommendations

`GET /api/shifts/[id]/recommendations` (`assignments.manage`), with `duty`, `daysBefore` and `daysAfter` (default
7 and 7: the 14-day window of §13).

- Candidates are the active WORKERs. The work assessed is the shift's own times, **without** individual offsets or
  travel, which are unknown until an assignment is made.
- Order, compared key by key: assignable first; overlap none, then pending or duplicate transport, then accepted;
  no declared unavailability; specialization for an open duty, then a covered duty, then none; less confirmed time
  in the window; less tentative time; employee id. The response repeats this list as `order`.
- Each candidate carries reason codes with a sentence each, `assignable`, confirmed and tentative time, and the
  number of HIGH-complexity assignments as context only. Nothing about declines, illness reasons or withdrawals is
  read, and there is no score.
- Read-only: nothing is assigned or written, and creating an assignment checks everything again. A cancelled shift
  is refused (`SHIFT_CANCELLED`); `duty` must be one of the shift's requirements.

### 23.31 Telegram API contract: consolidated differences

`docs/TELEGRAM_BOT_API_CONTRACT_DRAFT.md` is still **not edited**. It describes the code through Stage 3.1. This
list replaces §23.20 and §23.26 as the input for its next revision.

| Draft section | Draft says | Implemented |
|---|---|---|
| Intro, §0.1, §1.2 | Scheduled work has no endpoints | Every "planned" route exists (§23.16-23.30). Still no bot authentication or notifications; the shared database is still not migrated |
| §1.2 | (not listed) | `POST /api/shifts/[id]/reschedule/preview`, `POST /api/assignments/[id]/end` |
| §4.2 | Schedule query undecided; `cancelReason` to be added | `from`, `to`, `cursor`; the response has `nextCursor`; `cancelReason` is returned |
| §5 | Success is `{ assignment, changed }` | Respond returns `{ assignment, withdrawal, lateWithdrawal, lateAcceptance }`; progress returns `{ assignment, changed }` |
| §6.2 | Only the employee's progress rules | A manager may also call progress; N9 and N11 need `reason`, which no API returns |
| §7.2 | Hours; `unscheduledOpenTasks`; parameters undecided | Milliseconds (`assignedMs` and others), `unscheduledBacklogCount`, operational/travel split, parameters as in §23.29 |
| §7.3 | How a record is identified is undecided; no `updatedAt` | `/api/availability/[id]` with `expectedUpdatedAt`; `updatedAt` is returned; writes also return `overlappingAssignmentIds`; managers list with `?userId=` |
| §8.1 | `{ "reason", "expectedVersion" }` | `cancelReason` for assignments and shifts; a legacy assignment uses `expectedStatus`; reassign takes `expectedVersion`, `assigneeId`, optional `cancelReason` and terms |
| §8.2 | Preview and apply on one route | Separate preview route; apply needs `previewFingerprint`; timing and end as in §23.25 |
| §11.1 | Structured errors planned; code list | Implemented on scheduling routes as `{ error, code, details? }` (field names in `details.fields`, not `fieldErrors`). Also `UNAVAILABILITY_IN_USE`, `TRAVEL_COVER_INVALID` (HTTP 422), and `DEACTIVATION_BLOCKED` on the employee status routes |
| §7 (new) | (no recommendations detail) | Manager only (§23.30); not for the employee bot |
| §4.3, §11.4, §13 | Proposed; "decide before stage 3.7" | `GET /api/me/assignments/[id]` and `Idempotency-Key` are **not** built; both decisions are still open |

For the bot: send `expectedVersion` with every write on a scheduled assignment, and ask again when a schedule
change returns an accepted assignment to PENDING.

### 23.32 Package 3 verification (Stages 3.10-3.12, 2026-12-13)

- **Local package verification** (20 rounds per race, 10 in each order): 19 offline suites with 2,261 checks, tsc,
  lint, production build and 10 database suites with 444 checks. 100 s.
- **Demo-login suites** on a disposable local copy, as in §23.21: `verify-dev-auth` 60/60, `verify-employees`
  245/245, `verify-assignments` 293/293.
- **Personal database:** schema 190/190, security 102/102, integrity 86/86, then every scheduling database suite at
  6 rounds (3 in each order): shifts 83/83, deactivation 28/28, availability 35/35, scheduled-assignments 62/62,
  conflicts 49/49, responses 61/61, staffing 27/27, reschedule 48/48, reporting 20/20, locks 31/31. All nine
  tables identical before and after.
- **One harness defect fixed.** The first local run failed one lock check (30/31): the writer was blocked correctly
  but locked "+1199 ms" after the reader, against a nominal hold of 1200 ms. A Node timer can fire about 1 ms early
  by `Date.now()` (reproduced separately: 2 of 100 timers). The check now compares with the moment the holder
  starts to release. Blocking observation is unchanged; no margin, no retry.
- **Time:** remote step 35 minutes (Package 2: 101 minutes at 20 rounds). The full remote 20-round run on every
  suite (`run-tests.mjs final`) is **still required before the final Pull Request** and has not been run for
  Package 3.
- **Not covered:** workload and recommendations take no locks and have no race of their own.

### 23.33 Read views for the user interface (2026-12-13)

Approved as G1-G11 of `SCHEDULING_UI_PLAN.md`. All are reads: no schema change, no new rule, no locks. Existing
response fields are unchanged; new data is added beside them.

| Read | Permission | Adds |
|---|---|---|
| `GET /api/shifts/[id]/assignments` | `assignments.view_all` | rows with names, warnings, transport state, previous times, available actions |
| `GET /api/assignments/[id]` | `assignments.view_all` | one assignment with its shift and employee |
| `GET /api/me/assignments/[id]` | `schedule.view_own` | own detail with the warnings that block acceptance; another person's row is 404 |
| `GET /api/assignments/[id]/history` | `audit.view` | audit entries, allowlisted keys; `reason` only for N9 and N11 |
| `GET /api/employees/[userId]/schedule` | `schedule.view_all` | one employee's assignments |
| `GET /api/availability?scope=team&from&to&cursor` | `schedule.view_all` | team time off, at most 92 days, 100 records a page |
| `GET /api/shifts?include=staffing` | `schedule.view_all` | `staffing` per shift |
| `GET /api/me/schedule` | `schedule.view_own` | `details`: actions, transport state, previous times |
| `GET /api/assignments/[id]/conflicts` | unchanged | `related` records and override `authors` |

The action flags come from the lifecycle policy (`scheduling/actions.ts`). They only hide or show controls; every
write is still checked again by the existing services. The offline check "no application code reads audit records"
now allows exactly one reader, `scheduling/view-service.ts`, and checks that history needs `audit.view`.

### 23.34 User interface (2026-12-13)

The manager and employee screens are implemented; see `SCHEDULING_UI_PLAN.md` §11. They add no business rule:
allowed actions come from the server (§23.33) and every write goes through the existing services. N9 and N11
reasons are shown only in the manager history; their input fields say that managers will read them.
