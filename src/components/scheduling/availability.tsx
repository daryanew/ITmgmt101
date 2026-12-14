"use client";

// Declared time off. The same editor serves employees for themselves and
// managers for one employee (userId).

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { ActionResult, ConfirmDialog, DateTimeField, Dialog, EmptyState, Field, MorePages, PageTitle, Panel, Query } from "@/components/ui";
import { useAction, useData, usePages, type ActionState } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { UNAVAILABILITY_REASONS, addDays, formatRange, inputToIso, isoToInput, label, startOfDay, today } from "@/lib/client/format";
import type { Unavailability } from "@/lib/client/types";
import { TimeOffTimeline } from "./time-off-timeline";

type Saved = { unavailability?: Unavailability; overlappingAssignmentIds?: string[] };
const overlapNotice = (result: Saved) =>
  result.overlappingAssignmentIds?.length
    ? `Saved. It overlaps ${result.overlappingAssignmentIds.length} assignment(s), which are not changed: a manager will see the conflict.`
    : "Saved.";

function TimeOffForm({ record, userId, action, onDone }: { record?: Unavailability; userId?: string; action: ActionState; onDone?: () => void }) {
  const [startsAt, setStartsAt] = useState(isoToInput(record?.startsAt));
  const [endsAt, setEndsAt] = useState(isoToInput(record?.endsAt));
  const [reason, setReason] = useState(record?.reason ?? "TIME_OFF");
  const [note, setNote] = useState(record?.note ?? "");
  const [problem, setProblem] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    const [start, end] = [inputToIso(startsAt), inputToIso(endsAt)];
    if (!start || !end || end <= start) {
      setProblem("The end must be after the start.");
      return;
    }
    setProblem("");
    const body = { startsAt: start, endsAt: end, reason, note: note.trim() || null };
    const done = await action.run<Saved>(
      () =>
        record
          ? api.patch<Saved>(`/api/availability/${record.id}`, { ...body, expectedUpdatedAt: record.updatedAt })
          : api.post<Saved>(`/api/availability${userId ? `?userId=${userId}` : ""}`, body),
      overlapNotice,
    );
    if (!done) return;
    if (!record) {
      setStartsAt("");
      setEndsAt("");
      setNote("");
    }
    onDone?.();
  }

  return (
    <form className="stack" onSubmit={submit}>
      <div className="form-grid">
        <DateTimeField label="From" onChange={setStartsAt} value={startsAt} />
        <DateTimeField label="Until" onChange={setEndsAt} value={endsAt} />
        <Field label="Reason">
          <select onChange={(e) => setReason(e.target.value)} value={reason}>
            {UNAVAILABILITY_REASONS.map((code) => (
              <option key={code} value={code}>
                {label(code)}
              </option>
            ))}
          </select>
        </Field>
        <Field hint="Seen by managers and the employee. No medical details, please." label="Note (optional)" wide>
          <textarea maxLength={500} onChange={(e) => setNote(e.target.value)} rows={2} value={note} />
        </Field>
      </div>
      {problem && (
        <p className="form-error" role="alert">
          {problem}
        </p>
      )}
      {record && <ActionResult action={action} />}
      <div className="form-actions">
        <button className="button-primary" disabled={action.pending} type="submit">
          {action.pending ? "Saving…" : record ? "Save changes" : "Add time off"}
        </button>
        {record && (
          <button className="button-secondary" onClick={onDone} type="button">
            Back
          </button>
        )}
      </div>
    </form>
  );
}

export function TimeOffEditor({ userId }: { userId?: string }) {
  const [past, setPast] = useState(false);
  const params = new URLSearchParams(past ? { to: startOfDay(today()) } : { from: startOfDay(today()) });
  if (userId) params.set("userId", userId);
  const query = usePages<{ unavailability: Unavailability[]; nextCursor: string | null }>(`/api/availability?${params}`);
  const action = useAction();
  const [editing, setEditing] = useState<Unavailability | null>(null);
  const [removing, setRemoving] = useState<Unavailability | null>(null);

  return (
    <div className="stack">
      <Panel title="Add time off">
        <TimeOffForm action={action} userId={userId} />
      </Panel>
      <ActionResult action={action} />
      <Panel
        actions={
          <button aria-pressed={past} className="button-secondary" onClick={() => setPast(!past)} type="button">
            {past ? "Show current and future" : "Show past"}
          </button>
        }
        title={past ? "Past time off" : "Current and future time off"}
      >
        <Query query={query}>
          {({ pages }) => {
            const records = pages.flatMap((p) => p.unavailability);
            return records.length === 0 ? (
              <EmptyState>No time off recorded.</EmptyState>
            ) : (
              <>
                {!past && <TimeOffTimeline days={31} from={today()} names={Object.fromEntries(records.map((u) => [u.userId, "Next 31 days"]))} records={records} />}
                <ul className="plain-list">
                  {records.map((u) => (
                    <li className="item" key={u.id}>
                      <h3>{formatRange(u.startsAt, u.endsAt)}</h3>
                      <p>
                        {label(u.reason)}
                        {u.note && ` · ${u.note}`}
                      </p>
                      <span className="row">
                        <button className="text-button" onClick={() => setEditing(u)} type="button">
                          Edit
                        </button>
                        <button className="text-button" onClick={() => setRemoving(u)} type="button">
                          Delete
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
                <MorePages query={query} />
              </>
            );
          }}
        </Query>
      </Panel>
      {editing && (
        <Dialog onClose={() => setEditing(null)} title="Edit time off">
          <TimeOffForm action={action} onDone={() => setEditing(null)} record={editing} userId={userId} />
        </Dialog>
      )}
      {removing && (
        <ConfirmDialog
          confirm="Delete"
          danger
          onClose={() => setRemoving(null)}
          onConfirm={async () => {
            await action.run(() => api.delete(`/api/availability/${removing.id}`, { expectedUpdatedAt: removing.updatedAt }), "Deleted.");
            setRemoving(null);
          }}
          pending={action.pending}
          title="Delete this time off?"
        >
          <p>{formatRange(removing.startsAt, removing.endsAt)}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}

type TeamTimeOff = { unavailability: Unavailability[]; names: Record<string, string>; nextCursor: string | null };

export function TeamAvailability() {
  const [from, setFrom] = useState(today());
  const [days, setDays] = useState(31);
  const query = usePages<TeamTimeOff>(`/api/availability?scope=team&from=${startOfDay(from)}&to=${startOfDay(addDays(from, days))}`);
  const team = useData<{ workers: Array<{ id: string; displayName: string; isActive: boolean }> }>("/api/team");
  return (
    <>
      <PageTitle detail="Time off that employees declared. It warns about conflicts; it is not an approval process." eyebrow="AVAILABILITY" title="Team time off" />
      <div className="toolbar">
        <div className="row">
          <Field label="From">
            <input onChange={(e) => e.target.value && setFrom(e.target.value)} type="date" value={from} />
          </Field>
          <Field label="Range">
            <select onChange={(e) => setDays(Number(e.target.value))} value={days}>
              <option value={7}>7 days</option>
              <option value={31}>31 days</option>
              <option value={92}>92 days</option>
            </select>
          </Field>
        </div>
        <Field label="Edit one person's time off">
          <select onChange={(e) => e.target.value && window.location.assign(`/employees/${e.target.value}#time-off`)} value="">
            <option value="">Choose a team member</option>
            {(team.data?.workers ?? []).map((w) => (
              <option key={w.id} value={w.id}>
                {w.displayName}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Query query={query}>
        {({ pages }) => {
          const records = pages.flatMap((p) => p.unavailability);
          const names: Record<string, string> = Object.assign({}, ...pages.map((p) => p.names));
          return records.length === 0 ? (
            <EmptyState>No time off declared in this range.</EmptyState>
          ) : (
            <div className="stack">
              <Panel title="Who is away">
                <TimeOffTimeline days={days} from={from} names={names} records={records} />
              </Panel>
              <Panel title="Declared time off">
              <ul className="plain-list">
                {records.map((u) => (
                  <li className="item" key={u.id}>
                    <h3>
                      <Link href={`/employees/${u.userId}#time-off`}>{names[u.userId] ?? "Employee"}</Link>
                    </h3>
                    <p>
                      {formatRange(u.startsAt, u.endsAt)} · {label(u.reason)}
                      {u.note && ` · ${u.note}`}
                    </p>
                  </li>
                ))}
              </ul>
              <MorePages query={query} />
              </Panel>
            </div>
          );
        }}
      </Query>
    </>
  );
}
