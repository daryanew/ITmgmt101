"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { ActionResult, DateTimeField, Field } from "@/components/ui";
import { useAction, useData } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { COMPLEXITIES, SHIFT_KINDS, formatRange, inputToIso, label } from "@/lib/client/format";
import type { EventDetail, Requirement, Shift } from "@/lib/client/types";
import { SPECIALIZATION_CODES, specializationLabel } from "@/lib/employees/specializations";

export function RequirementRows({ rows, onChange }: { rows: Requirement[]; onChange: (rows: Requirement[]) => void }) {
  const free = SPECIALIZATION_CODES.filter((code) => !rows.some((r) => r.specialization === code));
  const set = (index: number, patch: Partial<Requirement>) => onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  return (
    <fieldset className="field field-wide">
      <legend>Required specializations</legend>
      {rows.map((row, index) => (
        <div className="row" key={row.specialization}>
          <select aria-label={`Specialization ${index + 1}`} onChange={(e) => set(index, { specialization: e.target.value })} value={row.specialization}>
            {[row.specialization, ...free].map((code) => (
              <option key={code} value={code}>
                {specializationLabel(code)}
              </option>
            ))}
          </select>
          <input aria-label={`People for ${specializationLabel(row.specialization)}`} max={200} min={1} onChange={(e) => set(index, { quantity: Number(e.target.value) })} required style={{ width: 90 }} type="number" value={row.quantity || ""} />
          <button className="text-button" onClick={() => onChange(rows.filter((_, i) => i !== index))} type="button">
            Remove
          </button>
        </div>
      ))}
      {free.length > 0 && (
        <button className="button-secondary" onClick={() => onChange([...rows, { specialization: free[0], quantity: 1 }])} style={{ width: "fit-content" }} type="button">
          Add requirement
        </button>
      )}
    </fieldset>
  );
}

/** Says which event a new shift will belong to. */
function ForEvent({ eventId }: { eventId: string }) {
  const query = useData<EventDetail>(`/api/events/${eventId}`);
  const event = query.data?.event;
  if (query.isError && !event) return <p className="error-box">{query.error?.message}</p>;
  if (!event) return null;
  return (
    <p className="note-box">
      This shift will belong to the event <Link className="text-link" href={`/events/${event.id}`}>{event.name}</Link> (
      {formatRange(event.plannedStartAt, event.plannedEndAt)}). Setup, dismantling and transport may lie outside those times.
    </p>
  );
}

/** Creates a shift, or edits everything about one except its times and requirements. */
export function ShiftForm({ shift: latest, eventId, onDone }: { shift?: Shift; eventId?: string; onDone?: () => void }) {
  // The fields show the shift as it was opened, so its version is what gets sent:
  // a change made elsewhere meanwhile is refused instead of overwritten.
  const [shift] = useState(latest);
  const router = useRouter();
  const action = useAction();
  const [title, setTitle] = useState(shift?.title ?? "");
  const [locationLabel, setLocation] = useState(shift?.locationLabel ?? "");
  const [kind, setKind] = useState(shift?.kind ?? "OPERATION");
  const [complexity, setComplexity] = useState(shift?.complexity ?? "MEDIUM");
  const [headcount, setHeadcount] = useState(shift?.headcount?.toString() ?? "");
  const [notes, setNotes] = useState(shift?.notes ?? "");
  const [startsAt, setStartsAt] = useState("");
  const [endsAt, setEndsAt] = useState("");
  const [requirements, setRequirements] = useState<Requirement[]>([]);
  const [problem, setProblem] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setProblem("");
    const common = { title, locationLabel: locationLabel || null, kind, complexity, headcount: headcount ? Number(headcount) : null, notes: notes || null };
    if (shift) {
      const saved = await action.run(() => api.patch(`/api/shifts/${shift.id}`, { ...common, expectedVersion: shift.version }), "Shift saved.");
      if (saved) onDone?.();
      return;
    }
    const [start, end] = [inputToIso(startsAt), inputToIso(endsAt)];
    if (!start || !end || end <= start) {
      setProblem("Enter a start and an end; the shift must end after it starts.");
      return;
    }
    const created = await action.run(() => api.post<{ shift: Shift }>("/api/shifts", { ...common, startsAt: start, endsAt: end, requirements, ...(eventId ? { eventId } : {}) }));
    if (created) router.push(`/schedule/${created.shift.id}`);
  }

  return (
    <form className="stack" onSubmit={submit}>
      {eventId && <ForEvent eventId={eventId} />}
      <div className="form-grid">
        <Field label="Title" wide>
          <input maxLength={120} onChange={(e) => setTitle(e.target.value)} required value={title} />
        </Field>
        <Field label="Location">
          <input maxLength={120} onChange={(e) => setLocation(e.target.value)} value={locationLabel} />
        </Field>
        <Field label="Kind">
          <select onChange={(e) => setKind(e.target.value)} value={kind}>
            {SHIFT_KINDS.map((code) => (
              <option key={code} value={code}>
                {label(code)}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Complexity">
          <select onChange={(e) => setComplexity(e.target.value)} value={complexity}>
            {COMPLEXITIES.map((code) => (
              <option key={code} value={code}>
                {label(code)}
              </option>
            ))}
          </select>
        </Field>
        {!shift && (
          <>
            <DateTimeField label="Starts" onChange={setStartsAt} value={startsAt} />
            <DateTimeField label="Ends" onChange={setEndsAt} value={endsAt} />
          </>
        )}
        <Field hint="Most people that can be assigned. Empty: up to 200." label="Headcount">
          <input max={200} min={1} onChange={(e) => setHeadcount(e.target.value)} type="number" value={headcount} />
        </Field>
        <Field hint="Managers only." label="Notes" wide>
          <textarea maxLength={2000} onChange={(e) => setNotes(e.target.value)} rows={3} value={notes} />
        </Field>
        {!shift && <RequirementRows onChange={setRequirements} rows={requirements} />}
      </div>
      {problem && (
        <p className="form-error" role="alert">
          {problem}
        </p>
      )}
      <ActionResult action={action} />
      <div className="form-actions">
        <button className="button-primary" disabled={action.pending} type="submit">
          {action.pending ? "Saving…" : shift ? "Save changes" : "Create shift"}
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
