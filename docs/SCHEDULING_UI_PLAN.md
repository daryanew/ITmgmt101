# Employee Assignment & Workload UI — implementation plan (DRAFT, awaiting approval)

Branch: `feature/employee-workload-management` at `76612e0`. Planning only: no UI code has been written.
Rules referred to as `§` are in [SCHEDULING_DESIGN.md](SCHEDULING_DESIGN.md).

## 1. What exists today

- Next.js 15 App Router, React 19, plain CSS in one `globals.css` (five colour variables, breakpoints 960 and
  760 px). No UI library, no calendar library, no browser tests.
- Top bar (`AppHeader`) with `MANAGER_NAV` / `WORKER_NAV`. Server pages guard with `requirePagePermission`.
- Employee pages are server-rendered; the Assignments page (`/team`) and "My assignments" are client components
  that call the API. Both handle **legacy tasks only**.
- Every scheduling rule is enforced by the API. No scheduling screen exists.
- Dates are currently formatted in the device's time zone; scheduling must use Asia/Tashkent (§11).
- The Telegram SDK is loaded, but `ready()`/`expand()` run only on the sign-in screen.

## 2. Gaps in the API (needed before or with the screens)

All are **read-only** and need **no schema change**. None edits the Telegram contract draft.

| # | Gap | Why the UI cannot work without it | Proposal |
|---|---|---|---|
| G1 | **No list of a shift's assignments.** Only counts and crew names exist | Monitoring, cancel, reassign, overrides, timing, lead choice all need rows and ids | `GET /api/shifts/[id]/assignments` (manager): manager DTO, names, warning summary, `actions` |
| G2 | No single-assignment read, for either role | Detail pages, reload after 409, links from workload and deactivation | `GET /api/assignments/[id]` (manager), `GET /api/me/assignments/[id]` (own) |
| G3 | No API returns audit records | N9/N11 reasons must be visible to managers | `GET /api/assignments/[id]/history` (`audit.view`, managers only) |
| G4 | Shift list has no staffing state | Calendar badges (under-staffed, no lead, pending, declined) would need one call per shift | `GET /api/shifts?include=staffing` |
| G5 | No manager view of one employee's scheduled work | Choosing transport cover, profile schedule, resolving conflicts | `GET /api/employees/[userId]/schedule?from=&to=` |
| G6 | Warnings and overrides carry ids only | "Overlaps *Main stage, 10:00-14:00*" cannot be shown | Add a `related` summary and override author name to the conflicts response |
| G7 | DTOs do not say whether transport cover is confirmed | §9.3 requires "Transport is not yet confirmed" for managers and the employee | Add `travelCover.before/after`: `CONFIRMED`, `UNCONFIRMED`, `INVALID` |
| G8 | Nothing says which actions are allowed, or that an answer would be late | Otherwise the UI must copy lifecycle and 12-hour rules (D11, N10) | Add `actions` (accept, decline, withdraw, start, complete, …, `withdrawalWouldBeLate`, `acceptanceWouldBeLate`), computed by `lifecycle.ts` |
| G9 | A reconfirmation looks like a new offer | "Time changed, please confirm again" and the old times are required (D10) | Add `reconfirmation: { previousStartsAt, previousEndsAt }`, read from the `assignment.reschedule` audit record. Times only, never reasons |
| G10 | Availability is readable one employee at a time | A team availability view needs N calls | `GET /api/availability?scope=team&from=&to=` (manager) |
| G11 | Employee learns about a blocking conflict only after pressing Accept | Poor experience on a phone | Optional: `acceptanceBlockedBy` (types and own record ids, what the refusal already discloses) |

**Already sufficient:** shift create/edit/cancel, requirements, coverage, recommendations (also the employee
picker), batch creation with returned warnings, override, travel link, team lead, reschedule preview and apply,
timing and end changes, workload (both roles), availability writes, crew, deactivation impact.

**Limits to design around:** creation warnings are known only after saving (U4 allows this); recommendations
ignore individual offsets and travel; no `Idempotency-Key`, so after a lost connection the screen reloads before
allowing a resend; nothing is pushed, so screens refetch on focus.

## 3. Navigation and pages

**Manager** (top bar): Workspace · Schedule · Workload · Employees · Assignments (legacy, unchanged).

| Route | Content |
|---|---|
| `/schedule` | Calendar (week, month, day) and list; filters for status and kind; staffing badges. View and date live in the URL |
| `/schedule/new` | Create shift with requirements, headcount, notes; over-24 h acknowledgement |
| `/schedule/[shiftId]` | Header and actions (edit, cancel, reschedule); coverage; team table with response and progress; lead |
| `/schedule/[shiftId]/add` | Recommendations with reasons; select one or many; duty, offsets, travel, lead per person |
| `/schedule/[shiftId]/reschedule` | Preview (effect per person, warnings, stale overrides, broken covers), then apply |
| `/schedule/assignments/[id]` | Conflicts and overrides, travel and cover, timing and end, answer on behalf, progress, cancel, reassign, history |
| `/workload` | Period picker, team table (cards on mobile), median, ranks, backlog, cover problems |
| `/availability` | Team time off by week; add, edit, delete for an employee |
| `/employees/[userId]` | Adds upcoming schedule and availability; deactivation dialog lists blockers with links |

**Employee** (mobile first): Home · Schedule · Time off · Workload · Profile.

| Route | Content |
|---|---|
| `/` | "Needs your answer" (including reconfirmations), next shift, legacy tasks |
| `/my/schedule` | Agenda by day; upcoming and past (by month), cancelled with reason |
| `/my/assignments/[id]` | Times and travel, place, duty, lead, accept / decline / withdraw, progress, crew |
| `/my/availability` | Own time off; warning when it overlaps assigned work |
| `/my/workload` | Own numbers only, labelled "planned time, not hours worked" |

Routes are role-specific; each has its own server guard. `/my/assignments/[id]` is a stable link a future bot
can open.

**Mobile navigation (decision needed):** at 760 px and below, a fixed bottom tab bar for employees; managers
keep the top bar, which wraps into a scrollable row.

## 4. Components and shared code

- **Data:** `apiClient` (reads `{ error, code, details }` and legacy `fieldErrors`; 401 goes to sign-in),
  `useResource` (loading, error, refetch on focus), `useAction` (pending, disabled buttons, never retries).
- **States:** `Loading`, `EmptyState`, `ErrorState`, `SuccessNotice`, `StaleBanner` ("This changed. Reload") for
  `STALE_VERSION`, `FACTS_CHANGED`, `CONCURRENT_CHANGE`.
- **Status:** `ResponseBadge` (outlined, icon and word) and `ProgressPill` (filled), always labelled, never
  colour alone. "Recorded by a manager" marks on-behalf answers (D5). Late flags are informational.
- **Schedule:** `CalendarWeek`, `CalendarMonth`, `AgendaList`, `ShiftCard`, `CoverageMeter`, `PeriodPicker`.
  Built in-house; no calendar dependency.
- **Forms:** `BusinessDateTimeInput` (Tashkent wall time through `lib/time/business-time`), `ReasonDialog`,
  `ConfirmDialog`, `FieldError`, `WarningList`, `EmployeePicker`.
- **Telegram:** `TelegramViewport` (`ready`, `expand`, stable height, safe areas, Back button). Works unchanged in
  a normal browser.

The UI imports only pure helpers (business time, specialization labels, permissions). It never decides what is
allowed. New styles go into `src/app/scheduling.css`, using the existing variables, to limit merge conflicts.

## 5. Mandatory rules on screen

- Cancelling an assignment or shift: state that **every affected employee reads the reason** (§23.15).
- N9/N11 reason fields state that managers will read them; the text is shown **to managers only** (§14).
- Decline: structured reason, comment required for "Other", no request for medical details (D4).
- Crew: name, lead flag and duty only (N3). Employees never see override reasons (N8), notes or others' workload.
- Time off: a referenced record cannot be deleted; explain why (M1).
- Late withdrawal is never worded as a penalty.
- Transport-not-confirmed and "Team Lead required" notices (§9.3, D6).

## 6. Implementation packages and estimate

Estimates are focused implementation time including tests, excluding your review. They are rough: this
repository has no earlier UI work of this size to compare with.

| Package | Content | Hours |
|---|---|---|
| U0 | API gaps G1-G11 with offline, local database and privacy tests | 6-8 |
| U1 | Foundation: navigation, data hooks, states, badges, time inputs, Telegram viewport, browser test setup | 4-5 |
| U2 | Manager calendar, list, shift create, edit, cancel, requirements, reschedule | 7-9 |
| U3 | Staffing, recommendations, single and batch assignment, team table, lead, cancel, reassign | 7-9 |
| U4 | Assignment detail: conflicts, overrides, travel cover, timing, on-behalf, history | 5-7 |
| U5 | Employee home, schedule, detail, answers, progress, crew, legacy tasks | 6-8 |
| U6 | Time off (both roles), workload (both roles), deactivation warnings, profile additions | 5-6 |
| U7 | Responsive and Mini App pass, accessibility, full regression, remote run, documentation | 4-6 |
| **Total** | | **44-58** |

About 6-8 working days, plus review. Order: U0, U1, then U2-U4 (manager), U5, U6, U7. Each package ends with
local commits and a report. U5 can move before U2 if employees need it first.

## 7. Testing

- **Per package:** `run-tests.mjs package` locally (20 rounds), plus new offline and local database suites for
  U0 (permissions, DTO privacy, another employee's records).
- **Browser tests (decision needed):** add Playwright as a development dependency. Run against the local test
  database with synthetic sessions inserted directly, so the dev sign-in guard is unchanged. Sizes: 1280×800,
  390×844, 360×640. Cover each role's main flows, the stale-data and refusal states, and that pages of the other
  role are refused.
- Without Playwright: scripted page-access checks and a manual checklist. This is weaker.
- **Manual:** a real Telegram client on a phone before acceptance. Browser sizes do not reproduce the Mini App.
- **Personal Supabase:** targeted `integration` run after packages that touch the API; `final` (20 rounds) before
  the Pull Request. That run is **still outstanding from Stage 3**.
- Legacy task screens keep passing the existing suites.

## 8. Risks and team coordination

- **The shared database is not migrated.** These screens cannot work there, so the branch still must not be
  merged. The team needs to decide on the migration before the UI reaches `main`.
- **Shared files:** `app-header.tsx`, `page.tsx`, `layout.tsx`, `globals.css`, `package.json`. Edits stay small.
  At the last fetch, the equipment and Telegram branches had no unmerged commits; fetch again before starting.
- **Telegram Web** (in an iframe) may block the session cookie. Phone and desktop apps are the target; test
  before claiming web support. Authentication is not changed here.
- **Time zone:** every time is shown and entered as Asia/Tashkent and labelled as such.

## 9. Kept for later (not implemented)

- Attendance and performance: the detail page leaves room for actual hours; planned time is never called worked.
- Management dashboard: workload and coverage components take data as input, so they can be reused.
- Telegram bot: stable links and the same APIs; no notifications, bot authentication or webhook.

## 10. Decisions needed before starting

1. Approve the read-only API additions G1-G10 (G11 optional).
2. Allow Playwright as a development dependency (it downloads a browser).
3. Bottom tab bar for employees on phones.
4. Package order: manager first (proposed) or employee first.
5. Interface language: English only, as today.

## 11. Implementation result (2026-12-13)

The full approved scope (G1-G11 and all four packages) is implemented on
`feature/employee-workload-management`, committed locally and not pushed. The shared database is not migrated, so
these screens work only against a database that has the scheduling migrations.

| Who | Page | Purpose |
|---|---|---|
| Manager | `/schedule` | Month, week, day and list; filters; staffing flags |
| Manager | `/schedule/new`, `/schedule/[shiftId]` | Create; details, requirements, Team Lead, cancel, long-shift acknowledgement |
| Manager | `/schedule/[shiftId]/add`, `/reschedule` | Recommendations and batch assignment; preview and apply new times |
| Manager | `/schedule/assignments/[assignmentId]` | Answers on behalf, progress, conflicts and decisions, transport, timing, reassign, cancel, history |
| Manager | `/workload`, `/availability` | Team workload; team time off |
| Manager | `/employees/[userId]` | Adds upcoming shifts and time off; the edit page lists what blocks deactivation |
| Employee | `/` | Needs your answer, next shift, legacy tasks |
| Employee | `/my/schedule`, `/my/assignments/[assignmentId]` | Upcoming and past; one assignment with actions, blockers and crew |
| Employee | `/my/availability`, `/my/workload` | Own time off; own planned time |

Libraries: TanStack Query (loading, refresh on focus, reload after writes, no retries), FullCalendar 6 (MIT) for
month, week and day, Playwright and axe-core for browser tests. The calendar runs in "UTC" and is given Tashkent
wall-clock strings, so the device time zone never applies.

Behaviour worth knowing:

- Edit forms send the version they were opened with. If someone else saved meanwhile, the server refuses and the
  newer data is loaded; nothing is overwritten.
- After a lost connection the screen says the result is unknown, reloads, and does not send again by itself.
- Long lists are never cut short silently: the calendar and the employee home read every page, lists offer "Show more",
  and a page that fails is reported and loaded again only on request.
- A signed-out visitor who opens `/my/assignments/[id]` is sent to sign-in and then lands on the home page, not
  on the assignment. Keeping the address across sign-in needs a change to the sign-in flow and is not done.

## 12. Telegram Mini App: manual acceptance on a phone (not yet done)

Desktop browser emulation cannot prove the Mini App. Before claiming support, check in the Telegram client on a
real phone (Android and iOS if possible), with the app opened from the bot:

1. Sign-in succeeds and the home page fills the screen (no half-height view).
2. The bottom tabs are fully visible above the system gesture area and do not cover buttons.
3. Accept, decline (with reason), withdraw and progress work; the result message is visible.
4. The keyboard does not hide the field being typed in (time off, decline comment).
5. Date and time fields open the native picker and save Tashkent times.
6. Dialogs can be scrolled and closed.
7. Leaving Telegram and returning reloads the data.
8. Light and dark Telegram themes stay readable (the app is light only).

Telegram Web is not claimed: the session cookie inside its frame has not been verified.
