"use client";

// Cancelling an event and attaching an existing shift to it.

import { useState, type FormEvent } from "react";
import { ActionResult, Dialog, EmptyState, Field, Flag, Query } from "@/components/ui";
import { useAction, useData, type ActionState } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { addDays, formatRange, label, startOfDay, wallTime } from "@/lib/client/format";
import type { EventCancelPreview, Shift } from "@/lib/client/types";
import { EVENT_LIMITS } from "@/lib/events/types";

const LEFT = {
  STARTED: "Work has started: it is not changed",
  ENDED: "Already over: it is not changed",
  ALREADY_CANCELLED: "Already cancelled",
} as const;

export function CancelEventDialog({ eventId, action, onClose }: { eventId: string; action: ActionState; onClose: () => void }) {
  const preview = useData<EventCancelPreview>(`/api/events/${eventId}/cancel`);
  const [keep, setKeep] = useState<string[]>([]);
  const [reason, setReason] = useState("");

  return (
    <Dialog onClose={onClose} title="Cancel the event">
      <Query query={preview}>
        {(data) => {
          const cancellable = data.shifts.filter((s) => s.fate === "CANCELLABLE");
          const cancelled = cancellable.filter((s) => !keep.includes(s.id));
          const blocked = cancelled.some((s) => s.reportPending);
          async function submit(e: FormEvent) {
            e.preventDefault();
            const done = await action.run(
              () =>
                api.post(`/api/events/${eventId}/cancel`, {
                  expectedVersion: data.version,
                  cancelReason: reason.trim(),
                  expectedCancelShiftIds: cancelled.map((s) => s.id),
                  keepShiftIds: cancellable.filter((s) => keep.includes(s.id)).map((s) => s.id),
                }),
              "Event cancelled.",
            );
            if (done) onClose();
          }
          return (
            <form className="dialog-form" onSubmit={submit}>
              <p>
                {cancelled.length} of {data.shifts.length} shifts will be cancelled, with their assignments. Tick a shift to keep it, for example
                dismantling. This cannot be undone.
              </p>
              {data.shifts.length > 0 && (
                <ul className="plain-list">
                  {data.shifts.map((shift) => (
                    <li className="item" key={shift.id}>
                      <p>
                        <strong>{shift.title}</strong> · {label(shift.kind)}
                      </p>
                      <p>{formatRange(shift.startsAt, shift.endsAt)}</p>
                      {shift.fate === "CANCELLABLE" ? (
                        <>
                          <label className="row checkbox">
                            <input
                              checked={keep.includes(shift.id)}
                              onChange={(e) => setKeep((k) => (e.target.checked ? [...k, shift.id] : k.filter((id) => id !== shift.id)))}
                              type="checkbox"
                            />
                            <span>Keep {shift.title}</span>
                          </label>
                          <p className="muted">{shift.activeAssignments} assigned</p>
                          {shift.reportPending && !keep.includes(shift.id) && <Flag tone="bad">A work report waits for review: keep the shift or review it first</Flag>}
                        </>
                      ) : (
                        <p className="muted">{LEFT[shift.fate]}</p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <Field hint="Managers only. Employees see that the event was cancelled, not this text." label="Reason">
                <textarea maxLength={EVENT_LIMITS.reason} onChange={(e) => setReason(e.target.value)} required rows={3} value={reason} />
              </Field>
              <ActionResult action={action} />
              <div className="form-actions">
                <button className="button-danger" disabled={action.pending || !data.allowed || blocked || !reason.trim()} type="submit">
                  {action.pending ? "Saving…" : "Cancel the event"}
                </button>
                <button className="button-secondary" disabled={action.pending} onClick={onClose} type="button">
                  Back
                </button>
              </div>
            </form>
          );
        }}
      </Query>
    </Dialog>
  );
}

/** Standalone planned shifts in the 31 days from the chosen date. */
export function LinkShiftDialog({ eventId, eventStart, onClose }: { eventId: string; eventStart: string; onClose: () => void }) {
  const action = useAction();
  const [date, setDate] = useState(() => addDays(wallTime(eventStart).slice(0, 10), -7));
  const params = new URLSearchParams({ from: startOfDay(date), to: startOfDay(addDays(date, 31)), status: "PLANNED" });
  const query = useData<{ shifts: Shift[]; nextCursor: string | null }>(`/api/shifts?${params}`);
  const [confirming, setConfirming] = useState<Shift | null>(null);

  async function add(shift: Shift, confirmRecordedWork: boolean) {
    const added = await action.run(
      () => api.post(`/api/events/${eventId}/shifts`, { shiftId: shift.id, expectedShiftVersion: shift.version, ...(confirmRecordedWork ? { confirmRecordedWork } : {}) }),
      "Shift added.",
    );
    // A refusal that asks for confirmation keeps the shift, so it can be confirmed below.
    setConfirming(added ? null : shift);
  }
  const needsConfirmation = confirming !== null && action.error?.code === "RECORDED_WORK_CONFIRMATION_REQUIRED";

  return (
    <Dialog onClose={onClose} title="Add an existing shift">
      <div className="dialog-form">
        <Field hint="Shifts in the 31 days from this date." label="From date">
          <input onChange={(e) => e.target.value && setDate(e.target.value)} type="date" value={date} />
        </Field>
        <ActionResult action={action} />
        {needsConfirmation && (
          <div className="note-box">
            <p>
              <strong>{confirming.title}</strong> already has recorded work. Its reports and attendance stay as they are and will count for this event.
            </p>
            <div className="form-actions">
              <button className="button-primary" disabled={action.pending} onClick={() => void add(confirming, true)} type="button">
                Add it with its recorded work
              </button>
              <button
                className="button-secondary"
                onClick={() => {
                  setConfirming(null);
                  action.clear();
                }}
                type="button"
              >
                Keep it standalone
              </button>
            </div>
          </div>
        )}
        <Query query={query}>
          {(data) => {
            const free = data.shifts.filter((s) => !s.event);
            return free.length === 0 ? (
              <EmptyState>No standalone shift in this period.</EmptyState>
            ) : (
              <ul className="plain-list">
                {free.map((shift) => (
                  <li className="item" key={shift.id}>
                    <p>
                      <strong>{shift.title}</strong>
                    </p>
                    <p>{formatRange(shift.startsAt, shift.endsAt)}</p>
                    <button
                      aria-label={`Add ${shift.title}`}
                      className="button-secondary"
                      disabled={action.pending}
                      onClick={() => void add(shift, false)}
                      type="button"
                    >
                      Add to the event
                    </button>
                  </li>
                ))}
              </ul>
            );
          }}
        </Query>
        {query.data?.nextCursor && <p className="muted">Not every shift of this period is shown. Choose a later date.</p>}
        <div className="form-actions">
          <button className="button-secondary" onClick={onClose} type="button">
            Done
          </button>
        </div>
      </div>
    </Dialog>
  );
}
