# Event Management - implementation plan

**Status (2026-12-13):** scope authorized. Migration 007 is prepared and rehearsed on the local disposable
database only. **It is not applied to the personal database**: that needs approval of the exact SQL. No
application code for events exists yet.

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

## 3. Business rules to be approved

| # | Topic | Proposed rule |
|---|---|---|
| R1 | Lifecycle | Manual only: DRAFT -> CONFIRMED -> IN_PROGRESS -> COMPLETED. CONFIRMED -> DRAFT allowed. CANCELLED from DRAFT, CONFIRMED or IN_PROGRESS. COMPLETED and CANCELLED are final. Dates never change a status by themselves. |
| R2 | Completing | Refused while a shift of the event has not ended or a work report is awaiting review. Missing attendance is shown as a warning and does not block. |
| R3 | Cancelling | One transaction. Shifts that have not started are cancelled with their active assignments (existing shift rules). The manager may keep selected ones, for example dismantling. Started and ended shifts are not touched, so attendance can still be recorded. A pending report on a shift being cancelled refuses the whole cancellation. |
| R4 | Shifts and events | Shifts can be added while the event is DRAFT, CONFIRMED or IN_PROGRESS. An existing standalone planned shift can be linked, and a linked shift unlinked, in the same states. Both are audited. Response state and times are not changed. |
| R5 | Draft events | Their shifts can be staffed like any other; employees see the event as "Not confirmed yet". |
| R6 | Employee view | Only events of their own assignments: name, type, venue, address, planned start and end, status, responsible manager's name, description, technical requirements. Never client name or contact, internal notes, cancellation reason, other employees or totals. |
| R7 | Responsible manager | Must be an active manager when chosen. Deactivating them later is not blocked; the event shows that the manager is inactive. |
| R8 | Fields | Required: name, type, venue, start, end, responsible manager. The generated ID is the same kind of ID the other records use (no separate event number). Past dates are allowed, so past events can be recorded. |

Changing event dates never moves a shift or an assignment. The form and detail page warn about shifts that now
lie far from the event; setup, dismantling and transport shifts outside it are normal.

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
