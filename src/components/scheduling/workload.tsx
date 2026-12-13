"use client";

// Workload is planned time. Actual time comes only from confirmed attendance
// and is always shown beside it, never mixed into it.

import Link from "next/link";
import { EmptyState, Facts, Flag, PageTitle, Panel, Query } from "@/components/ui";
import { useData } from "@/components/ui/data";
import { formatDuration, hours, label } from "@/lib/client/format";
import type { OwnPerformance, TeamPerformance, TeamWorkload, Workload } from "@/lib/client/types";
import { periodText, usePeriod } from "./period";
import { IndicatorFacts } from "./performance";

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
      {/* Focusable so that a keyboard can scroll it on a narrow screen. */}
      <div aria-label="Planned time by answer" className="table-scroll" role="region" tabIndex={0}>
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

/** Planned and actual of the same recorded assignments only. */
function ActualLine({ figures }: { figures: TeamPerformance["employees"][number]["indicators"] | undefined }) {
  if (!figures) return null;
  return (
    <span className="muted">
      {figures.confirmedActualMs === null || figures.recordedPlannedMs === null
        ? "Actual time: not recorded"
        : `Actual: ${formatDuration(figures.confirmedActualMs)} confirmed, against ${formatDuration(figures.recordedPlannedMs)} planned for the same work`}
    </span>
  );
}

export function TeamWorkloadView() {
  const { query, picker } = usePeriod();
  const report = useData<TeamWorkload>(`/api/workload?${query}`);
  const actual = useData<TeamPerformance>(`/api/performance?${query}`);
  const figures = new Map((actual.data?.employees ?? []).map((e) => [e.employee.id, e.indicators]));
  return (
    <>
      <PageTitle detail="Planned time from shifts, not hours actually worked; confirmed actual time is shown separately. No scores or limits are applied." eyebrow="WORKLOAD" title="Team workload" />
      {picker}
      <Query query={report}>
        {(data) => {
          const top = Math.max(1, ...data.employees.map((e) => e.assignedMs));
          return (
            <div className="stack">
              <p className="muted">
                {periodText(data.period)} · {data.teamSize} people · median {hours(data.medianAssignedMs)} h assigned, {hours(data.medianConfirmedMs)} h confirmed. Lowest first.
              </p>
              <Panel title="Team members">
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
                        <ActualLine figures={figures.get(e.employee.id)} />
                        <details>
                          <summary>All figures</summary>
                          <WorkloadFigures data={e} />
                        </details>
                      </li>
                    ))}
                  </ul>
                )}
              </Panel>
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
  const actual = useData<OwnPerformance>(`/api/me/performance?${query}`);
  return (
    <>
      <PageTitle detail="Planned time from your assignments, not hours actually worked. What a manager confirmed is shown separately." eyebrow="WORKLOAD" title="My workload">
        <Link className="button-secondary" href="/my/attendance">
          My attendance
        </Link>
      </PageTitle>
      {picker}
      <div className="stack">
        <Query query={report}>
          {(data) => (
            <Panel title={periodText(data.period)}>
              <WorkloadFigures data={data} />
            </Panel>
          )}
        </Query>
        <Panel title="Actual work and attendance">
          <Query query={actual}>{(data) => <IndicatorFacts figures={data.indicators} />}</Query>
        </Panel>
      </div>
    </>
  );
}
