"use client";

// Performance figures: information only. No score, ranking or comparison
// between people, and a missing record is never shown as zero hours.

import Link from "next/link";
import { EmptyState, Facts, Flag, InfoTip, Kpis, More, PageTitle, Panel, Query } from "@/components/ui";
import { useData } from "@/components/ui/data";
import { formatDuration, label } from "@/lib/client/format";
import type { OwnPerformance, TeamPerformance } from "@/lib/client/types";
import { periodText, usePeriod } from "./period";
import { AttendanceCharts, teamFigures } from "./attendance-summary";

type Indicators = OwnPerformance["indicators"];

const known = (ms: number | null) => (ms === null ? "Not recorded" : formatDuration(ms));
const signed = (ms: number | null) => (ms === null ? "Not recorded" : ms === 0 ? "No difference" : `${ms > 0 ? "+" : "−"}${formatDuration(ms)}`);

const hasWork = (f: Indicators) =>
  f.plannedMs > 0 || f.accepted > 0 || f.recorded > 0 || f.reportedCount > 0 || f.confirmedActualMs !== null || f.lateAcceptances > 0 || f.declines.initial + f.declines.withdrawals + f.declines.unclassified > 0;

export function IndicatorFacts({ figures: f }: { figures: Indicators }) {
  if (!hasWork(f)) return <EmptyState>No work in this period.</EmptyState>;
  return (
    <div className="stack">
      <Facts
        items={[
          ["Actual hours", known(f.confirmedActualMs)],
          ["Planned for recorded work", known(f.recordedPlannedMs)],
          ["Difference", signed(f.differenceMs)],
          ["All planned", formatDuration(f.plannedMs)],
          ["Self-reported", f.reportedCount ? formatDuration(f.reportedActualMs) : "No reports"],
          ["Breaks", formatDuration(f.breakMinutes * 60_000)],
          f.duplicatedTravelMinutes ? ["Travel counted once with transport", formatDuration(f.duplicatedTravelMinutes * 60_000)] : null,
        ]}
      />
      <Facts
        items={[
          ["Recorded", `${f.recorded} of ${f.accepted} accepted`],
          ["Missing records", `${f.notRecorded} of ${f.ended} ended`],
          ["Attended in full", f.attendance.full],
          ["Attended partly", f.attendance.partial],
          ["Did not attend", f.attendance.noShow],
          ["Excused", f.attendance.excused],
          ["Done", `${f.completion.done} of ${f.ended} ended`],
          ["Not performed", f.completion.notPerformed],
          ["Still open", f.completion.open],
          f.completion.doneUnconfirmed ? ["Done, not confirmed", f.completion.doneUnconfirmed] : null,
          ["Late acceptances", f.lateAcceptances],
          ["Declined", f.declines.initial],
          ["Withdrawals", f.declines.withdrawals],
          f.declines.unclassified ? ["Declined or withdrawn (older records)", f.declines.unclassified] : null,
          ["Late withdrawals", f.declines.lateWithdrawals],
        ]}
      />
      <p className="muted">
        {f.approximate && "Hours are approximate. "}
        <InfoTip about="these figures">Counts cover assignments planned to start in the period. Pending and declined ones are never counted as absences. Work crossing the edge of the period is split in proportion.</InfoTip>
      </p>
    </div>
  );
}

/** The four headline figures of one person or of a whole team, added from the same indicators. */
function Headline({ figures }: { figures: Indicators[] }) {
  const sum = (of: (f: Indicators) => number) => figures.reduce((total, f) => total + of(f), 0);
  const recorded = figures.filter((f) => f.confirmedActualMs !== null);
  const missing = sum((f) => f.notRecorded);
  const ended = sum((f) => f.ended);
  return (
    <Kpis
      items={[
        { title: "Actual hours", value: recorded.length ? formatDuration(recorded.reduce((total, f) => total + (f.confirmedActualMs ?? 0), 0)) : "Not recorded", info: "Hours confirmed from attendance." },
        { title: "Attendance recorded", value: `${sum((f) => f.recorded)} / ${sum((f) => f.accepted)}`, detail: "of accepted" },
        { title: "Missing records", value: missing, alert: missing > 0, detail: "ended work" },
        { title: "Completed", value: ended ? `${sum((f) => f.completion.done)} / ${ended}` : "None ended", detail: ended ? "of ended" : undefined },
      ]}
    />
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
          <div className="stack">
            <p className="muted">{periodText(data.period)}</p>
            {hasWork(data.indicators) ? (
              <>
                <Headline figures={[data.indicators]} />
                <More>
                  <IndicatorFacts figures={data.indicators} />
                </More>
              </>
            ) : (
              <EmptyState>No work in this period.</EmptyState>
            )}
          </div>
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
      <PageTitle info="Planned and confirmed actual time and attendance. People are listed by name; nothing is scored or ranked." title="Team performance">
        <Link className="button-secondary" href="/attendance">
          Attendance
        </Link>
      </PageTitle>
      {picker}
      <Query query={report}>
        {(data) => {
          const active = data.employees.filter((e) => hasWork(e.indicators));
          const idle = data.employees.filter((e) => !hasWork(e.indicators));
          return (
            <div className="stack">
              <p className="muted">{periodText(data.period)}</p>
              {active.length === 0 ? (
                <EmptyState>No work in this period.</EmptyState>
              ) : (
                <>
                  <Headline figures={teamFigures(data)} />
                  <Panel title="Attendance">
                    <AttendanceCharts figures={teamFigures(data)} show="outcomes" />
                  </Panel>
                  <Panel title="People">
                    <ul className="member-grid">
                      {active.map(({ employee, indicators: f }) => (
                        <li className="item" key={employee.id}>
                          <div className="row spread">
                            <h3>
                              <Link href={`/employees/${employee.id}`}>{employee.displayName}</Link>
                              {!employee.isActive && " (inactive)"}
                            </h3>
                            {f.notRecorded > 0 && <Flag>{f.notRecorded} missing</Flag>}
                          </div>
                          <p>
                            Actual <strong>{known(f.confirmedActualMs)}</strong> · recorded {f.recorded} / {f.accepted}
                          </p>
                          <details>
                            <summary>All figures</summary>
                            <IndicatorFacts figures={f} />
                          </details>
                        </li>
                      ))}
                    </ul>
                  </Panel>
                </>
              )}
              <More>
                {active.length > 0 && (
                  <Panel title="Records and completion">
                    <AttendanceCharts figures={teamFigures(data)} show="records" />
                  </Panel>
                )}
                <Panel title="Decline reasons">
                  {data.declineReasons ? (
                    <Facts items={Object.entries(data.declineReasons).map(([code, count]) => [label(code), count] as [string, number])} />
                  ) : (
                    <EmptyState>Shown only when at least three different people declined, so that no one can be identified.</EmptyState>
                  )}
                </Panel>
                {idle.length > 0 && (
                  <Panel title="No work this period">
                    <p className="row">
                      {idle.map(({ employee }) => (
                        <Link className="text-link" href={`/employees/${employee.id}`} key={employee.id}>
                          {employee.displayName}
                        </Link>
                      ))}
                    </p>
                  </Panel>
                )}
              </More>
            </div>
          );
        }}
      </Query>
    </>
  );
}
