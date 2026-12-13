"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { ActionResult, DateTimeField, Field } from "@/components/ui";
import { useAction, useData } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { inputToIso, isoToInput, label } from "@/lib/client/format";
import type { EventDetail, EventManagers } from "@/lib/client/types";
import { EVENT_LIMITS, EVENT_TYPES } from "@/lib/events/types";

/** Creates an event or edits its facts. Shifts are never moved by this form. */
export function EventForm({ event: latest, currentUserId, onDone }: { event?: EventDetail["event"]; currentUserId?: string; onDone?: () => void }) {
  // The fields show the event as it was opened, so its version is what gets sent:
  // a change made elsewhere meanwhile is refused instead of overwritten.
  const [event] = useState(latest);
  const router = useRouter();
  const action = useAction();
  const managers = useData<EventManagers>("/api/events/managers");
  const [values, setValues] = useState({
    name: event?.name ?? "",
    type: (event?.type ?? "CORPORATE_EVENT") as string,
    clientName: event?.clientName ?? "",
    clientContact: event?.clientContact ?? "",
    venue: event?.venue ?? "",
    address: event?.address ?? "",
    plannedStartAt: isoToInput(event?.plannedStartAt),
    plannedEndAt: isoToInput(event?.plannedEndAt),
    managerId: event?.manager.id ?? currentUserId ?? "",
    description: event?.description ?? "",
    technicalRequirements: event?.technicalRequirements ?? "",
    internalNotes: event?.internalNotes ?? "",
  });
  const [problem, setProblem] = useState("");
  const set = (key: keyof typeof values) => (e: { target: { value: string } }) => setValues((v) => ({ ...v, [key]: e.target.value }));

  const choices = managers.data?.managers ?? [];
  // The current manager stays selectable even when their account is inactive now.
  const kept =
    event && managers.data && !choices.some((m) => m.id === event.manager.id) ? [{ id: event.manager.id, displayName: `${event.manager.displayName} (inactive)` }] : [];

  async function submit(e: FormEvent) {
    e.preventDefault();
    setProblem("");
    const [start, end] = [inputToIso(values.plannedStartAt), inputToIso(values.plannedEndAt)];
    if (!start || !end || end <= start) {
      setProblem("Enter a start and an end; the event must end after it starts.");
      return;
    }
    const body = { ...values, plannedStartAt: start, plannedEndAt: end };
    if (event) {
      const saved = await action.run(() => api.patch(`/api/events/${event.id}`, { ...body, expectedVersion: event.version }), "Event saved.");
      if (saved) onDone?.();
      return;
    }
    const created = await action.run(() => api.post<{ id: string }>("/api/events", body));
    if (created) router.push(`/events/${created.id}`);
  }

  return (
    <form className="stack" onSubmit={submit}>
      <div className="form-grid">
        <Field label="Event name" wide>
          <input maxLength={EVENT_LIMITS.name} onChange={set("name")} required value={values.name} />
        </Field>
        <Field label="Type">
          <select onChange={set("type")} value={values.type}>
            {EVENT_TYPES.map((code) => (
              <option key={code} value={code}>
                {label(code)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Responsible manager">
          {/* Re-mounted once the choices arrive, so the stored value is selected. */}
          <select key={choices.length} onChange={set("managerId")} required value={values.managerId}>
            <option value="">Choose a manager</option>
            {[...choices, ...kept].map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Venue">
          <input maxLength={EVENT_LIMITS.venue} onChange={set("venue")} required value={values.venue} />
        </Field>
        <Field label="Address (optional)">
          <input maxLength={EVENT_LIMITS.address} onChange={set("address")} value={values.address} />
        </Field>
        <DateTimeField label="Planned start" onChange={(v) => setValues((s) => ({ ...s, plannedStartAt: v }))} value={values.plannedStartAt} />
        <DateTimeField label="Planned end" onChange={(v) => setValues((s) => ({ ...s, plannedEndAt: v }))} value={values.plannedEndAt} />
        <Field hint="Managers only." label="Client name (optional)">
          <input maxLength={EVENT_LIMITS.clientName} onChange={set("clientName")} value={values.clientName} />
        </Field>
        <Field hint="Managers only." label="Client contact (optional)">
          <input maxLength={EVENT_LIMITS.clientContact} onChange={set("clientContact")} value={values.clientContact} />
        </Field>
        <Field hint="Assigned employees can read this." label="Description (optional)" wide>
          <textarea maxLength={EVENT_LIMITS.longText} onChange={set("description")} rows={3} value={values.description} />
        </Field>
        <Field hint="Assigned employees can read this." label="Technical requirements (optional)" wide>
          <textarea maxLength={EVENT_LIMITS.longText} onChange={set("technicalRequirements")} rows={3} value={values.technicalRequirements} />
        </Field>
        <Field hint="Managers only." label="Internal notes (optional)" wide>
          <textarea maxLength={EVENT_LIMITS.longText} onChange={set("internalNotes")} rows={3} value={values.internalNotes} />
        </Field>
      </div>
      {event && <p className="muted">Changing the dates does not move any shift or assignment.</p>}
      {problem && (
        <p className="form-error" role="alert">
          {problem}
        </p>
      )}
      <ActionResult action={action} />
      <div className="form-actions">
        <button className="button-primary" disabled={action.pending} type="submit">
          {action.pending ? "Saving…" : event ? "Save changes" : "Create event"}
        </button>
        {onDone && (
          <button className="button-secondary" onClick={onDone} type="button">
            Back
          </button>
        )}
      </div>
    </form>
  );
}
