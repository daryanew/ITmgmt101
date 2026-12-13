# Telegram bot (PR #3): proposed conflict resolution and integration

**Status (2026-12-13):** proposal only. Nothing has been merged, resolved or integrated. Each step below needs
separate approval.

## 1. Situation

- `origin/main` contains the Telegram bot (PR #3, commit `c3073f7`). Both branches start from `abf7584`.
- A trial merge in memory (`git merge-tree`, no file changed) reports **8 conflicting files**.
- **Shared database:** the bot's developer confirmed that she made no change to the shared Supabase database. She
  only validated her local Prisma schema and tried a schema comparison, which did not succeed. This is her
  statement; the shared database was not accessed to check it.

## 2. Why this is more than a text conflict

Both branches added answers to assignments, in different ways.

| Topic | This branch | Bot branch |
|---|---|---|
| What can be accepted or declined | Shift assignments | Simple tasks (assignments without a shift) |
| Columns | `responseStatus` (enum `AssignmentResponse`), `declineReasonCode`, source, actor, version, late flags | `responseStatus` (enum `AssignmentResponseStatus`), `declineReason` |
| Rules | Conflict gating, override validity, withdrawal, reconfirmation after a schedule change, locks, stale version refused | Answer while pending |
| Cancelling | Own action with a reason | `CANCELLED` as an ordinary status |

Merged as it is, the bot branch would **not work on our database**:

1. It creates every simple task with `responseStatus = PENDING`. The constraint `Assignment_lifecycle_chk`
   requires `NOT_REQUIRED` for assignments without a shift, so creating a task would fail.
2. It offers `CANCELLED` as a status. The database requires cancellation time, author and reason with it.
3. It writes `declineReason`, which does not exist here.

## 3. Recommendation

**This branch's lifecycle stays the only one. The bot becomes a client of its services** and writes nothing to
assignments itself. The scheduling services were built for this: they take an actor and parsed input, not an
HTTP request.

### One decision needed first

Should **simple tasks** also ask for accept and decline?

- **A (recommended): no.** The bot asks for answers on shift assignments; for simple tasks it only sends
  notifications. No schema or business-rule change.
- **B: yes.** Needs a new migration that loosens `Assignment_lifecycle_chk` and new rules for conflicts,
  reassignment and history of task answers. It should be designed and approved separately.

The rest of this document assumes A.

## 4. The eight conflicting files

| File | Resolution |
|---|---|
| `prisma/schema.prisma` | Keep ours completely. Drop the bot's two enums and four fields; its `CANCELLED` value already exists here. |
| `src/app/api/assignments/[id]/respond/route.ts` | Keep ours (shared service, strict body, version check). |
| `src/app/api/assignments/[id]/route.ts` | Keep our `GET` and status `PATCH`. Add the bot's edit of title, description, assignee and due date, **for simple tasks only** (a shift assignment is reassigned through the scheduling flow). Send notifications after a successful change. |
| `src/app/api/me/schedule/route.ts` | Keep ours (date range, paging, allowed actions). The bot's version returns every assignment without them. |
| `src/lib/assignments/service.ts` | Keep ours. Port `updateAssignment` with our lock order, `shiftId IS NULL`, no edit of cancelled tasks and our audit format. Do not port its `respondToAssignment` or `PENDING` on creation. |
| `src/lib/assignments/validation.ts` | Keep ours (it refuses scheduling fields). Add `parseAssignmentUpdate`. |
| `src/components/team-workspace.tsx` | Start from ours (cancel with reason, read-only cancelled tasks). Add the bot's edit form. Leave out `CANCELLED` in the status list. |
| `src/lib/operations-types.ts` | Keep ours (`CANCELLED` is shown but cannot be chosen). |

## 5. Bot files that merge cleanly but must be adapted

| Area | Change |
|---|---|
| Webhook, accept and decline | Call `respondToAssignment` from `lib/scheduling/response-service`. Show the person its refusal (conflict needs a manager decision, shift cancelled, already answered) instead of "please try again". |
| Who may press | Require that the person pressing **is the assignee**. Our service also lets a manager answer on behalf, so without this a manager pressing a forwarded button would answer for the employee. Handle private chats only. |
| Buttons | Include the assignment version, so a button sent before a schedule change cannot accept the new times. Telegram allows 64 bytes: shorten the reason codes inside the button. Today buttons never expire. |
| `/schedule` | Use `listOwnSchedule`, so shift times and places are shown (today only due date and status). |
| `/declinecomment` | Same service call; `OTHER` keeps its required comment. |
| Notifications | Accept and Decline buttons only for shift assignments. Also notify on shift assignment, schedule change that needs a new answer, cancellation and reassignment, always after the database change has succeeded. |
| Audit | Remove the decline comment from audit entries (manager-only text must stay in its column). Record delivery failures through the audit allowlist with a code, not the raw error text. |
| `.env.example`, `package.json` | Keep both sides. The two new secrets are set by whoever deploys; `.env` is not changed by this work. |

## 6. Order of work, after approval

1. Agree decision A or B with the bot's developer.
2. Merge `origin/main` into an integration branch made from this branch; resolve as in §4. No change to `main`.
3. Adapt the bot (§5).
4. Test: our whole regression unchanged, plus webhook tests with a fake Telegram (wrong secret, unknown and
   inactive account, another person's button, old version, repeated delivery, conflict gating).
5. Test with a real test bot and a phone, on the personal database.
6. Open the Pull Request for team review.

Migrating the shared database stays a separate step with its own SQL approval. No bot code needs a new table.

## 7. Still to be agreed by the team

- The bot identifies an employee by the Telegram id in a webhook call protected by a secret header. This sign-in
  design was not part of an approved design yet and should be confirmed.
- Who registers the webhook and keeps the secrets, and on which deployment.
