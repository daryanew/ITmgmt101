"use client";

// Manager screens: review reports, record and correct attendance, and the
// queues. Every change is checked again by the server.

import Link from "next/link";
import { useState, type FormEvent, type ReactNode } from "react";
import { ActionResult, Dialog, EmptyState, Field, Flag, MorePages, PageTitle, Panel, Query } from "@/components/ui";
import { useAction, useData, usePages, type ActionState } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { ATTENDANCE_OUTCOMES, CORRECTION_REASONS, RETURN_REASONS, formatDuration, formatRange, formatWhen, label, today } from "@/lib/client/format";
import type { AttendanceQueueList, ManagerAttendance, TeamPerformance } from "@/lib/client/types";
import { Avatar } from "@/components/ui/avatar";
import { AttendanceCharts, teamFigures } from "./attendance-summary";
import { periodText } from "./period";
import { ValuesFacts, ValuesFields, initialValues, valuesBody, type StoredValues } from "./attendance-fields";

const attendedOutcome = (outcome: string) => outcome === "FULL_ATTENDANCE" || outcome === "PARTIAL_ATTENDANCE";
type Report = ManagerAttendance["reports"][number];

function Options({ codes }: { codes: readonly string[] }) {
  return (
    <>
      {codes.map((code) => (
        <option key={code} value={code}>
          {label(code)}
        </option>
      ))}
    </>
  );
}

function DialogForm({ title, confirm, action, onClose, onSubmit, blocked, children }: { title: string; confirm: string; action: ActionState; onClose: () => void; onSubmit: () => Promise<unknown>; blocked?: boolean; children: ReactNode }) {
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (await onSubmit()) onClose();
  }
  return (
    <Dialog onClose={onClose} title={title}>
      <form className="dialog-form" onSubmit={submit}>
        {children}
        <ActionResult action={action} />
        <div className="form-actions">
          <button className="button-primary" disabled={action.pending || blocked} type="submit">
            {action.pending ? "Saving…" : confirm}
          </button>
          <button className="button-secondary" onClick={onClose} type="button">
            Back
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function ApproveDialog({ report, version, action, onClose }: { report: Report; version: number; action: ActionState; onClose: () => void }) {
  const [target] = useState({ id: report.id, version });
  const [outcome, setOutcome] = useState("FULL_ATTENDANCE");
  return (
    <DialogForm
      action={action}
      confirm="Approve"
      onClose={onClose}
      onSubmit={() => action.run(() => api.post(`/api/work-reports/${target.id}/review`, { decision: "APPROVE", outcome, expectedAssignmentVersion: target.version }), "Attendance confirmed.")}
      title="Approve the report"
    >
      <p>The reported values become the confirmed attendance.</p>
      <Field label="Outcome">
        <select onChange={(e) => setOutcome(e.target.value)} value={outcome}>
          <Options codes={ATTENDANCE_OUTCOMES.filter(attendedOutcome)} />
        </select>
      </Field>
    </DialogForm>
  );
}

function ReturnDialog({ report, action, onClose }: { report: Report; action: ActionState; onClose: () => void }) {
  const [id] = useState(report.id);
  const [returnReasonCode, setReason] = useState("");
  const [returnComment, setComment] = useState("");
  return (
    <DialogForm
      action={action}
      confirm="Return report"
      onClose={onClose}
      onSubmit={() =>
        action.run(
          () => api.post(`/api/work-reports/${id}/review`, { decision: "RETURN", returnReasonCode, ...(returnComment.trim() ? { returnComment: returnComment.trim() } : {}) }),
          "Report returned to the employee.",
        )
      }
      title="Return the report"
    >
      <Field label="Why">
        <select onChange={(e) => setReason(e.target.value)} required value={returnReasonCode}>
          <option value="">Choose a reason</option>
          <Options codes={RETURN_REASONS} />
        </select>
      </Field>
      <Field hint="The employee will read this." label={returnReasonCode === "OTHER" ? "Comment" : "Comment (optional)"}>
        <textarea maxLength={500} onChange={(e) => setComment(e.target.value)} required={returnReasonCode === "OTHER"} rows={3} value={returnComment} />
      </Field>
    </DialogForm>
  );
}

/**
 * Records, corrects, or approves a report with changes. When a correction gives
 * a place back, the manager ticks what that means for the Team Lead and the
 * headcount; the tick is valid only for the situation shown.
 */
function ValuesDialog({ data: latest, mode, action, onClose }: { data: ManagerAttendance; mode: "record" | "correct" | "review"; action: ActionState; onClose: () => void }) {
  const [data] = useState(latest); // versions of what is being edited
  const { assignment } = data;
  const report = data.reports[0];
  const stored: StoredValues | null | undefined = mode === "correct" ? data.record : mode === "review" ? report : null;
  const [outcome, setOutcome] = useState<string>(mode === "correct" && data.record ? data.record.outcome : "FULL_ATTENDANCE");
  const [values, setValues] = useState(() => initialValues(stored, assignment));
  const [reason, setReason] = useState("");
  const [comment, setComment] = useState("");
  const [leadSeen, setLeadSeen] = useState<string | null | undefined>(undefined);
  const [overFull, setOverFull] = useState(false);

  // Read from the latest data, so a change made meanwhile clears the tick.
  const returning = mode === "correct" && latest.assignment.status === "NOT_PERFORMED" && attendedOutcome(outcome);
  const otherLead = latest.reclaim?.otherLead ?? null;
  const askLead = returning && latest.assignment.isTeamLead;
  const askFull = returning && latest.reclaim?.shiftFull === true;
  const leadConfirmed = leadSeen === (otherLead?.assignmentId ?? null);
  const times = attendedOutcome(outcome) ? valuesBody(values) : {};

  function send() {
    if (mode === "review") {
      return action.run(
        () => api.post(`/api/work-reports/${report.id}/review`, { decision: "CORRECT", outcome, ...times, expectedAssignmentVersion: assignment.version }),
        "Attendance confirmed with your changes.",
      );
    }
    return action.run(
      () =>
        api.put<{ changed: boolean }>(`/api/assignments/${assignment.id}/attendance`, {
          outcome,
          ...times,
          expectedAssignmentVersion: assignment.version,
          expectedRecordVersion: data.record?.version ?? null,
          ...(mode === "correct" && reason ? { correctionReason: reason } : {}),
          ...(mode === "correct" && comment.trim() ? { correctionComment: comment.trim() } : {}),
          ...(askLead ? { confirmTeamLead: leadConfirmed, expectedLeadAssignmentId: otherLead?.assignmentId ?? null } : {}),
          ...(askFull ? { confirmOverHeadcount: overFull } : {}),
        }),
      (result) => (result.changed ? "Attendance saved." : "Nothing changed."),
    );
  }

  return (
    <DialogForm
      action={action}
      blocked={(askLead && !leadConfirmed) || (askFull && !overFull)}
      confirm={mode === "record" ? "Record attendance" : mode === "correct" ? "Save correction" : "Confirm with changes"}
      onClose={onClose}
      onSubmit={send}
      title={mode === "record" ? "Record attendance" : mode === "correct" ? "Correct attendance" : "Correct the report"}
    >
      {mode === "review" && <p className="note-box">The employee’s report stays as they sent it; your values become the confirmed attendance.</p>}
      <Field label="Outcome">
        <select onChange={(e) => setOutcome(e.target.value)} value={outcome}>
          <Options codes={ATTENDANCE_OUTCOMES} />
        </select>
      </Field>
      {attendedOutcome(outcome) ? (
        <ValuesFields onChange={setValues} values={values} />
      ) : (
        <p className="note-box">No times are recorded. The assignment becomes “Not performed” and its place on the shift is freed.</p>
      )}
      {mode === "correct" && (
        <>
          <Field label="Correction reason">
            <select onChange={(e) => setReason(e.target.value)} required value={reason}>
              <option value="">Choose a reason</option>
              <Options codes={CORRECTION_REASONS} />
            </select>
          </Field>
          <Field hint="Managers only. Earlier values stay in the history." label={reason === "OTHER" ? "Comment" : "Comment (optional)"}>
            <textarea maxLength={500} onChange={(e) => setComment(e.target.value)} required={reason === "OTHER"} rows={2} value={comment} />
          </Field>
        </>
      )}
      {askLead && (
        <label className="checkbox">
          <input checked={leadConfirmed} onChange={(e) => setLeadSeen(e.target.checked ? (otherLead?.assignmentId ?? null) : undefined)} type="checkbox" />
          {otherLead
            ? ` ${otherLead.employeeName} is Team Lead now and stays so. ${assignment.employeeName} returns without leading.`
            : ` ${assignment.employeeName} becomes Team Lead of this shift again.`}
        </label>
      )}
      {askFull && (
        <label className="checkbox">
          <input checked={overFull} onChange={(e) => setOverFull(e.target.checked)} type="checkbox" />
          {" The shift is already full. This person worked as well; nobody else is changed."}
        </label>
      )}
    </DialogForm>
  );
}

type Open = "record" | "correct" | "review" | "approve" | "return" | null;

const BLOCKERS: Record<string, string> = {
  NOT_SCHEDULED: "Attendance applies to shifts only.",
  NOT_ACCEPTED: "Attendance applies to accepted work only.",
  CANCELLED: "This assignment is cancelled.",
  NOT_STARTED: "The work has not started yet.",
};

/** On a manager's assignment page. */
export function AttendancePanel({ assignmentId }: { assignmentId: string }) {
  const query = useData<ManagerAttendance>(`/api/assignments/${assignmentId}/attendance`);
  const action = useAction();
  const [open, setOpen] = useState<Open>(null);
  const start = (next: Open) => {
    action.clear();
    setOpen(next);
  };
  const close = () => setOpen(null);
  const button = (next: Open, text: string, primary = false) => (
    <button className={primary ? "button-primary" : "button-secondary"} onClick={() => start(next)} type="button">
      {text}
    </button>
  );

  return (
    <Panel title="Attendance">
      <Query query={query}>
        {(data) => {
          const { record, reports, revisions, blocker, names } = data;
          const pending = reports[0]?.status === "SUBMITTED" ? reports[0] : null;
          const who = (id: string | null) => (id ? (names[id] ?? data.assignment.employeeName) : "");
          return (
            <>
              {record ? (
                <>
                  <p>
                    <Flag tone={record.workingMinutes > 0 ? "good" : "bad"}>{label(record.outcome)}</Flag> {label(record.source)} · confirmed by {who(record.confirmedById)}, {formatWhen(record.confirmedAt)}
                  </p>
                  <ValuesFacts
                    extra={[record.duplicatedTravelMinutes ? ["Travel already in confirmed transport", formatDuration(record.duplicatedTravelMinutes * 60_000)] : null]}
                    values={record}
                  />
                </>
              ) : blocker ? (
                <EmptyState>{BLOCKERS[blocker]}</EmptyState>
              ) : pending ? (
                <p className="note-box">{data.assignment.employeeName} sent a report. It is not confirmed until you decide.</p>
              ) : (
                <EmptyState>Not recorded. This does not mean absent or zero hours.</EmptyState>
              )}
              {pending && (
                <>
                  <ValuesFacts extra={[["Sent", formatWhen(pending.submittedAt)], pending.comment ? ["Employee's comment", pending.comment] : null]} values={pending} />
                  <div className="big-actions">
                    {button("approve", "Approve", true)}
                    {button("review", "Correct and confirm")}
                    {button("return", "Return to employee")}
                  </div>
                </>
              )}
              {!pending && !blocker && <div className="big-actions">{record ? button("correct", "Correct attendance") : button("record", "Record attendance", true)}</div>}
              <ActionResult action={action} />

              {reports.length > 0 && (
                <details>
                  <summary>Reports ({reports.length})</summary>
                  <ul className="plain-list">
                    {reports.map((r) => (
                      <li className="item" key={r.id}>
                        <p>
                          <strong>Version {r.version}</strong> · {label(r.status)} · sent {formatWhen(r.submittedAt)}
                        </p>
                        <p>
                          {formatRange(r.actualStartAt, r.actualEndAt)} · breaks {r.breakMinutes} min · travel {r.travelBeforeMinutes}+{r.travelAfterMinutes} min
                        </p>
                        {r.comment && <p>Comment: {r.comment}</p>}
                        {r.reviewedAt && (
                          <p className="muted">
                            Reviewed by {who(r.reviewedById)}, {formatWhen(r.reviewedAt)}
                            {r.returnReasonCode && ` · returned: ${label(r.returnReasonCode)}`}
                            {r.returnComment && ` · ${r.returnComment}`}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {revisions.length > 0 && (
                <details>
                  <summary>Attendance history ({revisions.length})</summary>
                  <ul className="plain-list">
                    {revisions.map((r) => {
                      const v = r.values as { outcome: string; workingMinutes: number; teamLeadReleased: boolean };
                      return (
                        <li className="item" key={r.revision}>
                          <p>
                            <strong>{label(v.outcome)}</strong> · {formatDuration(v.workingMinutes * 60_000)} · {who(r.actorId)}, {formatWhen(r.at)}
                          </p>
                          {r.correctionReason && (
                            <p className="muted">
                              Correction: {label(r.correctionReason)}
                              {r.correctionComment && ` · ${r.correctionComment}`}
                            </p>
                          )}
                          {v.teamLeadReleased && <p className="muted">Team Lead was not restored: someone else leads.</p>}
                        </li>
                      );
                    })}
                  </ul>
                </details>
              )}

              {open === "approve" && pending && <ApproveDialog action={action} onClose={close} report={pending} version={data.assignment.version} />}
              {open === "return" && pending && <ReturnDialog action={action} onClose={close} report={pending} />}
              {(open === "record" || open === "correct" || open === "review") && <ValuesDialog action={action} data={data} mode={open} onClose={close} />}
            </>
          );
        }}
      </Query>
    </Panel>
  );
}

const QUEUES = [
  ["review", "To review", "No report is waiting for review."],
  ["unrecorded", "Not recorded", "Attendance of all finished work is recorded."],
  ["recorded", "Recorded", "Nothing recorded yet."],
] as const;

function QueueList({ queue, empty }: { queue: string; empty: string }) {
  const query = usePages<AttendanceQueueList>(`/api/attendance?queue=${queue}`);
  return (
    <Query query={query}>
      {({ pages }) => {
        const items = pages.flatMap((p) => p.items);
        return (
          <>
            {items.length === 0 && !query.hasNextPage ? (
              <EmptyState>{empty}</EmptyState>
            ) : (
              <ul className="plain-list">
                {items.map((item) => (
                  <li key={item.assignmentId}>
                    <Link className="item queue-row" href={`/schedule/assignments/${item.assignmentId}`}>
                        <span className="person">
                          <Avatar name={item.employeeName} />
                          <h3>{item.employeeName}</h3>
                        </span>
                      <p>{item.shiftTitle}</p>
                      <p>{item.plannedStartAt && item.plannedEndAt && formatRange(item.plannedStartAt, item.plannedEndAt)}</p>
                        {item.confirmed ? (
                          <Flag tone={item.confirmed.workingMinutes > 0 ? "good" : "bad"}>{label(item.confirmed.outcome)}</Flag>
                        ) : item.report ? (
                          <Flag>{label(item.report.status)}</Flag>
                        ) : (
                          <Flag tone="info">Not recorded</Flag>
                        )}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
            <MorePages query={query} />
          </>
        );
      }}
    </Query>
  );
}

/** The current month at a glance, from the performance report. */
function MonthSummary() {
  const report = useData<TeamPerformance>(`/api/performance?period=month&date=${today()}`);
  return (
    <Panel
      actions={
        <Link className="text-link" href="/performance">
          Details by person
        </Link>
      }
      title="This month"
    >
      <Query query={report}>
        {(data) => (
          <>
            <p className="muted">{periodText(data.period)}</p>
            <AttendanceCharts figures={teamFigures(data)} />
          </>
        )}
      </Query>
    </Panel>
  );
}

export function AttendanceQueues() {
  const [queue, setQueue] = useState<string>("review");
  const current = QUEUES.find(([key]) => key === queue) ?? QUEUES[0];
  return (
    <>
      <PageTitle detail="Reports to review and finished work without confirmed attendance." eyebrow="ATTENDANCE" title="Attendance">
        <Link className="button-secondary" href="/performance">
          Performance
        </Link>
      </PageTitle>
      <div className="toolbar">
        <div aria-label="Queue" className="segmented" role="group">
          {QUEUES.map(([key, text]) => (
            <button aria-pressed={queue === key} key={key} onClick={() => setQueue(key)} type="button">
              {text}
            </button>
          ))}
        </div>
      </div>
      <div className="stack">
        <Panel title={current[1]}>
          <QueueList empty={current[2]} key={queue} queue={queue} />
        </Panel>
        <MonthSummary />
      </div>
    </>
  );
}
