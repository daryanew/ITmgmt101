"use client";

// Workload is planned time. Actual time comes only from confirmed attendance
// and is always shown beside it, never mixed into it.

import Link from "next/link";
import { EmptyState, Facts, Flag, Kpis, More, PageTitle, Panel, Query, ResponseBadge } from "@/components/ui";
import { useData } from "@/components/ui/data";
import { ChartArea, Legend, StackedBar } from "@/components/ui/charts";
import { formatDuration, formatRange, hours, label, startOfDay, today } from "@/lib/client/format";
import type { OwnPerformance, OwnSchedule, TeamPerformance, TeamWorkload, Workload } from "@/lib/client/types";
import { periodText, usePeriod } from "./period";
import { IndicatorFacts } from "./performance";

export function WorkloadFigures({ data }: { data: Omit<Workload, "period"> }) {
  if (data.assignedMs === 0 && data.eligibleAssignmentCount === 0 && data.unscheduledBacklogCount === 0) return <EmptyState>No planned shifts in this period.</EmptyState>;
  const complexity = (["LOW", "MEDIUM", "HIGH"] as const).filter((c) => data.complexity[c].confirmed + data.complexity[c].tentative > 0);
  return (
    <div className="stack">
      <Facts
        items={[
          ["Planned", formatDuration(data.assignedMs)],
          ["Accepted", formatDuration(data.confirmedMs)],
          ["Awaiting answer", formatDuration(data.tentativeMs)],
          ["Time occupied", formatDuration(data.occupiedMs)],
          ["Conflicts", formatDuration(data.conflictMs)],
          ["Assignments", data.eligibleAssignmentCount],
          data.unscheduledBacklogCount ? ["Tasks without a time", data.unscheduledBacklogCount] : null,
        ]}
      />
      {data.assignedMs > 0 && (
        // Focusable so that a keyboard can scroll it on a narrow screen.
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
                  <th scope="row">{key === "tentative" ? "Awaiting" : key === "confirmed" ? "Accepted" : "All planned"}</th>
                  <td>{formatDuration(data[key].operationalMs)}</td>
                  <td>{formatDuration(data[key].travelBeforeMs)}</td>
                  <td>{formatDuration(data[key].travelAfterMs)}</td>
                  <td>{formatDuration(data[key].totalMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {complexity.length > 0 && (
        <p className="muted">
          Complexity (accepted + awaiting): {complexity.map((c) => `${label(c)} ${data.complexity[c].confirmed}+${data.complexity[c].tentative}`).join(" · ")}
        </p>
      )}
    </div>
  );
}

const CONFIRMED = "#2f6b3a";
const AWAITING = "#7fb046";

/** Planned hours of those who have any, on one scale, in the order received, with the team median. */
function LoadChart({ people, medianMs }: { people: TeamWorkload["employees"]; medianMs: number }) {
  const top = Math.max(1, medianMs, ...people.map((e) => e.assignedMs));
  const median = (medianMs / top) * 100;
  return (
    <ChartArea>
      <Legend
        items={[
          { key: "confirmed", name: "Accepted", color: CONFIRMED },
          { key: "awaiting", name: "Awaiting", color: AWAITING },
        ]}
      />
      <p className="legend">
        <span aria-hidden="true" className="median-key" />
        Median {hours(medianMs)} h
      </p>
      <ul aria-label="Planned hours by person" className="load-chart">
        {people.map((e) => (
          <li key={e.employee.id}>
            <Link href={`/employees/${e.employee.id}`}>{e.employee.displayName}</Link>
            <span className="load-plot">
              <StackedBar
                label={e.employee.displayName}
                max={top}
                segments={[
                  { key: "confirmed", name: "Accepted", value: e.confirmedMs, text: formatDuration(e.confirmedMs), color: CONFIRMED },
                  { key: "awaiting", name: "Awaiting", value: Math.max(0, e.assignedMs - e.confirmedMs), text: formatDuration(e.tentativeMs), color: AWAITING },
                ]}
              />
              {median > 0 && <span aria-hidden="true" className="load-median" style={{ left: `${median}%` }} />}
            </span>
            <span className="load-value">{formatDuration(e.assignedMs)}</span>
          </li>
        ))}
      </ul>
    </ChartArea>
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

function Problems({ person: e }: { person: TeamWorkload["employees"][number] }) {
  return (
    <span className="row">
      {e.conflictMs > 0 && <Flag tone="bad">{hours(e.conflictMs)} h in conflict</Flag>}
      {e.coverageIssues.length > 0 && <Flag>Invalid transport link</Flag>}
      {e.invalidAssignmentIds.length > 0 && <Flag tone="bad">{e.invalidAssignmentIds.length} record(s) not counted</Flag>}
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
      <PageTitle info="Planned time comes from shifts. It is not the hours actually worked, and no scores or limits are applied." title="Team workload" />
      {picker}
      <Query query={report}>
        {(data) => {
          if (data.employees.length === 0) return <EmptyState>No team members.</EmptyState>;
          const planned = data.employees.filter((e) => e.assignedMs > 0);
          const problems = data.employees.filter((e) => e.conflictMs > 0 || e.coverageIssues.length > 0 || e.invalidAssignmentIds.length > 0);
          const idle = data.employees.length - planned.length;
          return (
            <div className="stack">
              <p className="muted">{periodText(data.period)}</p>
              <Kpis
                items={[
                  { title: "Team", value: data.teamSize, detail: `${planned.length} with planned work` },
                  { title: "Median planned", value: `${hours(data.medianAssignedMs)} h` },
                  { title: "Median accepted", value: `${hours(data.medianConfirmedMs)} h` },
                  { title: "Need attention", value: problems.length, alert: problems.length > 0, info: "Conflicts, invalid transport links or records that could not be counted." },
                ]}
              />
              {problems.length > 0 && (
                <Panel title="Needs attention">
                  <ul className="compact-list">
                    {problems.map((e) => (
                      <li key={e.employee.id}>
                        <Link className="text-link" href={`/employees/${e.employee.id}`}>
                          {e.employee.displayName}
                        </Link>
                        <Problems person={e} />
                      </li>
                    ))}
                  </ul>
                </Panel>
              )}
              <Panel title="Planned hours">
                {planned.length === 0 ? <EmptyState>No planned hours in this period.</EmptyState> : <LoadChart medianMs={data.medianAssignedMs} people={planned} />}
                {planned.length > 0 && idle > 0 && <p className="muted">{idle} without planned hours.</p>}
              </Panel>
              <More>
                <ul className="member-grid">
                  {data.employees.map((e) => (
                    <li className="item" key={e.employee.id}>
                      <div className="row spread">
                        <h3>
                          <Link href={`/employees/${e.employee.id}`}>{e.employee.displayName}</Link>
                          {!e.employee.isActive && " (inactive)"}
                        </h3>
                        <span>
                          <strong>{formatDuration(e.assignedMs)}</strong>{" "}
                          <span className="muted">
                            ({e.assignedRank.differenceFromMedianMs >= 0 ? "+" : "−"}
                            {hours(Math.abs(e.assignedRank.differenceFromMedianMs))} h vs median)
                          </span>
                        </span>
                      </div>
                      <Problems person={e} />
                      <ActualLine figures={figures.get(e.employee.id)} />
                      <details>
                        <summary>All figures</summary>
                        <WorkloadFigures data={e} />
                      </details>
                    </li>
                  ))}
                </ul>
              </More>
            </div>
          );
        }}
      </Query>
    </>
  );
}

/** Planned and actual of the same recorded work, so the two bars compare like with like. */
function PlanVsActual({ figures: f }: { figures: OwnPerformance["indicators"] }) {
  if (f.confirmedActualMs === null || f.recordedPlannedMs === null) return <EmptyState>No confirmed hours yet.</EmptyState>;
  const top = Math.max(1, f.recordedPlannedMs, f.confirmedActualMs);
  return (
    <ChartArea>
      <ul aria-label="Planned and actual hours" className="load-chart">
        {(
          [
            ["Planned", f.recordedPlannedMs, AWAITING],
            ["Actual", f.confirmedActualMs, CONFIRMED],
          ] as const
        ).map(([name, ms, color]) => (
          <li key={name}>
            <span>{name}</span>
            <span className="load-plot">
              <StackedBar max={top} segments={[{ key: name, name, value: ms, text: formatDuration(ms), color }]} />
            </span>
            <span className="load-value">{formatDuration(ms)}</span>
          </li>
        ))}
      </ul>
      {f.approximate && <p className="muted">Approximate: some work crosses the edge of the period.</p>}
    </ChartArea>
  );
}

function AttendanceSummary({ figures: f }: { figures: OwnPerformance["indicators"] }) {
  if (f.accepted === 0) return <EmptyState>No accepted shifts in this period.</EmptyState>;
  const rows: Array<[string, number | string]> = [["Recorded", `${f.recorded} of ${f.accepted}`]];
  if (f.recorded > 0) {
    rows.push(["Attended in full", f.attendance.full]);
    if (f.attendance.partial) rows.push(["Attended partly", f.attendance.partial]);
    if (f.attendance.noShow) rows.push(["Did not attend", f.attendance.noShow]);
    if (f.attendance.excused) rows.push(["Excused", f.attendance.excused]);
  }
  return <Facts items={rows} />;
}

export function OwnWorkloadView() {
  const { query, picker } = usePeriod();
  const report = useData<Workload>(`/api/me/workload?${query}`);
  const actual = useData<OwnPerformance>(`/api/me/performance?${query}`);
  // Upcoming shifts are from today onwards, whatever period is chosen above.
  const schedule = useData<OwnSchedule>(`/api/me/schedule?from=${startOfDay(today())}`);
  const upcoming = (schedule.data?.assignments ?? []).filter((a) => a.status !== "CANCELLED" && a.status !== "DONE" && a.status !== "NOT_PERFORMED" && a.responseStatus !== "DECLINED" && a.shift.status !== "CANCELLED");
  return (
    <>
      <PageTitle info="Planned hours come from your shifts. Actual hours count only after a manager confirms your attendance." title="My workload">
        <Link className="button-secondary" href="/my/attendance">
          My attendance
        </Link>
      </PageTitle>
      {picker}
      <Query query={report}>
        {(data) => (
          <Query query={actual}>
            {({ indicators }) => (
              <div className="stack">
                <p className="muted">{periodText(data.period)}</p>
                <Kpis
                  items={[
                    { title: "Planned hours", value: formatDuration(data.assignedMs) },
                    { title: "Accepted hours", value: formatDuration(data.confirmedMs), info: "Planned hours of the shifts you accepted." },
                    { title: "Actual hours", value: indicators.confirmedActualMs === null ? "Not recorded" : formatDuration(indicators.confirmedActualMs), info: "Hours confirmed by a manager." },
                    { title: "Upcoming shifts", value: schedule.data ? `${upcoming.length}${schedule.data.nextCursor ? "+" : ""}` : "…", detail: "From today" },
                  ]}
                />
                <Panel hint="Only shifts with confirmed attendance, so both bars cover the same work." title="Planned vs actual">
                  <PlanVsActual figures={indicators} />
                </Panel>
                <Panel
                  actions={
                    <Link className="text-link" href="/my/schedule">
                      Full schedule
                    </Link>
                  }
                  title="Next shifts"
                >
                  <Query query={schedule}>
                    {() =>
                      upcoming.length === 0 ? (
                        <EmptyState>No upcoming shifts.</EmptyState>
                      ) : (
                        <ul className="compact-list">
                          {upcoming.slice(0, 3).map((a) => (
                            <li key={a.id}>
                              <span>
                                <Link className="text-link" href={`/my/assignments/${a.id}`}>
                                  {a.shift.title}
                                </Link>
                                <br />
                                <span className="muted">{formatRange(a.plannedStartAt, a.plannedEndAt)}</span>
                              </span>
                              <ResponseBadge response={a.responseStatus} />
                            </li>
                          ))}
                        </ul>
                      )
                    }
                  </Query>
                </Panel>
                <Panel title="Attendance">
                  <AttendanceSummary figures={indicators} />
                </Panel>
                <More>
                  <Panel title="Planned time">
                    <WorkloadFigures data={data} />
                  </Panel>
                  <Panel title="Attendance and responses">
                    <IndicatorFacts figures={indicators} />
                  </Panel>
                </More>
              </div>
            )}
          </Query>
        )}
      </Query>
    </>
  );
}
