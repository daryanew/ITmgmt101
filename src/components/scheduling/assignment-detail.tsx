"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { ActionResult, ConfirmDialog, Dialog, EmptyState, Facts, Field, Flag, PageTitle, Panel, ProgressPill, Query, ResponseBadge } from "@/components/ui";
import { useAction, useData, type ActionState } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { formatDuration, formatRange, formatWhen, label } from "@/lib/client/format";
import type { AssignmentDetail, ConflictReview, History, RelatedRecord, TravelCover } from "@/lib/client/types";
import { specializationLabel } from "@/lib/employees/specializations";
import { AttendancePanel } from "./attendance-manager";
import { DeclineDialog, sendAccept } from "./respond-dialogs";

export const PROGRESS_VERBS: Record<string, string> = { TODO: "Move back to not started", IN_PROGRESS: "Mark in progress", DONE: "Mark done" };
export const COVER_TEXT: Record<string, string> = { CONFIRMED: "Transport confirmed", UNCONFIRMED: "Transport not yet confirmed", INVALID: "Transport link no longer covers this travel" };

export function AssignmentManager({ assignmentId }: { assignmentId: string }) {
  const detail = useData<AssignmentDetail>(`/api/assignments/${assignmentId}`);
  return <Query query={detail}>{(data) => <Loaded data={data} />}</Query>;
}

type DialogName = "decline" | "cancel" | "reassign" | "timing" | "end" | null;

function Loaded({ data }: { data: AssignmentDetail }) {
  const { assignment: a, shift, employee, actions, travelCover, reconfirmation } = data;
  const action = useAction();
  const [dialog, setDialog] = useState<DialogName>(null);
  const [progress, setProgress] = useState<{ to: string; reasonRequired: boolean } | null>(null);
  const close = () => setDialog(null);
  const sendProgress = (to: string, reason: string) =>
    action.run(() => api.post(`/api/assignments/${a.id}/progress`, { status: to, expectedVersion: a.version, ...(reason ? { reason } : {}) }), "Progress saved.");

  return (
    <>
      <PageTitle
        detail={
          <>
            {a.status !== "CANCELLED" && <ResponseBadge response={a.responseStatus} />}
            <ProgressPill status={a.status} />
            {a.responseSource === "MANAGER_ON_BEHALF" && <span className="muted">Recorded by a manager</span>}
          </>
        }
        eyebrow="ASSIGNMENT"
        title={employee.displayName}
      >
        <Link className="button-secondary" href={`/schedule/${shift.id}`}>
          Back to the shift
        </Link>
      </PageTitle>
      {!employee.isActive && <div className="stale-box">This account is inactive.</div>}
      {reconfirmation && (
        <div className="note-box">
          The times changed, so a new answer is asked. Before: {formatRange(reconfirmation.previousStartsAt, reconfirmation.previousEndsAt)}.
        </div>
      )}
      <ActionResult action={action} />
      <div className="stack">
        <Panel title={shift.title}>
          <Facts
            items={[
              shift.event
                ? [
                    "Event",
                    <Link className="text-link" href={`/events/${shift.event.id}`} key="event">
                      {shift.event.name}
                    </Link>,
                  ]
                : null,
              ["Planned work", formatRange(a.plannedStartAt, a.plannedEndAt)],
              ["Location", shift.locationLabel ?? "Not set"],
              ["Duty", a.dutySpecialization ? specializationLabel(a.dutySpecialization) : "No duty"],
              ["Team Lead", a.isTeamLead ? "Yes" : "No"],
              a.travelBeforeMinutes ? ["Travel before", formatDuration(a.travelBeforeMinutes * 60_000)] : null,
              a.travelAfterMinutes ? ["Travel after", formatDuration(a.travelAfterMinutes * 60_000)] : null,
              a.respondedAt ? ["Answered", formatWhen(a.respondedAt)] : null,
              a.lateAcceptance ? ["Note", "Late acceptance (no penalty)"] : null,
              a.lateWithdrawal ? ["Note", "Late withdrawal (no penalty)"] : null,
              a.declineReasonCode ? ["Decline reason", label(a.declineReasonCode)] : null,
              a.declineComment ? ["Decline comment", a.declineComment] : null,
              a.cancelReason ? ["Cancellation reason", a.cancelReason] : null,
              ["Profile", <Link className="text-link" href={`/employees/${employee.id}`} key="profile">Open employee profile</Link>],
            ]}
          />
        </Panel>

        <Panel hint="Only what is allowed right now is shown. The server checks every change again." title="Actions">
          <div className="big-actions">
            {actions.accept && (
              <button className="button-primary" disabled={action.pending} onClick={() => void sendAccept(action, a)} type="button">
                Record acceptance
              </button>
            )}
            {actions.decline && (
              <button className="button-secondary" onClick={() => setDialog("decline")} type="button">
                {actions.decline.withdrawal ? "Record withdrawal" : "Record decline"}
              </button>
            )}
            {actions.progress.map((p) => (
              <button
                className="button-secondary"
                disabled={action.pending}
                key={p.to}
                onClick={() => (p.reasonRequired ? setProgress(p) : void sendProgress(p.to, ""))}
                type="button"
              >
                {PROGRESS_VERBS[p.to] ?? label(p.to)}
              </button>
            ))}
            {actions.changeTiming && (
              <button className="button-secondary" onClick={() => setDialog("timing")} type="button">
                Change times and travel
              </button>
            )}
            {actions.adjustEnd && (
              <button className="button-secondary" onClick={() => setDialog("end")} type="button">
                Change the end
              </button>
            )}
            {actions.reassign && (
              <button className="button-secondary" onClick={() => setDialog("reassign")} type="button">
                Reassign
              </button>
            )}
            {actions.cancel && (
              <button className="button-danger" onClick={() => setDialog("cancel")} type="button">
                Cancel assignment
              </button>
            )}
          </div>
          {!actions.accept && !actions.decline && !actions.progress.length && !actions.cancel && !actions.reassign && <EmptyState>Nothing can be changed any more.</EmptyState>}
        </Panel>

        {a.responseStatus === "ACCEPTED" && <AttendancePanel assignmentId={a.id} />}
        {a.status !== "CANCELLED" && a.status !== "NOT_PERFORMED" && a.responseStatus !== "DECLINED" && <Conflicts action={action} assignmentId={a.id} canDecide={actions.decide} />}
        {actions.decide && (a.travelBeforeMinutes > 0 || a.travelAfterMinutes > 0) && <Transport action={action} data={data} />}
        {!actions.decide && (travelCover.before || travelCover.after) && <CoverSummary cover={travelCover} />}
        <HistoryPanel assignmentId={a.id} />
      </div>

      {dialog === "decline" && actions.decline && <DeclineDialog action={action} late={actions.decline.late} onBehalf onClose={close} target={a} withdrawal={actions.decline.withdrawal} />}
      {dialog === "cancel" && (
        <ConfirmDialog
          confirm="Cancel assignment"
          danger
          onClose={close}
          onConfirm={async (cancelReason) => {
            const done = await action.run(() => api.post(`/api/assignments/${a.id}/cancel`, { cancelReason, expectedVersion: a.version }), "Assignment cancelled.");
            if (done) close();
          }}
          pending={action.pending}
          reason={{ label: "Reason", hint: "The employee can read this reason.", required: true }}
          title="Cancel this assignment?"
        >
          <ActionResult action={action} />
        </ConfirmDialog>
      )}
      {progress && (
        <ConfirmDialog
          confirm={PROGRESS_VERBS[progress.to] ?? "Save"}
          onClose={() => setProgress(null)}
          onConfirm={async (reason) => {
            const done = await sendProgress(progress.to, reason);
            if (done) setProgress(null);
          }}
          pending={action.pending}
          reason={{ label: "Reason", hint: "Managers will read this. Do not include medical or other sensitive information.", required: true }}
          title={PROGRESS_VERBS[progress.to] ?? "Change progress"}
        >
          <ActionResult action={action} />
        </ConfirmDialog>
      )}
      {dialog === "timing" && <TimingDialog action={action} data={data} endOnly={false} onClose={close} />}
      {dialog === "end" && <TimingDialog action={action} data={data} endOnly onClose={close} />}
      {dialog === "reassign" && <ReassignDialog action={action} data={data} onClose={close} />}
    </>
  );
}

function related(record: RelatedRecord | undefined) {
  if (!record) return null;
  if (record.kind === "UNAVAILABILITY") return `${label(record.reason)}: ${formatRange(record.startsAt, record.endsAt)}`;
  return `${record.title}${record.startsAt && record.endsAt ? `: ${formatRange(record.startsAt, record.endsAt)}` : ""}`;
}
const recordFor = (map: Record<string, RelatedRecord>, id: string | null) => (id ? map[id.slice(id.indexOf(":") + 1)] : undefined);

const DECISIONS = { VALID: ["good", "Manager decision recorded"], STALE: ["warn", "The earlier decision no longer applies: the facts changed"], NONE: ["info", "No decision"] } as const;

function Conflicts({ assignmentId, canDecide, action }: { assignmentId: string; canDecide: boolean; action: ActionState }) {
  const query = useData<ConflictReview>(`/api/assignments/${assignmentId}/conflicts`);
  const [deciding, setDeciding] = useState<ConflictReview["warnings"][number] | null>(null);
  return (
    <Panel title="Warnings and conflicts">
      <Query query={query}>
        {(data) => (
          <>
            {data.acceptanceBlocked && <div className="error-box">The employee cannot accept until the conflict is resolved or you record a decision.</div>}
            {data.warnings.length === 0 && <EmptyState>No warnings at the moment.</EmptyState>}
            <ul className="plain-list">
              {data.warnings.map((w) => (
                <li className="item" key={`${w.type}${w.relatedId}`}>
                  <div className="row spread">
                    <h3>{label(w.type)}</h3>
                    <Flag tone={DECISIONS[w.decision][0]}>{DECISIONS[w.decision][1]}</Flag>
                  </div>
                  <p>{related(recordFor(data.related, w.relatedId))}</p>
                  {w.acceptanceGating && <p className="muted">Blocks acceptance.</p>}
                  {canDecide && w.overridable && w.decision !== "VALID" && (
                    <button className="button-secondary" onClick={() => setDeciding(w)} style={{ width: "fit-content" }} type="button">
                      Record a decision to allow it
                    </button>
                  )}
                </li>
              ))}
            </ul>
            {data.overrides.length > 0 && (
              <>
                <h3>Decisions</h3>
                <ul className="plain-list">
                  {data.overrides.map((o) => (
                    <li className="item" key={o.id}>
                      <p>
                        <strong>{label(o.warningType)}</strong> · {data.authors[o.createdById] ?? "Manager"} · {formatWhen(o.createdAt)} · {o.valid ? "In force" : "No longer applies"}
                      </p>
                      <p>{o.reason}</p>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </>
        )}
      </Query>
      {deciding && (
        <ConfirmDialog
          confirm="Record decision"
          onClose={() => setDeciding(null)}
          onConfirm={async (reason) => {
            // The fingerprint is of the facts on screen; the server refuses it if they changed.
            await action.run(
              () => api.post(`/api/assignments/${assignmentId}/overrides`, { warningType: deciding.type, relatedId: deciding.relatedId, factsFingerprint: deciding.factsFingerprint, reason }),
              "Decision recorded.",
            );
            setDeciding(null);
          }}
          pending={action.pending}
          reason={{ label: "Why is this acceptable?", hint: "Managers only. The employee sees only that a manager acknowledged the warning.", required: true }}
          title={`Allow: ${label(deciding.type)}`}
        >
          <p>{related(recordFor(query.data?.related ?? {}, deciding.relatedId))}</p>
        </ConfirmDialog>
      )}
    </Panel>
  );
}

function CoverSummary({ cover }: { cover: TravelCover }) {
  return (
    <Panel title="Transport">
      <Facts items={[cover.before ? ["Before", COVER_TEXT[cover.before]] : null, cover.after ? ["After", COVER_TEXT[cover.after]] : null]} />
    </Panel>
  );
}

type EmployeeSchedule = { assignments: Array<{ assignment: { id: string; status: string; responseStatus: string }; shift: { title: string; kind: string; startsAt: string; endsAt: string } }> };

function Transport({ data, action }: { data: AssignmentDetail; action: ActionState }) {
  const a = data.assignment;
  const from = new Date(new Date(a.plannedStartAt).getTime() - 48 * 3_600_000).toISOString();
  const to = new Date(new Date(a.plannedEndAt).getTime() + 48 * 3_600_000).toISOString();
  const schedule = useData<EmployeeSchedule>(`/api/employees/${a.assigneeId}/schedule?from=${from}&to=${to}`);
  const options = (schedule.data?.assignments ?? []).filter(
    (s) => s.shift.kind === "TRANSPORT" && s.assignment.id !== a.id && s.assignment.status !== "CANCELLED" && s.assignment.responseStatus !== "DECLINED",
  );
  const sides = [
    { side: "BEFORE", minutes: a.travelBeforeMinutes, linked: a.travelBeforeCoveredById, state: data.travelCover.before, text: "Travel before" },
    { side: "AFTER", minutes: a.travelAfterMinutes, linked: a.travelAfterCoveredById, state: data.travelCover.after, text: "Travel after" },
  ];
  return (
    <Panel hint="Link travel to this employee's own transport assignment, so the time is not counted twice." title="Transport">
      {sides
        .filter((s) => s.minutes > 0)
        .map((s) => (
          <div className="row" key={s.side}>
            <Field label={`${s.text} (${formatDuration(s.minutes * 60_000)})`}>
              <select
                disabled={action.pending}
                onChange={(e) =>
                  void action.run(
                    () => api.post(`/api/assignments/${a.id}/travel-cover`, { side: s.side, transportAssignmentId: e.target.value || null, expectedVersion: a.version }),
                    "Transport link saved.",
                  )
                }
                value={s.linked ?? ""}
              >
                <option value="">Not linked to transport</option>
                {s.linked && !options.some((o) => o.assignment.id === s.linked) && <option value={s.linked}>Current transport link</option>}
                {options.map((o) => (
                  <option key={o.assignment.id} value={o.assignment.id}>
                    {o.shift.title} ({formatRange(o.shift.startsAt, o.shift.endsAt)})
                  </option>
                ))}
              </select>
            </Field>
            {s.state && <Flag tone={s.state === "CONFIRMED" ? "good" : s.state === "INVALID" ? "bad" : "warn"}>{COVER_TEXT[s.state]}</Flag>}
          </div>
        ))}
    </Panel>
  );
}

function TimingDialog({ data, endOnly, action, onClose }: { data: AssignmentDetail; endOnly: boolean; action: ActionState; onClose: () => void }) {
  const [a] = useState(data.assignment); // version of the values being edited
  const fields = endOnly
    ? (["endOffsetMinutes", "travelAfterMinutes"] as const)
    : (["startOffsetMinutes", "endOffsetMinutes", "travelBeforeMinutes", "travelAfterMinutes"] as const);
  const names = { startOffsetMinutes: "Start later than the shift (min)", endOffsetMinutes: "End later than the shift (min)", travelBeforeMinutes: "Travel before (min)", travelAfterMinutes: "Travel after (min)" };
  const [values, setValues] = useState<Record<string, number>>(() => Object.fromEntries(fields.map((f) => [f, a[f]])));

  async function submit(event: FormEvent) {
    event.preventDefault();
    const body = { expectedVersion: a.version, ...values };
    const done = await action.run(
      () => (endOnly ? api.post<{ effect: string }>(`/api/assignments/${a.id}/end`, body) : api.patch<{ effect: string }>(`/api/assignments/${a.id}/timing`, body)),
      (result) => (result.effect === "RECONFIRM" ? "Saved. The employee must accept the new times." : "Saved."),
    );
    if (done) onClose();
  }

  return (
    <Dialog onClose={onClose} title={endOnly ? "Change the end of ongoing work" : "Change times and travel"}>
      <form className="dialog-form" onSubmit={submit}>
        {!endOnly && a.responseStatus === "ACCEPTED" && <p className="note-box">A change to the working interval asks the employee to accept again.</p>}
        <div className="form-grid">
          {fields.map((f) => (
            <Field hint={f.endsWith("OffsetMinutes") ? "Negative is earlier." : undefined} key={f} label={names[f]}>
              <input min={f.startsWith("travel") ? 0 : undefined} onChange={(e) => setValues((v) => ({ ...v, [f]: Math.round(Number(e.target.value) || 0) }))} step={1} type="number" value={values[f]} />
            </Field>
          ))}
        </div>
        <ActionResult action={action} />
        <div className="form-actions">
          <button className="button-primary" disabled={action.pending} type="submit">
            {action.pending ? "Saving…" : "Save"}
          </button>
          <button className="button-secondary" onClick={onClose} type="button">
            Back
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ReassignDialog({ data, action, onClose }: { data: AssignmentDetail; action: ActionState; onClose: () => void }) {
  const a = data.assignment;
  const team = useData<{ workers: Array<{ id: string; displayName: string; isActive: boolean }> }>("/api/team");
  const [assigneeId, setAssignee] = useState("");
  const [cancelReason, setReason] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    const done = await action.run(() =>
      api.post<{ assignment: { id: string } }>(`/api/assignments/${a.id}/reassign`, {
        expectedVersion: a.version,
        assigneeId,
        ...(cancelReason.trim() ? { cancelReason: cancelReason.trim() } : {}),
        dutySpecialization: a.dutySpecialization,
        isTeamLead: a.isTeamLead,
        startOffsetMinutes: a.startOffsetMinutes,
        endOffsetMinutes: a.endOffsetMinutes,
        travelBeforeMinutes: a.travelBeforeMinutes,
        travelAfterMinutes: a.travelAfterMinutes,
      }),
    );
    if (done) window.location.assign(`/schedule/assignments/${done.assignment.id}`);
  }

  return (
    <Dialog onClose={onClose} title="Reassign">
      <form className="dialog-form" onSubmit={submit}>
        <p>The duty, times and travel are copied to the new person, who is asked to accept.</p>
        <Field label="New person">
          <select onChange={(e) => setAssignee(e.target.value)} required value={assigneeId}>
            <option value="">Choose a team member</option>
            {(team.data?.workers ?? [])
              .filter((w) => w.isActive && w.id !== a.assigneeId)
              .map((w) => (
                <option key={w.id} value={w.id}>
                  {w.displayName}
                </option>
              ))}
          </select>
        </Field>
        {a.responseStatus !== "DECLINED" && (
          <Field hint={`${data.employee.displayName} can read this reason.`} label="Reason (optional)">
            <textarea maxLength={500} onChange={(e) => setReason(e.target.value)} rows={2} value={cancelReason} />
          </Field>
        )}
        <ActionResult action={action} />
        <div className="form-actions">
          <button className="button-primary" disabled={action.pending} type="submit">
            {action.pending ? "Saving…" : "Reassign"}
          </button>
          <button className="button-secondary" onClick={onClose} type="button">
            Back
          </button>
        </div>
      </form>
    </Dialog>
  );
}

const ACTION_NAMES: Record<string, string> = {
  "assignment.create": "Assigned",
  "assignment.respond": "Answer recorded",
  "assignment.status_change": "Progress changed",
  "assignment.manager_complete": "Completed by a manager",
  "assignment.progress_correction": "Progress corrected",
  "assignment.reschedule": "Times changed",
  "assignment.cancel": "Cancelled",
  "assignment.reassign": "Reassigned",
  "assignment.travel_cover": "Transport link changed",
  "assignment.team_lead": "Team Lead changed",
  "scheduling.override": "Manager decision recorded",
};

function HistoryPanel({ assignmentId }: { assignmentId: string }) {
  const [open, setOpen] = useState(false);
  const query = useData<History>(open ? `/api/assignments/${assignmentId}/history` : null);
  return (
    <Panel
      actions={
        <button aria-expanded={open} className="button-secondary" onClick={() => setOpen(!open)} type="button">
          {open ? "Hide" : "Show"}
        </button>
      }
      hint="Managers only."
      title="History"
    >
      {open && (
        <Query query={query}>
          {(data) => (
            <ul className="plain-list">
              {data.entries.map((e) => {
                const d = e.details as Record<string, string>;
                return (
                  <li className="item" key={e.id}>
                    <p>
                      <strong>{ACTION_NAMES[e.action] ?? e.action}</strong> · {data.names[e.actorId] ?? "Account"} · {formatWhen(e.at)}
                    </p>
                    <p className="muted">
                      {[
                        d.from && d.to && `${label(d.from)} → ${label(d.to)}`,
                        d.reasonCode && label(d.reasonCode),
                        d.effect && label(d.effect),
                        d.warningType && label(d.warningType),
                        d.previousStartsAt && d.previousEndsAt && `before: ${formatRange(d.previousStartsAt, d.previousEndsAt)}`,
                        d.toAssigneeId && `to ${data.names[d.toAssigneeId] ?? "another employee"}`,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                    {d.reason && <p>Reason: {d.reason}</p>}
                  </li>
                );
              })}
              {data.entries.length === 0 && <li className="muted">No records.</li>}
            </ul>
          )}
        </Query>
      )}
    </Panel>
  );
}
