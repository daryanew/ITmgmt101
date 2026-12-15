# Event Management - implementation plan

**Status (2026-12-13):** migration 007 is approved and applied to the personal development database (runbook
§14.1). Rules R1-R8 are approved. **Event Management is implemented and verified** (section 8). Management
Dashboard is not started.

## 1. What is built on what

```
Event  ->  Shift (0..n per event)  ->  Assignment  ->  WorkReport / AttendanceRecord
```

An event owns only its own facts. Staffing, responses, conflicts, workload, attendance and performance stay where
they are and are read through the event's shifts. Nothing is copied from the event into a shift.

## 2. Database (migration 007)

- New table `Event`, enums `EventType` and `EventStatus`, RLS on, no policy, no Data API privilege.
- New nullable column `Shift.eventId` (`ON DELETE RESTRICT`). `NULL` means a standalone shift.
- Database rules: lengths and non-blank text, end after start, supported date range, version not negative,
  cancellation fields present exactly when cancelled.
- Lifecycle transitions and manager eligibility are service rules, not constraints.
- History uses the existing `AuditEvent` table; there is no history table.
- No equipment, inventory or allocation object.

## 3. Approved business rules

| # | Topic | Rule |
|---|---|---|
| R1 | Lifecycle | Manual only: DRAFT -> CONFIRMED -> IN_PROGRESS -> COMPLETED. CONFIRMED -> DRAFT allowed. CANCELLED from DRAFT, CONFIRMED or IN_PROGRESS. COMPLETED and CANCELLED are final. Dates never change a status by themselves. |
| R2 | Completing | Refused while a shift of the event has not ended or a work report is awaiting review. Missing attendance is shown as a warning and does not block. |
| R3 | Cancelling | One transaction. Shifts that have not started are cancelled with their active assignments (existing shift rules). The manager may keep selected ones, for example dismantling. Started and ended shifts are not touched, so attendance can still be recorded. A pending report on a shift being cancelled refuses the whole cancellation. |
| R4 | Shifts and events | Shifts can be added while the event is DRAFT, CONFIRMED or IN_PROGRESS. An existing standalone planned shift can be linked, and a linked shift unlinked, in the same states. Both are audited. Response state and times are not changed. |
| R5 | Draft events | Their shifts can be staffed like any other; employees see the event as "Not confirmed yet". |
| R6 | Employee view | Only events of their own assignments: name, type, venue, address, planned start and end, status, responsible manager's name, description, technical requirements. Never client name or contact, internal notes, cancellation reason, other employees or totals. |
| R7 | Responsible manager | Must be an active manager when chosen. Deactivating them later is not blocked; the event shows that the manager is inactive. |
| R8 | Fields | Required: name, type, venue, start, end, responsible manager. The generated ID is the same kind of ID the other records use (no separate event number). Past dates are allowed, so past events can be recorded. |

Changing event dates never moves a shift or an assignment. The detail page marks each shift as before, during or
after the event. There is no "too far" warning, because no distance rule was approved and setup, dismantling and
transport shifts outside the event are normal.

Clarifications given with the approval:

- A shift with a work report or attendance record cannot be unlinked, so it can never move to another event.
- Attaching a shift that already has a work report or attendance record needs an explicit confirmation from the
  manager (`confirmRecordedWork`), because it cannot be undone. The audit record keeps the confirmation and the
  counts. Reports and attendance are not changed (clarification of 2026-12-13).
- Completing an event does not stop later reports, reviews or corrections of attendance.
- Cancelling keeps started and finished work, reports, attendance and the retained future shifts operational.
- Employees can tell a cancelled event from an assignment they are still expected to do (`stillExpected`).
- Cancellation and completion are one transaction each, serialized against shift, assignment and report writes.
- Event hours reuse the workload and attendance calculations per person, so transport and overlaps count once.

## 4. Backend

- `src/lib/events/`: validation, service, views; routes under `src/app/api/events/`.
- Existing RBAC: managers use `schedule.view_all` / `schedule.manage`; employees get event facts only inside their
  own assignment reads. No new role or permission.
- Lock order becomes `Event -> Shift -> User -> Assignment -> EmployeeUnavailability` in the same lock helper.
  Every write that sets `Shift.eventId` locks the event first. Cancelling an event locks all its affected shifts in
  one statement, and refuses when the lock limit (500 rows) would be exceeded.
- Versioned updates (`expectedVersion`), structured audit actions `event.create`, `event.update`,
  `event.status_change`, `event.cancel`, `event.shift_link`, `event.shift_unlink`.
- Cancellation reuses the shift cancellation logic instead of a second copy.

Implementation choices:

- A shift counts as started when its start has passed, or someone has begun, finished or has attendance on it, or
  an accepted person's own time (offset or travel) has begun.
- The cancel request lists the shifts the manager was shown as going to be cancelled; a different set is refused
  (`FACTS_CHANGED`).
- The cancellation reason is stored on the event only. Cancelled shifts and assignments carry the neutral notice
  "The event was cancelled."
- A cancelled shift stays with its event. Completed and cancelled events cannot be edited.
- An event has at most 100 shifts.
- Actual hours are marked approximate when records overlap, because breaks have no times.

## 5. Screens

- Manager: **Events** in the navigation; list with search and filters; create and edit form; detail page with
  shifts, staffing (required, confirmed, pending, shortages, Team Leads), planned and actual hours, attendance and
  completion summary, history, and an **Equipment** section that says "Equipment integration pending" (readiness
  unavailable, never zero).
- Employee: event information on the assignment pages. No new bottom tab.

## 6. Future equipment integration

The equipment module will own its allocation table and point to the event: `EquipmentAllocation.eventId -> Event.id`.
Event Management adds nothing for it now. Until that exists, the section reports that readiness is unavailable.

## 7. Packages and verification

1. Database (this package): SQL, verification, compensation, rehearsal (`node scripts/rehearse-events.mjs`).
2. After SQL approval: backup, restore test and apply (runbook §14).
3. Backend with offline and database tests.
4. Screens with browser and accessibility tests.
5. Full local regression with 20 rounds, critical personal database suites with 6 rounds, fingerprints before and
   after, documentation. Then one report. Management Dashboard is not started.

## 8. Verification (2026-12-13)

| Check | Result |
|---|---|
| Local `run-tests.mjs package` (offline, type check, lint, build, database suites, 20 rounds) | all steps passed; events 110 offline and 80 database/HTTP/race checks |
| Browser and accessibility tests | 53 of 53, of which 7 for events |
| Personal database, 6 rounds | shifts 83, scheduled assignments 62, reschedule 48, responses 61, events 80, views 24, attendance 93, locks 31 |
| Personal database fingerprints of all 13 tables before and after | identical |
| Read-only scheduling and security verification | 256 of 256, 150 of 150 |

In the first personal database run the attendance suite did not start: the database pooler could not be reached
while it read the starting state, before it created any data. The data was compared (unchanged) and the suite was
run once more, where it passed 93 of 93. The other personal database suites of the earlier stages were not run
again remotely. The full 20-round run on the personal database is due after Management Dashboard.
