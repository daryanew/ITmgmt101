"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { ActionResult, ConfirmDialog, Dialog, EmptyState, Facts, Flag, Field, PageTitle, Panel, ProgressPill, Query, ResponseBadge } from "@/components/ui";
import { useAction, useData } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { formatRange, label } from "@/lib/client/format";
import type { Coverage, Requirement, Shift, ShiftAssignmentRow } from "@/lib/client/types";
import { specializationLabel } from "@/lib/employees/specializations";
import { RequirementRows, ShiftForm } from "./shift-form";

type ShiftResponse = { shift: Shift; activeAssignmentCount: number };

export function ShiftDetail({ shiftId }: { shiftId: string }) {
  const shift = useData<ShiftResponse>(`/api/shifts/${shiftId}`);
  const rows = useData<{ assignments: ShiftAssignmentRow[] }>(`/api/shifts/${shiftId}/assignments`);
  const coverage = useData<Coverage>(`/api/shifts/${shiftId}/staffing`);
  return <Query query={shift}>{(data) => <Loaded activeCount={data.activeAssignmentCount} coverage={coverage} rows={rows} shift={data.shift} />}</Query>;
}

type LoadedProps = {
  shift: Shift;
  activeCount: number;
  rows: ReturnType<typeof useData<{ assignments: ShiftAssignmentRow[] }>>;
  coverage: ReturnType<typeof useData<Coverage>>;
};

function Loaded({ shift, activeCount, rows, coverage }: LoadedProps) {
  const action = useAction();
  const [dialog, setDialog] = useState<"edit" | "cancel" | "ack" | "requirements" | null>(null);
  const open = shift.status === "PLANNED";
  const close = () => setDialog(null);
  const needsAck = open && shift.longDuration !== null && !shift.longDuration.acknowledged;

  return (
    <>
      <PageTitle
        detail={
          <>
            <span>{formatRange(shift.startsAt, shift.endsAt)}</span>
            {shift.status === "CANCELLED" && <Flag tone="bad">Cancelled</Flag>}
          </>
        }
        eyebrow="SHIFT"
        title={shift.title}
      >
        <Link className="button-secondary" href="/schedule">
          All shifts
        </Link>
        {open && (
          <>
            <button className="button-secondary" onClick={() => setDialog("edit")} type="button">
              Edit details
            </button>
            <Link className="button-secondary" href={`/schedule/${shift.id}/reschedule`}>
              Change times
            </Link>
            <button className="button-danger" onClick={() => setDialog("cancel")} type="button">
              Cancel shift
            </button>
          </>
        )}
      </PageTitle>
      <ActionResult action={action} />
      {needsAck && (
        <div className="stale-box">
          <span>This shift is longer than 24 hours. People can be assigned once that is acknowledged.</span>
          <button className="button-primary" onClick={() => setDialog("ack")} type="button">
            Acknowledge
          </button>
        </div>
      )}
      <div className="stack">
        <Panel title="Details">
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
              ["Location", shift.locationLabel ?? "Not set"],
              ["Kind", label(shift.kind)],
              ["Complexity", label(shift.complexity)],
              ["Headcount", shift.headcount ?? "No limit set"],
              shift.notes ? ["Notes (managers only)", shift.notes] : null,
              shift.cancelReason ? ["Cancellation reason", shift.cancelReason] : null,
              shift.longDuration?.reason ? ["Long shift acknowledged because", shift.longDuration.reason] : null,
            ]}
          />
        </Panel>

        <Panel
          actions={
            open && (
              <button className="button-secondary" onClick={() => setDialog("requirements")} type="button">
                Edit requirements
              </button>
            )
          }
          title="Staffing"
        >
          <Query query={coverage}>{(data) => <CoverageTable coverage={data} rows={rows.data?.assignments ?? []} shift={shift} />}</Query>
        </Panel>

        <Panel
          actions={
            open && (
              <Link className="button-primary" href={`/schedule/${shift.id}/add`}>
                Add people
              </Link>
            )
          }
          title="Assignments"
        >
          <Query query={rows}>
            {(data) =>
              data.assignments.length === 0 ? (
                <EmptyState>Nobody is assigned yet.</EmptyState>
              ) : (
                <ul className="plain-list">
                  {data.assignments.map((row) => (
                    <AssignmentRow key={row.assignment.id} row={row} />
                  ))}
                </ul>
              )
            }
          </Query>
        </Panel>
      </div>

      {dialog === "edit" && (
        <Dialog onClose={close} title="Edit shift">
          <ShiftForm onDone={close} shift={shift} />
        </Dialog>
      )}
      {dialog === "requirements" && <RequirementsDialog onClose={close} shift={shift} />}
      {dialog === "cancel" && (
        <ConfirmDialog
          confirm="Cancel the shift"
          danger
          onClose={close}
          onConfirm={async (cancelReason) => {
            const done = await action.run(() => api.post(`/api/shifts/${shift.id}/cancel`, { expectedVersion: shift.version, cancelReason }), "Shift cancelled.");
            if (done) close();
          }}
          pending={action.pending}
          reason={{ label: "Reason", hint: "The affected employees can read this reason.", required: true }}
          title="Cancel this shift?"
        >
          <p>
            {activeCount} active {activeCount === 1 ? "assignment is" : "assignments are"} cancelled with it. This cannot be undone.
          </p>
          <ActionResult action={action} />
        </ConfirmDialog>
      )}
      {dialog === "ack" && (
        <ConfirmDialog
          confirm="Acknowledge"
          onClose={close}
          onConfirm={async (reason) => {
            const done = await action.run(() => api.post(`/api/shifts/${shift.id}/long-duration-ack`, { expectedVersion: shift.version, reason }), "Long duration acknowledged.");
            if (done) close();
          }}
          pending={action.pending}
          reason={{ label: "Why is it this long?", hint: "Kept with the shift. Managers only.", required: true }}
          title="Acknowledge a shift over 24 hours"
        >
          <ActionResult action={action} />
        </ConfirmDialog>
      )}
    </>
  );
}

function CoverageTable({ coverage, rows, shift }: { coverage: Coverage; rows: ShiftAssignmentRow[]; shift: Shift }) {
  const action = useAction();
  const { headcount, teamLead, requirements } = coverage;
  const eligible = rows.filter((r) => r.actions.lead);
  const [choice, setChoice] = useState<string | null>(null);
  const current = teamLead.assignmentId ?? "";
  const selected = choice ?? current;

  async function saveLead(event: FormEvent) {
    event.preventDefault();
    const done = await action.run(
      () => api.post(`/api/shifts/${shift.id}/team-lead`, { assignmentId: selected || null, expectedLeadAssignmentId: teamLead.assignmentId }),
      "Team Lead saved.",
    );
    if (done) setChoice(null);
  }

  return (
    <div className="stack">
      <p className="row">
        <Flag tone="good">{headcount.confirmed} confirmed</Flag>
        <Flag tone="info">{headcount.tentative} awaiting answer</Flag>
        {headcount.limit !== null && <span className="muted">{headcount.freePlaces} free of {headcount.limit} places</span>}
      </p>
      {requirements.length === 0 ? (
        <p className="muted">No specialization requirements.</p>
      ) : (
        <div aria-label="Requirements by duty" className="table-scroll" role="region" tabIndex={0}>
          <table className="data-table">
            <thead>
              <tr>
                <th scope="col">Specialization</th>
                <th scope="col">Needed</th>
                <th scope="col">Confirmed</th>
                <th scope="col">Awaiting</th>
                <th scope="col">Gap</th>
              </tr>
            </thead>
            <tbody>
              {requirements.map((r) => (
                <tr key={r.specialization}>
                  <th scope="row">{specializationLabel(r.specialization)}</th>
                  <td>{r.required}</td>
                  <td>{r.confirmed}</td>
                  <td>{r.tentative}</td>
                  <td>
                    {r.remaining > 0 ? (
                      <Flag tone="bad">{r.remaining} more needed</Flag>
                    ) : r.confirmed < r.required ? (
                      <Flag>Filled, awaiting answers</Flag>
                    ) : (
                      <Flag tone="good">Covered</Flag>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {teamLead.status !== "CONFIRMED" && (
        <p className="note-box">{teamLead.status === "REQUIRED" ? "Team Lead required: none is chosen yet." : "The chosen Team Lead has not yet confirmed."}</p>
      )}
      {shift.status === "PLANNED" && (
        <form className="row" onSubmit={saveLead}>
          <Field label="Team Lead">
            <select onChange={(e) => setChoice(e.target.value)} value={selected}>
              <option value="">No Team Lead</option>
              {eligible.map((r) => (
                <option key={r.assignment.id} value={r.assignment.id}>
                  {r.assignment.assigneeName}
                </option>
              ))}
            </select>
          </Field>
          <button className="button-secondary" disabled={action.pending || selected === current} type="submit">
            Save Team Lead
          </button>
        </form>
      )}
      <ActionResult action={action} />
    </div>
  );
}

function AssignmentRow({ row }: { row: ShiftAssignmentRow }) {
  const a = row.assignment;
  const cover = [row.travelCover.before, row.travelCover.after];
  return (
    <li>
      <Link className="item" href={`/schedule/assignments/${a.id}`}>
        <div className="row spread">
          <h3>
            {a.assigneeName}
            {a.isTeamLead && " · Team Lead"}
          </h3>
          <span className="row">
            {a.status !== "CANCELLED" && <ResponseBadge response={a.responseStatus} />}
            <ProgressPill status={a.status} />
          </span>
        </div>
        <p>
          {formatRange(a.plannedStartAt, a.plannedEndAt)}
          {a.dutySpecialization && ` · ${specializationLabel(a.dutySpecialization)}`}
        </p>
        <span className="row">
          {!row.employeeActive && <Flag tone="bad">Inactive account</Flag>}
          {row.acceptanceBlocked && <Flag tone="bad">Acceptance blocked by a conflict</Flag>}
          {row.uncoveredWarnings > 0 && (
            <Flag>
              {row.uncoveredWarnings} open {row.uncoveredWarnings === 1 ? "warning" : "warnings"}
            </Flag>
          )}
          {cover.includes("INVALID") && <Flag tone="bad">Transport link invalid</Flag>}
          {cover.includes("UNCONFIRMED") && <Flag>Transport not yet confirmed</Flag>}
          {row.reconfirmation && <Flag tone="info">Times changed: reconfirmation asked</Flag>}
          {a.lateAcceptance && <Flag tone="info">Late acceptance</Flag>}
          {a.lateWithdrawal && <Flag tone="info">Late withdrawal</Flag>}
          {row.attendance.outcome && <Flag tone={a.status === "NOT_PERFORMED" ? "bad" : "good"}>{label(row.attendance.outcome)}</Flag>}
          {row.attendance.reportStatus === "SUBMITTED" && <Flag>Work report to review</Flag>}
          {a.responseSource === "MANAGER_ON_BEHALF" && <span className="muted">Recorded by a manager</span>}
          {a.responseStatus === "DECLINED" && a.declineReasonCode && <span className="muted">Reason: {label(a.declineReasonCode)}</span>}
        </span>
      </Link>
    </li>
  );
}

function RequirementsDialog({ shift: latest, onClose }: { shift: Shift; onClose: () => void }) {
  const [shift] = useState(latest); // version of the rows being edited
  const action = useAction();
  const [rows, setRows] = useState<Requirement[]>(shift.requirements);
  async function submit(event: FormEvent) {
    event.preventDefault();
    const done = await action.run(() => api.put(`/api/shifts/${shift.id}/requirements`, { expectedVersion: shift.version, requirements: rows }), "Requirements saved.");
    if (done) onClose();
  }
  return (
    <Dialog onClose={onClose} title="Edit requirements">
      <form className="dialog-form" onSubmit={submit}>
        <RequirementRows onChange={setRows} rows={rows} />
        <ActionResult action={action} />
        <div className="form-actions">
          <button className="button-primary" disabled={action.pending} type="submit">
            {action.pending ? "Saving…" : "Save requirements"}
          </button>
          <button className="button-secondary" onClick={onClose} type="button">
            Back
          </button>
        </div>
      </form>
    </Dialog>
  );
}
