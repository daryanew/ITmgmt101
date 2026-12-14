"use client";

import Link from "next/link";
import { useState } from "react";
import { StaffingBadges } from "@/components/scheduling/schedule-board";
import { ActionResult, ConfirmDialog, Dialog, EmptyState, Facts, Flag, PageTitle, Panel, Query } from "@/components/ui";
import { useAction, useData } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { formatDuration, formatRange, label } from "@/lib/client/format";
import type { EventDetail as Data } from "@/lib/client/types";
import { CancelEventDialog, LinkShiftDialog } from "./event-dialogs";
import { EventForm } from "./event-form";
import { EventHistoryPanel } from "./event-history";
import { EventStatus } from "./event-status";
import { StaffingProgress } from "./staffing-progress";

const TIMING = { BEFORE: "Before the event", DURING: "During the event", AFTER: "After the event" } as const;
const STEP: Record<string, string> = { CONFIRMED: "Confirm event", DRAFT: "Back to draft", IN_PROGRESS: "Start event", COMPLETED: "Complete event" };

export function EventDetail({ eventId }: { eventId: string }) {
  const query = useData<Data>(`/api/events/${eventId}`);
  return <Query query={query}>{(data) => <Loaded data={data} />}</Query>;
}

type Removal = { id: string; title: string; version: number };

function Loaded({ data }: { data: Data }) {
  const { event, actions, shifts, staffing, hours, attendance, completion, people } = data;
  const action = useAction();
  const [dialog, setDialog] = useState<"edit" | "cancel" | "link" | "complete" | null>(null);
  const [removing, setRemoving] = useState<Removal | null>(null);
  const close = () => setDialog(null);
  const move = (status: string) => action.run(() => api.post(`/api/events/${event.id}/status`, { expectedVersion: event.version, status }), "Status saved.");
  const open = (next: "edit" | "cancel" | "link" | "complete") => {
    action.clear();
    setDialog(next);
  };

  return (
    <>
      <PageTitle
        detail={
          <>
            <span>{formatRange(event.plannedStartAt, event.plannedEndAt)}</span>
            <EventStatus status={event.status} />
            {!event.manager.active && <Flag>Manager is inactive</Flag>}
          </>
        }
        eyebrow="EVENT"
        title={event.name}
      >
        <Link className="button-secondary" href="/events">
          All events
        </Link>
        {actions.transitions.map((status) => (
          <button
            className={status === "DRAFT" ? "button-secondary" : "button-primary"}
            disabled={action.pending}
            key={status}
            onClick={() => (status === "COMPLETED" ? open("complete") : void move(status))}
            type="button"
          >
            {STEP[status] ?? label(status)}
          </button>
        ))}
        {actions.edit && (
          <button className="button-secondary" onClick={() => open("edit")} type="button">
            Edit details
          </button>
        )}
        {actions.cancel && (
          <button className="button-danger" onClick={() => open("cancel")} type="button">
            Cancel event
          </button>
        )}
      </PageTitle>
      {dialog === null && !removing && <ActionResult action={action} />}

      <div className="stack">
        <Panel title="Details">
          <Facts
            items={[
              ["Type", label(event.type)],
              ["Venue", event.venue],
              ["Address", event.address ?? "Not set"],
              ["Responsible manager", event.manager.displayName],
              ["Client", event.clientName ?? "Not set"],
              ["Client contact", event.clientContact ?? "Not set"],
              event.description ? ["Description", event.description] : null,
              event.technicalRequirements ? ["Technical requirements", event.technicalRequirements] : null,
              event.internalNotes ? ["Internal notes (managers only)", event.internalNotes] : null,
              event.cancelReason ? ["Cancellation reason", event.cancelReason] : null,
              ["Event ID", event.id],
            ]}
          />
        </Panel>

        <Panel
          actions={
            actions.manageShifts && (
              <span className="row">
                <Link className="button-primary" href={`/schedule/new?eventId=${event.id}`}>
                  New shift
                </Link>
                <button className="button-secondary" onClick={() => open("link")} type="button">
                  Add existing shift
                </button>
              </span>
            )
          }
          hint="Setup, dismantling and transport may lie outside the event."
          title="Shifts"
        >
          {shifts.length === 0 ? (
            <EmptyState>No shifts yet.</EmptyState>
          ) : (
            <ul className="plain-list">
              {shifts.map(({ shift, staffing: counts, timing }) => (
                <li className="item" key={shift.id}>
                  <h3>
                    <Link className="text-link" href={`/schedule/${shift.id}`}>
                      {shift.title}
                    </Link>
                  </h3>
                  <p>
                    {formatRange(shift.startsAt, shift.endsAt)} · {label(shift.kind)} · {TIMING[timing]}
                  </p>
                  <StaffingBadges shift={shift} staffing={counts} />
                  {actions.manageShifts && shift.status === "PLANNED" && (
                    <button
                      className="text-button"
                      onClick={() => {
                        action.clear();
                        setRemoving({ id: shift.id, title: shift.title, version: shift.version });
                      }}
                      style={{ width: "fit-content" }}
                      type="button"
                    >
                      Remove {shift.title} from the event
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel hint="Totals of the shifts that are not cancelled." title="Staffing">
          <StaffingProgress staffing={staffing} />
          <Facts
            items={[
              ["Shifts", staffing.shifts],
              ["People needed", staffing.required],
              ["Confirmed", staffing.confirmed],
              ["Awaiting answer", staffing.tentative],
              ["Still missing", staffing.missing],
              ["Shifts without a confirmed Team Lead", staffing.shiftsWithoutConfirmedLead],
              ["People involved", people],
            ]}
          />
        </Panel>

        <Panel hint="Added up per person, so overlapping work and transport count once." title="Working hours">
          <Facts
            items={[
              ["Planned, everyone assigned", formatDuration(hours.plannedMs)],
              ["Planned, accepted only", formatDuration(hours.confirmedPlannedMs)],
              ["Actual, recorded", hours.actualMs === null ? "Nothing recorded yet" : `${hours.approximate ? "About " : ""}${formatDuration(hours.actualMs)}`],
              hours.recordedPlannedMs === null ? null : ["Planned for the recorded work", formatDuration(hours.recordedPlannedMs)],
            ]}
          />
          {hours.approximate && <p className="muted">Some records overlap; breaks have no times, so the total is approximate.</p>}
        </Panel>

        <Panel
          actions={
            <Link className="text-link" href="/attendance">
              Attendance queue
            </Link>
          }
          title="Attendance and completion"
        >
          <Facts
            items={[
              ["Ended, accepted work", attendance.ended],
              ["Attendance recorded", attendance.recorded],
              ["Not yet recorded", attendance.notRecorded],
              ["Reports waiting for review", attendance.reportsAwaitingReview],
              ["Attended in full", attendance.full],
              ["Attended partly", attendance.partial],
              ["Did not attend", attendance.noShow],
              ["Excused", attendance.excused],
              ["Work done", completion.done],
              ["Work still open", completion.open],
              ["Not performed", completion.notPerformed],
            ]}
          />
        </Panel>

        <Panel title="Equipment">
          <p>
            <Flag tone="info">Equipment integration pending</Flag>
          </p>
          <Facts items={[["Equipment readiness", "Not available"]]} />
        </Panel>

        <EventHistoryPanel eventId={event.id} />
      </div>

      {dialog === "edit" && (
        <Dialog onClose={close} title="Edit event">
          <EventForm event={event} onDone={close} />
        </Dialog>
      )}
      {dialog === "cancel" && <CancelEventDialog action={action} eventId={event.id} onClose={close} />}
      {dialog === "link" && <LinkShiftDialog eventId={event.id} eventStart={event.plannedStartAt} onClose={close} />}
      {dialog === "complete" && (
        <ConfirmDialog
          confirm="Complete the event"
          onClose={close}
          onConfirm={async () => {
            if (await move("COMPLETED")) close();
          }}
          pending={action.pending}
          title="Complete the event"
        >
          <p>A completed event cannot be changed. Attendance can still be recorded and corrected.</p>
          {attendance.notRecorded > 0 && <p className="note-box">Ended work without recorded attendance: {attendance.notRecorded}.</p>}
          <ActionResult action={action} />
        </ConfirmDialog>
      )}
      {removing && (
        <ConfirmDialog
          confirm="Remove the shift"
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            const done = await action.run(() => api.delete(`/api/events/${event.id}/shifts/${removing.id}`, { expectedShiftVersion: removing.version }), "Shift removed.");
            if (done) setRemoving(null);
          }}
          pending={action.pending}
          title={`Remove ${removing.title}?`}
        >
          <p>The shift stays in the schedule as a standalone shift, with its people and times.</p>
          <ActionResult action={action} />
        </ConfirmDialog>
      )}
    </>
  );
}
