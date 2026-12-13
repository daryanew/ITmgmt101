"use client";

// The employee's own attendance: sending work reports and reading what was
// confirmed. Another person's data and manager comments are never requested.

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { ActionResult, Dialog, EmptyState, Field, Flag, MorePages, PageTitle, Panel, Query } from "@/components/ui";
import { useAction, useData, usePages, type ActionState } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { formatDuration, formatRange, formatWhen, label } from "@/lib/client/format";
import type { OwnAttendance, OwnAttendanceList } from "@/lib/client/types";
import { ValuesFacts, ValuesFields, initialValues, valuesBody } from "./attendance-fields";

function ReportDialog({ attendance: latest, action, onClose }: { attendance: OwnAttendance; action: ActionState; onClose: () => void }) {
  const [attendance] = useState(latest); // what was on screen when the form was opened
  const previous = attendance.reports[0];
  const [values, setValues] = useState(() => initialValues(previous, attendance));
  const [comment, setComment] = useState(previous?.comment ?? "");

  async function submit(event: FormEvent) {
    event.preventDefault();
    const done = await action.run(
      () =>
        api.post(`/api/me/assignments/${attendance.assignmentId}/work-reports`, {
          ...valuesBody(values),
          ...(comment.trim() ? { comment: comment.trim() } : {}),
          expectedReportVersion: attendance.reportVersion,
        }),
      "Report sent. A manager will review it.",
    );
    if (done) onClose();
  }

  return (
    <Dialog onClose={onClose} title={previous ? "Send a corrected report" : "Report your work"}>
      <form className="dialog-form" onSubmit={submit}>
        <p>Enter what actually happened. Your report is confirmed only after a manager reviews it.</p>
        <ValuesFields onChange={setValues} values={values} />
        <Field hint="Managers can read this. Do not include medical details." label="Comment (optional)">
          <textarea maxLength={500} onChange={(e) => setComment(e.target.value)} rows={3} value={comment} />
        </Field>
        <ActionResult action={action} />
        <div className="form-actions">
          <button className="button-primary" disabled={action.pending} type="submit">
            {action.pending ? "Sending…" : "Send report"}
          </button>
          <button className="button-secondary" onClick={onClose} type="button">
            Back
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** On the assignment page, once the work has started and was accepted. */
export function EmployeeAttendancePanel({ attendance }: { attendance: OwnAttendance }) {
  const action = useAction();
  const [open, setOpen] = useState(false);
  const { confirmed, reports, canReport } = attendance;
  const report = reports[0];
  if (!confirmed && !report && !canReport) return null;
  return (
    <Panel title="Attendance">
      {confirmed ? (
        <>
          <p>
            <Flag tone={confirmed.workingMinutes > 0 ? "good" : "bad"}>{label(confirmed.outcome)}</Flag> Confirmed {formatWhen(confirmed.confirmedAt)}
            {confirmed.correctionReason && ` · corrected: ${label(confirmed.correctionReason)}`}
          </p>
          <ValuesFacts
            extra={[confirmed.duplicatedTravelMinutes ? ["Travel counted with your transport shift", formatDuration(confirmed.duplicatedTravelMinutes * 60_000)] : null]}
            values={confirmed}
          />
        </>
      ) : report ? (
        <>
          <p>
            <Flag tone={report.status === "RETURNED" ? "bad" : "warn"}>{label(report.status)}</Flag> Your report, sent {formatWhen(report.submittedAt)}. Not confirmed yet.
          </p>
          {report.status === "RETURNED" && (
            <p className="note-box">
              Returned: {label(report.returnReasonCode ?? "OTHER")}
              {report.returnComment && `. ${report.returnComment}`}
            </p>
          )}
          <ValuesFacts extra={[report.comment ? ["Your comment", report.comment] : null]} values={report} />
        </>
      ) : (
        <p>No report sent and nothing confirmed yet.</p>
      )}
      <ActionResult action={action} />
      {canReport && (
        <div className="big-actions">
          <button
            className={report?.status === "SUBMITTED" ? "button-secondary" : "button-primary"}
            onClick={() => {
              action.clear();
              setOpen(true);
            }}
            type="button"
          >
            {report ? "Send a corrected report" : "Report your work"}
          </button>
        </div>
      )}
      {open && <ReportDialog action={action} attendance={attendance} onClose={() => setOpen(false)} />}
    </Panel>
  );
}

type Item = OwnAttendanceList["items"][number];

function AttendanceItem({ item }: { item: Item }) {
  return (
    <li>
      <Link className="item" href={`/my/assignments/${item.assignmentId}`}>
        <div className="row spread">
          <h3>{item.shiftTitle}</h3>
          {item.confirmed ? (
            <Flag tone={item.confirmed.workingMinutes > 0 ? "good" : "bad"}>{label(item.confirmed.outcome)}</Flag>
          ) : item.report ? (
            <Flag tone={item.report.status === "RETURNED" ? "bad" : "warn"}>{label(item.report.status)}</Flag>
          ) : (
            <Flag tone="info">Not reported</Flag>
          )}
        </div>
        <p>{item.plannedStartAt && item.plannedEndAt && formatRange(item.plannedStartAt, item.plannedEndAt)}</p>
        {item.confirmed && <span className="muted">Confirmed: {formatDuration(item.confirmed.workingMinutes * 60_000)}</span>}
      </Link>
    </li>
  );
}

/** On the home page: finished work that still needs a report. */
export function ReportsToSend() {
  const query = useData<OwnAttendanceList>("/api/me/attendance");
  return (
    <Query query={query}>
      {(data) =>
        data.toSend.length === 0 ? null : (
          <Panel
            actions={
              <Link className="text-link" href="/my/attendance">
                My attendance
              </Link>
            }
            title={`Reports to send (${data.toSend.length})`}
          >
            <ul className="plain-list">
              {data.toSend.map((item) => (
                <AttendanceItem item={item} key={item.assignmentId} />
              ))}
            </ul>
          </Panel>
        )
      }
    </Query>
  );
}

export function MyAttendance() {
  const query = usePages<OwnAttendanceList>("/api/me/attendance?");
  return (
    <>
      <PageTitle detail="Work you accepted that has started. Only confirmed values count as your actual time." eyebrow="ATTENDANCE" title="My attendance">
        <Link className="button-secondary" href="/my/workload">
          My workload
        </Link>
      </PageTitle>
      <Query query={query}>
        {({ pages }) => {
          const items = pages.flatMap((p) => p.items);
          const toSend = pages[0]?.toSend ?? [];
          return (
            <div className="stack">
              {toSend.length > 0 && (
                <Panel title={`Reports to send (${toSend.length})`}>
                  <ul className="plain-list">
                    {toSend.map((item) => (
                      <AttendanceItem item={item} key={item.assignmentId} />
                    ))}
                  </ul>
                </Panel>
              )}
              <Panel title="History">
                {items.length === 0 ? (
                  <EmptyState>No past work yet.</EmptyState>
                ) : (
                  <ul className="plain-list">
                    {items.map((item) => (
                      <AttendanceItem item={item} key={item.assignmentId} />
                    ))}
                  </ul>
                )}
                <MorePages query={query} />
              </Panel>
            </div>
          );
        }}
      </Query>
    </>
  );
}
