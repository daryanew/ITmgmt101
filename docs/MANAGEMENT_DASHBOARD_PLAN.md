# Management Dashboard - plan and KPI definitions

**Status (2026-12-13):** built and verified (§5).

## 1. Approach

- Read-only. No table, column or migration.
- The manager's home page (`/`). The module links stay below it and in the navigation.
- One server read computes a **snapshot**: the records behind every indicator. A count is the length of the list
  its drill-down shows, so the two cannot differ.
- Calculations are the existing ones: staffing coverage (`computeCoverage`), conflict detection and override
  validity (`detectConflicts`, `evaluateOverrides`), workload (`computeEmployeeWorkload`), attendance indicators
  (`employeeIndicators`), event working time (`plannedEventMs`, `actualEventMs`).
- A fixed number of queries, whatever the number of events, shifts and people.
- Managers only: `schedule.view_all`, `workload.view_all` and `work_completion.view_all`.

## 2. Filters

- Period: today, this week (Monday start), this month, or a custom range of at most 366 days. Asia/Tashkent.
- Event, and event status. Either one narrows shifts, assignments, hours and attendance to the shifts of the
  matching events; standalone shifts are then left out. Employee availability is never narrowed.

## 3. Limits

If the selection holds more than 500 events, 2000 shifts or 6000 assignments, the dashboard refuses and asks for
a shorter period. It never shows a partial total. Tables and drill-down lists are paged and state their total.

## 4. Definitions

**Open shift:** a planned (not cancelled) shift that overlaps the period and has not ended.

| Indicator | Definition | Denominator / date basis | Empty |
|---|---|---|---|
| Upcoming events | Draft or confirmed events that have not ended | events overlapping the period | 0 |
| Active events | Events with status In progress (set by hand) | events overlapping the period | 0 |
| Status distribution | Events per status | events overlapping the period (ignores the status filter) | "No events" |
| Staffing readiness | Ready open shifts: Team Lead confirmed, no pending answer, and every required duty filled by accepted people | open shifts | "Not available" without open shifts |
| Staffing shortage | Open shifts with a required duty that nobody (accepted or pending) holds; places summed. As on the schedule and event pages: the headcount is a limit, not a requirement | open shifts | 0 |
| Missing Team Leads | Open shifts without a confirmed Team Lead: none named, or not yet accepted | open shifts | 0 |
| Pending responses | Active assignments awaiting an answer | open shifts | 0 |
| Scheduling conflicts | Active assignments with an overlap, declared time off or transport problem and no valid manager decision. Skill and long-duration warnings are not conflicts | open shifts; compared with all of the person's work | 0; "could not be checked" counted separately |
| Reports awaiting review | Submitted work reports | assignments whose planned start is in the period; the total outside it is stated | 0 |
| Missing attendance | Accepted, ended work without a record and without a report awaiting review | planned start in the period | 0 |
| Inactive managers | Draft, confirmed or in-progress events whose responsible manager is inactive | all dates | 0 |
| Availability | Active employees with declared time off in the period, out of all active employees. Not a promise that the others are free | period overlap | 0 |
| Confirmed / tentative workload | Planned time of accepted / unanswered assignments, per person without double counting, summed | clipped to the period | 0 |
| Planned, all | Union of planned time of accepted and pending work, summed per person | clipped to the period | 0 |
| Reported actual | What employees reported: the latest report that is not superseded, including reports confirmed later (as on the performance pages). Not a confirmed figure | clipped to the period | "Nothing reported" |
| Confirmed actual | Manager-confirmed records; transport not counted twice | clipped to the period | "Not recorded", never 0 |
| Planned for recorded work | Planned time of exactly the assignments that have a record: the figure to compare with confirmed actual | clipped to the period | "Not recorded" |
| Completion | Done, still open and not performed, among accepted work that has ended | planned start in the period | 0 |
| Late acceptances / withdrawals | Totals, with the records; never per person or ranked | planned start in the period | 0 |
| Event table hours | Whole event, as on the event page: planned per person; confirmed actual or "Not recorded" | the event | "Not recorded" |
| Equipment readiness | "Equipment integration pending" | - | "Not available" |

## 5. Verification

Offline tests of the definitions, database and HTTP tests (permissions, filters, drill-down counts), browser and
accessibility tests, then the full local run and the full personal database run, both with 20 rounds, with
fingerprints of all tables before and after. No push and no Pull Request before the report is reviewed.

**Result (2026-12-13):**

- Local package run with 20 rounds: all steps passed; dashboard 26 offline and 38 database/HTTP checks.
- Browser and accessibility tests: 58 of 58.
- Personal database, all 14 database suites with 20 rounds: 684 of 684; fingerprints of all 13 tables identical.
- Scheduling verification 256 of 256, security verification 150 of 150.

Full report: [FINAL_IMPLEMENTATION_REPORT.md](FINAL_IMPLEMENTATION_REPORT.md).
