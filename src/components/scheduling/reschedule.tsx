"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { ActionResult, DateTimeField, EmptyState, Field, Flag, PageTitle, Panel, Query, ResponseBadge } from "@/components/ui";
import { useAction, useData } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { formatRange, inputToIso, isoToInput, label } from "@/lib/client/format";
import type { Shift, ShiftAssignmentRow, WarningSummary } from "@/lib/client/types";

type Item = {
  assignmentId: string;
  effect: string;
  responseBefore: string;
  responseAfter: string;
  plannedStartAt: string;
  plannedEndAt: string;
  warnings: WarningSummary[];
  staleOverrideIds: string[];
};
type Preview = {
  startsAt: string;
  endsAt: string;
  changed: boolean;
  blocked: boolean;
  longDurationAckRequired: boolean;
  previewFingerprint: string;
  items: Item[];
  coverIssues: Array<{ assignmentId: string; code: string }>;
};

const EFFECTS: Record<string, string> = {
  UNCHANGED: "No change",
  APPLY: "Moves; no new answer needed",
  KEEP_PENDING: "Moves; still awaiting an answer",
  RECONFIRM: "Must accept again",
  ONGOING_END_ADJUST: "Only the end changes",
  BLOCKED_ONGOING: "Blocks the change: work has started",
  BLOCKED_COMPLETED: "Blocks the change: work is completed",
  SKIP_TERMINAL: "Left as history",
};

export function Reschedule({ shiftId }: { shiftId: string }) {
  const shift = useData<{ shift: Shift }>(`/api/shifts/${shiftId}`);
  return <Query query={shift}>{(data) => <Form shift={data.shift} />}</Query>;
}

function Form({ shift }: { shift: Shift }) {
  const rows = useData<{ assignments: ShiftAssignmentRow[] }>(`/api/shifts/${shift.id}/assignments`);
  const names = Object.fromEntries((rows.data?.assignments ?? []).map((r) => [r.assignment.id, r.assignment.assigneeName ?? ""]));
  // The version and times the fields were filled from.
  const [base, setBase] = useState(shift);
  const [startsAt, setStartsAt] = useState(isoToInput(shift.startsAt));
  const [endsAt, setEndsAt] = useState(isoToInput(shift.endsAt));
  const [reason, setReason] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [problem, setProblem] = useState("");
  const action = useAction();

  const body = () => ({ startsAt: inputToIso(startsAt), endsAt: inputToIso(endsAt), expectedVersion: base.version });
  const edit = (set: (value: string) => void) => (value: string) => {
    set(value);
    setPreview(null);
  };

  async function check(event: FormEvent) {
    event.preventDefault();
    setPreview(null);
    const times = body();
    if (!times.startsAt || !times.endsAt || times.endsAt <= times.startsAt) {
      setProblem("The shift must end after it starts.");
      return;
    }
    setProblem("");
    const result = await action.run(() => api.post<Preview>(`/api/shifts/${shift.id}/reschedule/preview`, times));
    if (result) setPreview(result);
  }

  const reload = (current: Shift) => {
    setBase(current);
    setStartsAt(isoToInput(current.startsAt));
    setEndsAt(isoToInput(current.endsAt));
    setPreview(null);
  };

  async function apply() {
    if (!preview) return;
    const done = await action.run(
      () =>
        api.post<{ shift: Shift }>(`/api/shifts/${shift.id}/reschedule`, {
          ...body(),
          previewFingerprint: preview.previewFingerprint,
          ...(preview.longDurationAckRequired ? { longDurationAckReason: reason } : {}),
        }),
      "New times applied.",
    );
    // Applied or refused, this preview no longer describes the shift.
    setPreview(null);
    if (done) {
      setReason("");
      reload(done.shift);
    }
  }

  return (
    <>
      <PageTitle detail={formatRange(shift.startsAt, shift.endsAt)} eyebrow="CHANGE TIMES" title={shift.title}>
        <Link className="button-secondary" href={`/schedule/${shift.id}`}>
          Back to the shift
        </Link>
      </PageTitle>
      {shift.status !== "PLANNED" ? (
        <EmptyState>This shift is cancelled.</EmptyState>
      ) : (
        <div className="stack">
          {shift.version !== base.version && !action.pending && (
            <div className="stale-box" role="alert">
              <span>This shift was changed since you opened the page.</span>
              <button className="button-secondary" onClick={() => reload(shift)} type="button">
                Load the current times
              </button>
            </div>
          )}
          <Panel title="New times">
            <form className="stack" onSubmit={check}>
              <div className="form-grid">
                <DateTimeField label="Starts" onChange={edit(setStartsAt)} value={startsAt} />
                <DateTimeField label="Ends" onChange={edit(setEndsAt)} value={endsAt} />
              </div>
              {problem && (
                <p className="form-error" role="alert">
                  {problem}
                </p>
              )}
              <div className="form-actions">
                <button className="button-secondary" disabled={action.pending} type="submit">
                  Preview the change
                </button>
              </div>
            </form>
          </Panel>
          <ActionResult action={action} />
          {preview && (
            <Panel title="What will happen">
              {!preview.changed && <EmptyState>These are the current times.</EmptyState>}
              {preview.blocked && <div className="error-box">Started or completed work prevents this change. Nothing can be applied.</div>}
              {preview.coverIssues.length > 0 && <div className="stale-box">Some transport links will no longer cover the travel.</div>}
              <ul className="plain-list">
                {preview.items.map((item) => (
                  <li className="item" key={item.assignmentId}>
                    <div className="row spread">
                      <h3>{names[item.assignmentId] || "Assignment"}</h3>
                      <Flag tone={item.effect.startsWith("BLOCKED") ? "bad" : item.effect === "RECONFIRM" ? "warn" : "info"}>{EFFECTS[item.effect] ?? label(item.effect)}</Flag>
                    </div>
                    <p>{formatRange(item.plannedStartAt, item.plannedEndAt)}</p>
                    <span className="row">
                      <ResponseBadge response={item.responseBefore} />
                      {item.responseAfter !== item.responseBefore && (
                        <>
                          <span aria-label="becomes">→</span>
                          <ResponseBadge response={item.responseAfter} />
                        </>
                      )}
                      {item.warnings.map((w, i) => (
                        <Flag key={i} tone={w.acceptanceGating ? "bad" : "warn"}>
                          {label(w.type)}
                        </Flag>
                      ))}
                      {item.staleOverrideIds.length > 0 && <Flag>An earlier manager decision no longer applies</Flag>}
                    </span>
                  </li>
                ))}
              </ul>
              {preview.longDurationAckRequired && (
                <Field hint="The new shift is longer than 24 hours. Managers only." label="Why is it this long?">
                  <textarea maxLength={500} onChange={(e) => setReason(e.target.value)} required rows={2} value={reason} />
                </Field>
              )}
              {preview.changed && !preview.blocked && (
                <div className="form-actions">
                  <button className="button-primary" disabled={action.pending || (preview.longDurationAckRequired && !reason.trim())} onClick={() => void apply()} type="button">
                    {action.pending ? "Saving…" : "Apply new times"}
                  </button>
                </div>
              )}
            </Panel>
          )}
        </div>
      )}
    </>
  );
}
