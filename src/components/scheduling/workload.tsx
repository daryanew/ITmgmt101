"use client";

// Planned time, never hours worked: there is no attendance data yet.

import Link from "next/link";
import { useState } from "react";
import { EmptyState, Facts, Field, Flag, PageTitle, Panel, Query } from "@/components/ui";
import { useData } from "@/components/ui/data";
import { formatDay, formatDuration, hours, label, today } from "@/lib/client/format";
import type { TeamWorkload, Workload } from "@/lib/client/types";

function usePeriod() {
  const [period, setPeriod] = useState("week");
  const [date, setDate] = useState(today());
  const picker = (
    <div className="toolbar">
      <div className="row">
        <div aria-label="Period" className="segmented" role="group">
          {["day", "week", "month"].map((name) => (
            <button aria-pressed={period === name} key={name} onClick={() => setPeriod(name)} type="button">
              {label(name.toUpperCase())}
            </button>
          ))}
        </div>
        <Field label="Containing">
          <input onChange={(e) => e.target.value && setDate(e.target.value)} type="date" value={date} />
        </Field>
      </div>
    </div>
  );
  return { query: `period=${period}&date=${date}`, picker };
}

const periodText = (p: Workload["period"]) => (p.firstDate === p.lastDate ? formatDay(p.firstDate) : `${formatDay(p.firstDate)} – ${formatDay(p.lastDate)}`);

export function WorkloadFigures({ data }: { data: Omit<Workload, "period"> }) {
  return (
    <div className="stack">
      <Facts
        items={[
          ["Planned (assigned)", formatDuration(data.assignedMs)],
          ["Confirmed", formatDuration(data.confirmedMs)],
          ["Awaiting answer", formatDuration(data.tentativeMs)],
          ["Time occupied", formatDuration(data.occupiedMs)],
          ["In conflict", formatDuration(data.conflictMs)],
          ["Assignments", data.eligibleAssignmentCount],
          ["Legacy tasks without a time", data.unscheduledBacklogCount],
        ]}
      />
      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              <th scope="col">Planned time</th>
              <th scope="col">Work</th>
              <th scope="col">Travel before</th>
              <th scope="col">Travel after</th>
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            {(["confirmed", "tentative", "assigned"] as const).map((key) => (
              <tr key={key}>
                <th scope="row">{key === "tentative" ? "Awaiting answer" : label(key.toUpperCase())}</th>
                <td>{formatDuration(data[key].operationalMs)}</td>
                <td>{formatDuration(data[key].travelBeforeMs)}</td>
                <td>{formatDuration(data[key].travelAfterMs)}</td>
                <td>{formatDuration(data[key].totalMs)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="muted">
        Assignments by complexity (confirmed + awaiting): {(["LOW", "MEDIUM", "HIGH"] as const).map((c) => `${label(c)} ${data.complexity[c].confirmed}+${data.complexity[c].tentative}`).join(" · ")}
      </p>
    </div>
  );
}

export function TeamWorkloadView() {
  const { query, picker } = usePeriod();
  const report = useData<TeamWorkload>(`/api/workload?${query}`);
  return (
    <>
      <PageTitle detail="Planned time from shifts, not hours actually worked. No scores or limits are applied." eyebrow="WORKLOAD" title="Team workload" />
      {picker}
      <Query query={report}>
        {(data) => {
          const top = Math.max(1, ...data.employees.map((e) => e.assignedMs));
          return (
            <div className="stack">
              <p className="muted">
                {periodText(data.period)} · {data.teamSize} people · median {hours(data.medianAssignedMs)} h assigned, {hours(data.medianConfirmedMs)} h confirmed. Lowest first.
              </p>
              {data.employees.length === 0 ? (
                <EmptyState>No team members.</EmptyState>
              ) : (
                <ul className="plain-list">
                  {data.employees.map((e) => (
                    <li className="item" key={e.employee.id}>
                      <div className="row spread">
                        <h3>
                          <Link href={`/employees/${e.employee.id}`}>{e.employee.displayName}</Link>
                          {!e.employee.isActive && " (inactive)"}
                        </h3>
                        <span>
                          <strong>{formatDuration(e.assignedMs)}</strong> <span className="muted">({e.assignedRank.differenceFromMedianMs >= 0 ? "+" : "−"}{hours(Math.abs(e.assignedRank.differenceFromMedianMs))} h from median)</span>
                        </span>
                      </div>
                      <div aria-hidden="true" className="bar">
                        <span style={{ width: `${(e.confirmedMs / top) * 100}%` }} />
                        <span style={{ width: `${(Math.max(0, e.assignedMs - e.confirmedMs) / top) * 100}%` }} />
                      </div>
                      <span className="row">
                        <span className="muted">
                          {hours(e.confirmedMs)} h confirmed, {hours(e.tentativeMs)} h awaiting
                        </span>
                        {e.conflictMs > 0 && <Flag tone="bad">{hours(e.conflictMs)} h in conflict</Flag>}
                        {e.coverageIssues.length > 0 && <Flag>Invalid transport link</Flag>}
                        {e.invalidAssignmentIds.length > 0 && <Flag tone="bad">{e.invalidAssignmentIds.length} record(s) not counted</Flag>}
                      </span>
                      <details>
                        <summary>All figures</summary>
                        <WorkloadFigures data={e} />
                      </details>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
        }}
      </Query>
    </>
  );
}

export function OwnWorkloadView() {
  const { query, picker } = usePeriod();
  const report = useData<Workload>(`/api/me/workload?${query}`);
  return (
    <>
      <PageTitle detail="Planned time from your assignments, not hours actually worked." eyebrow="WORKLOAD" title="My workload" />
      {picker}
      <Query query={report}>
        {(data) => (
          <Panel title={periodText(data.period)}>
            <WorkloadFigures data={data} />
          </Panel>
        )}
      </Query>
    </>
  );
}
