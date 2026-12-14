"use client";

// Performance figures: information only. No score, ranking or comparison
// between people, and a missing record is never shown as zero hours.

import Link from "next/link";
import { EmptyState, Facts, PageTitle, Panel, Query } from "@/components/ui";
import { useData } from "@/components/ui/data";
import { formatDuration, label } from "@/lib/client/format";
import type { OwnPerformance, TeamPerformance } from "@/lib/client/types";
import { periodText, usePeriod } from "./period";
import { AttendanceCharts, teamFigures } from "./attendance-summary";

type Indicators = OwnPerformance["indicators"];

const known = (ms: number | null) => (ms === null ? "Not recorded" : formatDuration(ms));
const signed = (ms: number | null) => (ms === null ? "Not recorded" : ms === 0 ? "No difference" : `${ms > 0 ? "+" : "−"}${formatDuration(ms)}`);

export function IndicatorFacts({ figures: f }: { figures: Indicators }) {
  return (
    <div className="stack">
      <Facts
        items={[
          ["Confirmed actual time", known(f.confirmedActualMs)],
          ["Planned for the same recorded work", known(f.recordedPlannedMs)],
          ["Actual minus planned", signed(f.differenceMs)],
          ["All planned time", formatDuration(f.plannedMs)],
          ["Reported (not necessarily confirmed)", f.reportedCount ? formatDuration(f.reportedActualMs) : "No reports"],
          ["Breaks in recorded work", formatDuration(f.breakMinutes * 60_000)],
          f.duplicatedTravelMinutes ? ["Travel counted once with transport", formatDuration(f.duplicatedTravelMinutes * 60_000)] : null,
        ]}
      />
      <Facts
        items={[
          ["Attendance recorded", `${f.recorded} of ${f.accepted} accepted`],
          ["Ended but not recorded", `${f.notRecorded} of ${f.ended} ended`],
          ["Attended in full", f.attendance.full],
          ["Attended partly", f.attendance.partial],
          ["Did not attend", f.attendance.noShow],
          ["Excused", f.attendance.excused],
          ["Done", `${f.completion.done} of ${f.ended} ended`],
          ["Not performed", f.completion.notPerformed],
          ["Still open", f.completion.open],
          f.completion.doneUnconfirmed ? ["Done, attendance not confirmed", f.completion.doneUnconfirmed] : null,
          ["Late acceptances", f.lateAcceptances],
          ["Declined", f.declines.initial],
          ["Withdrawn after accepting", f.declines.withdrawals],
          f.declines.unclassified ? ["Declined or withdrawn (older records)", f.declines.unclassified] : null,
          ["Late withdrawals", f.declines.lateWithdrawals],
        ]}
      />
      <p className="muted">
        Counts are of assignments whose planned start is in the period. Pending and declined ones are never counted as absences.
        {f.approximate && " Work crossing the edge of the period is split in proportion, so these hours are approximate."}
      </p>
    </div>
  );
}

/** Figures of one person for a chosen period. `url` has no query string. */
function PersonFigures({ url, title }: { url: string; title: string }) {
  const { query, picker } = usePeriod();
  const report = useData<OwnPerformance>(`${url}?${query}`);
  return (
    <Panel title={title}>
      {picker}
      <Query query={report}>
        {(data) => (
          <>
            <p className="muted">{periodText(data.period)}</p>
            <IndicatorFacts figures={data.indicators} />
          </>
        )}
      </Query>
    </Panel>
  );
}

export const EmployeePerformancePanel = ({ employeeId }: { employeeId: string }) => <PersonFigures title="Attendance and performance" url={`/api/performance/employees/${employeeId}`} />;

export function TeamPerformanceView() {
  const { query, picker } = usePeriod();
  const report = useData<TeamPerformance>(`/api/performance?${query}`);
  return (
    <>
      <PageTitle detail="Planned and confirmed actual time and attendance. Listed by name; nothing is scored or ranked." eyebrow="PERFORMANCE" title="Team performance">
        <Link className="button-secondary" href="/attendance">
          Attendance
        </Link>
      </PageTitle>
      {picker}
      <Query query={report}>
        {(data) => (
          <div className="stack">
            <p className="muted">{periodText(data.period)}</p>
            {data.employees.length > 0 && (
              <Panel hint="Counts of the whole team." title="Team summary">
                <AttendanceCharts figures={teamFigures(data)} />
              </Panel>
            )}
            <Panel title="Team members">
              {data.employees.length === 0 ? (
                <EmptyState>No team members.</EmptyState>
              ) : (
                <ul className="member-grid">
                  {data.employees.map(({ employee, indicators: f }) => (
                    <li className="item" key={employee.id}>
                      <h3>
                        <Link href={`/employees/${employee.id}`}>{employee.displayName}</Link>
                        {!employee.isActive && " (inactive)"}
                      </h3>
                      <p>
                        Confirmed actual: <strong>{known(f.confirmedActualMs)}</strong> · recorded {f.recorded} of {f.accepted} accepted · not recorded {f.notRecorded} of {f.ended} ended
                      </p>
                      <details>
                        <summary>All figures</summary>
                        <IndicatorFacts figures={f} />
                      </details>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
            <Panel title="Why assignments were declined">
              {data.declineReasons ? (
                <Facts items={Object.entries(data.declineReasons).map(([code, count]) => [label(code), count] as [string, number])} />
              ) : (
                <EmptyState>Shown only when at least three different people declined, so that no one can be identified.</EmptyState>
              )}
            </Panel>
          </div>
        )}
      </Query>
    </>
  );
}
