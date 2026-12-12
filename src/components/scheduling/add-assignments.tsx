"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { ActionResult, EmptyState, Field, Flag, PageTitle, Panel, Query } from "@/components/ui";
import { useAction, useData } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { formatRange, hours, label } from "@/lib/client/format";
import type { Shift } from "@/lib/client/types";
import { specializationLabel } from "@/lib/employees/specializations";

export type Terms = { dutySpecialization: string; isTeamLead: boolean; startOffsetMinutes: number; endOffsetMinutes: number; travelBeforeMinutes: number; travelAfterMinutes: number };
const NO_TERMS: Terms = { dutySpecialization: "", isTeamLead: false, startOffsetMinutes: 0, endOffsetMinutes: 0, travelBeforeMinutes: 0, travelAfterMinutes: 0 };

type Candidate = {
  position: number;
  employee: { id: string; displayName: string };
  assignable: boolean;
  specializations: string[];
  reasons: Array<{ code: string; text: string }>;
  workload: { confirmedMs: number; tentativeMs: number; highComplexityAssignments: number };
};
type Recommendations = { window: { firstDate: string; lastDate: string }; freePlaces: number; candidates: Candidate[] };
type Created = { assignments: Array<{ id: string }>; warnings: Array<{ assignmentId: string; type: string; acceptanceGating: boolean }> };

const MINUTE_FIELDS: Array<[keyof Terms, string]> = [
  ["startOffsetMinutes", "Start later than the shift (min)"],
  ["endOffsetMinutes", "End later than the shift (min)"],
  ["travelBeforeMinutes", "Travel before (min)"],
  ["travelAfterMinutes", "Travel after (min)"],
];

export function AddAssignments({ shiftId }: { shiftId: string }) {
  const shift = useData<{ shift: Shift }>(`/api/shifts/${shiftId}`);
  return <Query query={shift}>{(data) => <Picker shift={data.shift} />}</Query>;
}

function Picker({ shift }: { shift: Shift }) {
  const [duty, setDuty] = useState("");
  const [search, setSearch] = useState("");
  const [chosen, setChosen] = useState<Array<{ id: string; name: string; terms: Terms }>>([]);
  const [created, setCreated] = useState<{ result: Created; names: Record<string, string> } | null>(null);
  const action = useAction();
  const list = useData<Recommendations>(shift.status === "PLANNED" ? `/api/shifts/${shift.id}/recommendations${duty ? `?duty=${duty}` : ""}` : null);

  const toggle = (candidate: Candidate) => {
    const id = candidate.employee.id;
    setChosen((current) =>
      current.some((c) => c.id === id)
        ? current.filter((c) => c.id !== id)
        : [...current, { id, name: candidate.employee.displayName, terms: { ...NO_TERMS, dutySpecialization: duty } }],
    );
  };
  const setTerms = (id: string, patch: Partial<Terms>) => setChosen((current) => current.map((c) => (c.id === id ? { ...c, terms: { ...c.terms, ...patch } } : c)));

  async function submit(event: FormEvent) {
    event.preventDefault();
    const assignments = chosen.map((c) => ({ assigneeId: c.id, ...c.terms, dutySpecialization: c.terms.dutySpecialization || null }));
    const result = await action.run(() => api.post<Created>(`/api/shifts/${shift.id}/assignments`, { assignments }));
    if (!result) return;
    // The new ids come back in no fixed order; names are matched through the warnings only.
    setCreated({ result, names: Object.fromEntries(chosen.map((c) => [c.id, c.name])) });
    setChosen([]);
  }

  if (shift.status !== "PLANNED") return <EmptyState>This shift is cancelled.</EmptyState>;

  return (
    <>
      <PageTitle detail={formatRange(shift.startsAt, shift.endsAt)} eyebrow="ADD PEOPLE" title={shift.title}>
        <Link className="button-secondary" href={`/schedule/${shift.id}`}>
          Back to the shift
        </Link>
      </PageTitle>
      {created && (
        <div className="success-box" role="status">
          <p>
            {created.result.assignments.length} {created.result.assignments.length === 1 ? "assignment" : "assignments"} created, awaiting answers.
          </p>
          {created.result.warnings.length > 0 && (
            <p>
              Warnings to review:{" "}
              {created.result.warnings.map((w, i) => (
                <Link className="text-link" href={`/schedule/assignments/${w.assignmentId}`} key={`${w.assignmentId}${w.type}${i}`}>
                  {label(w.type)}
                  {w.acceptanceGating ? " (blocks acceptance)" : ""}
                  {i < created.result.warnings.length - 1 ? ", " : ""}
                </Link>
              ))}
            </p>
          )}
        </div>
      )}
      <form className="columns" onSubmit={submit}>
        <Panel
          hint="Suggestions use the shift's own times. Individual start and end changes and travel are checked only after you enter them, and a suggestion is not a guarantee that there is no conflict."
          title="Suggested order"
        >
          <div className="form-grid">
            <Field label="Duty">
              <select onChange={(e) => setDuty(e.target.value)} value={duty}>
                <option value="">All requirements</option>
                {shift.requirements.map((r) => (
                  <option key={r.specialization} value={r.specialization}>
                    {specializationLabel(r.specialization)}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Find by name">
              <input onChange={(e) => setSearch(e.target.value)} type="search" value={search} />
            </Field>
          </div>
          <Query query={list}>
            {(data) => (
              <>
                <p className="muted">
                  Planned time is counted from {data.window.firstDate} to {data.window.lastDate}. {shift.headcount === null ? "No headcount limit." : `${data.freePlaces} free of ${shift.headcount} places.`}
                </p>
                <ul className="plain-list">
                  {data.candidates
                    .filter((c) => c.employee.displayName.toLowerCase().includes(search.trim().toLowerCase()))
                    .map((c) => (
                      <li className="item" key={c.employee.id}>
                        <label className="checkbox">
                          <input checked={chosen.some((x) => x.id === c.employee.id)} disabled={!c.assignable} onChange={() => toggle(c)} type="checkbox" />
                          <strong>
                            {c.position}. {c.employee.displayName}
                          </strong>
                        </label>
                        <p className="muted">{c.specializations.map(specializationLabel).join(", ") || "No specializations in the profile"}</p>
                        <span className="row">
                          {c.reasons.map((r) => (
                            <Flag key={r.code} tone={r.code === "MATCHES_OPEN_DUTY" ? "good" : /OVERLAP|UNAVAILABLE|TRANSPORT|ALREADY/.test(r.code) ? "bad" : "info"}>
                              {r.text}
                            </Flag>
                          ))}
                        </span>
                        <p className="muted">
                          Planned: {hours(c.workload.confirmedMs)} h confirmed, {hours(c.workload.tentativeMs)} h awaiting answer. {c.workload.highComplexityAssignments} high-complexity.
                        </p>
                      </li>
                    ))}
                </ul>
              </>
            )}
          </Query>
        </Panel>

        <Panel title={`Selected (${chosen.length})`}>
          {chosen.length === 0 && <EmptyState>Tick people in the list to add them.</EmptyState>}
          <ul className="plain-list">
            {chosen.map((c) => (
              <li className="item" key={c.id}>
                <h3>{c.name}</h3>
                <Field label="Duty">
                  <select onChange={(e) => setTerms(c.id, { dutySpecialization: e.target.value })} value={c.terms.dutySpecialization}>
                    <option value="">No duty</option>
                    {shift.requirements.map((r) => (
                      <option key={r.specialization} value={r.specialization}>
                        {specializationLabel(r.specialization)}
                      </option>
                    ))}
                  </select>
                </Field>
                <label className="checkbox">
                  <input
                    checked={c.terms.isTeamLead}
                    onChange={(e) => setChosen((current) => current.map((x) => ({ ...x, terms: { ...x.terms, isTeamLead: x.id === c.id && e.target.checked } })))}
                    type="checkbox"
                  />
                  Team Lead
                </label>
                <details>
                  <summary>Own times and travel</summary>
                  <div className="form-grid">
                    {MINUTE_FIELDS.map(([key, text]) => (
                      <Field key={key} label={text}>
                        <input
                          min={key.startsWith("travel") ? 0 : undefined}
                          onChange={(e) => setTerms(c.id, { [key]: Math.round(Number(e.target.value) || 0) })}
                          step={1}
                          type="number"
                          value={c.terms[key] as number}
                        />
                      </Field>
                    ))}
                  </div>
                </details>
              </li>
            ))}
          </ul>
          <ActionResult action={action} />
          <div className="form-actions">
            <button className="button-primary" disabled={action.pending || chosen.length === 0} type="submit">
              {action.pending ? "Adding…" : `Assign ${chosen.length || ""}`}
            </button>
          </div>
        </Panel>
      </form>
    </>
  );
}
