# Telegram bot (PR #3): proposed conflict resolution and integration

**Status (2026-12-13):** decision A and the security requirements (§3) are approved. Still a proposal: nothing has been
merged, resolved or integrated, and each step in §6 needs separate authorization.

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

## 3. Approach and decisions

**This branch's lifecycle stays the only one. The bot becomes a client of its services** and writes nothing to
assignments itself. The scheduling services were built for this: they take an actor and parsed input, not an
HTTP request.

### Approved decisions (user, 2026-12-13)

1. **Only scheduled shift assignments require acceptance or decline.**
2. **Simple tasks send Telegram notifications and keep their existing progress lifecycle**, with no acceptance.
   No schema or business-rule change follows.
3. **Our assignment lifecycle, database fields, scheduling rules, central permissions and audit are the single
   source of truth.** The bot reuses our services and implements no assignment state change of its own.
4. **Two security risks must be closed as part of the integration** (requirements below).

### Security requirements

**Stale buttons must not confirm outdated details.**

- A button is signed over the assignment, the decision, the assignee, the assignment version and the details the
  message showed (times, travel, duty, shift and event title, venue). The webhook recomputes the signature from
  current data; a difference means the button is refused and the current details are sent with new buttons.
- The service receives the expected version and repeats the check inside its transaction, so a change between the
  check and the save is refused too. Details that do not change the assignment version need the same check there
  (a small optional precondition on our service).
- The decline-reason buttons are only offered if the first button is still current, and are signed the same way.
  The `/declinecomment` command must carry the same signed value: an assignment id alone is not enough.

**Forwarded buttons must not let another person respond.**

- The person is identified only by the sender of the Telegram call (never by message text or chat), matched to an
  active account.
- That account must be the assignment's assignee, whatever its role; the manager's "on behalf" path is not
  reachable from the bot. The assignee is read from the database, not from the button.
- Private chats only. A refused press changes nothing and reveals no assignment details.

Tests for both: a press after a schedule, duty, venue or title change; a repeated press; another employee and a
manager pressing a forwarded button; a forged or altered button.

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
| Who may press | Assignee only, private chats only (§3). Our service also lets a manager answer on behalf, so the bot must not reach that path. |
| Buttons | Signed over the current details (§3). Nothing is added to the button text, so it stays within Telegram's 64 bytes. Today buttons never expire. |
| `/schedule` | Use `listOwnSchedule`, so shift times and places are shown (today only due date and status). |
| `/declinecomment` | Same service call, with the signed value of §3; `OTHER` keeps its required comment. |
| Notifications | Accept and Decline buttons only for shift assignments. Simple tasks: a notification without buttons. Also notify on shift assignment, schedule change that needs a new answer, cancellation and reassignment, always after the database change has succeeded. |
| Audit | Remove the decline comment from audit entries (manager-only text must stay in its column). Record delivery failures through the audit allowlist with a code, not the raw error text. |
| `.env.example`, `package.json` | Keep both sides. The two new secrets are set by whoever deploys; `.env` is not changed by this work. |

## 6. Order of work, after approval

1. Tell the bot's developer about the approved decisions.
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
