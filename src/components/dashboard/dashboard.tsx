"use client";

// The manager's operational overview. Every figure comes from the server; this
// file only shows them. An unknown value is written as unknown, never as zero.

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import { periodText } from "@/components/scheduling/period";
import { EmptyState, Facts, Field, Flag, PageTitle, Panel, Query } from "@/components/ui";
import { ChartArea, Legend, StackedBar } from "@/components/ui/charts";
import { Icon, type IconName } from "@/components/ui/icons";
import { useData } from "@/components/ui/data";
import { formatDuration, formatRange, label, today } from "@/lib/client/format";
import type { getDashboard } from "@/lib/dashboard/service";
import type { DashboardList } from "@/lib/dashboard/types";
import { EVENT_STATUSES } from "@/lib/events/types";
import { filterQuery, withQuery } from "./filters";

type View = Awaited<ReturnType<typeof getDashboard>>;

const PERIODS = [
  ["day", "Today"],
  ["week", "This week"],
  ["month", "This month"],
] as const;

function Filters({ choices }: { choices: View["eventChoices"] }) {
  const router = useRouter();
  const params = useSearchParams();
  const custom = params.has("from") || params.has("to");
  const [showRange, setShowRange] = useState(custom);
  const [from, setFrom] = useState(params.get("from") ?? today());
  const [to, setTo] = useState(params.get("to") ?? today());
  const go = (changes: Record<string, string | null>) => router.replace(withQuery("/", filterQuery(params, changes)), { scroll: false });
  const period = params.get("period") ?? "week";
  const eventId = params.get("eventId") ?? "";
  const backwards = from > to;

  return (
    <form
      aria-label="Filters"
      className="toolbar dashboard-filters"
      onSubmit={(e) => {
        e.preventDefault();
        if (from && to && !backwards) go({ period: null, date: null, from, to });
      }}
    >
      <div aria-label="Period" className="segmented" role="group">
        {PERIODS.map(([value, text]) => (
          <button
            aria-pressed={!showRange && !custom && period === value}
            key={value}
            onClick={() => {
              setShowRange(false);
              go({ period: value, date: null, from: null, to: null });
            }}
            type="button"
          >
            {text}
          </button>
        ))}
        <button aria-pressed={showRange || custom} onClick={() => setShowRange(true)} type="button">
          Custom
        </button>
      </div>
      {(showRange || custom) && (
        <div className="row">
          <Field label="From">
            <input onChange={(e) => setFrom(e.target.value)} required type="date" value={from} />
          </Field>
          <Field hint={backwards ? "Not before the start date" : undefined} label="To">
            <input min={from} onChange={(e) => setTo(e.target.value)} required type="date" value={to} />
          </Field>
          <button className="button-secondary" disabled={backwards} type="submit">
            Apply dates
          </button>
        </div>
      )}
      <div className="row">
        <Field label="Event">
          <select aria-label="Event" onChange={(e) => go({ eventId: e.target.value || null })} value={eventId}>
            <option value="">All events and standalone shifts</option>
            {eventId && !choices.some((c) => c.id === eventId) && <option value={eventId}>Selected event (outside this period)</option>}
            {choices.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Event status">
          <select aria-label="Event status" onChange={(e) => go({ status: e.target.value || null })} value={params.get("status") ?? ""}>
            <option value="">Any status</option>
            {EVENT_STATUSES.map((status) => (
              <option key={status} value={status}>
                {label(status)}
              </option>
            ))}
          </select>
        </Field>
      </div>
    </form>
  );
}

/** One headline figure with the list behind it. */
function Tile({ title, value, detail, href, icon, alert, children }: { title: string; value: ReactNode; detail: string; href: string; icon: IconName; alert?: boolean; children?: ReactNode }) {
  return (
    <li>
      <Link className={alert ? "kpi kpi-alert" : "kpi"} href={href}>
        <span className="kpi-title">
          {title}
          <Icon name={icon} />
        </span>
        <span className="kpi-value">{value}</span>
        {children}
        <span className="kpi-detail">{detail}</span>
      </Link>
    </li>
  );
}

type Bar = { key: string; name: string; value: number; text: string; href?: string; light?: boolean };

/** Horizontal bars on one scale, each written out: colour and length are never the only carrier. */
function Bars({ bars, title }: { bars: Bar[]; title: string }) {
  const max = Math.max(1, ...bars.map((b) => b.value));
  return (
    <ul aria-label={title} className="bars">
      {bars.map((b) => (
        <li key={b.key}>
          <span className="bar-name">{b.href ? <Link className="text-link" href={b.href}>{b.name}</Link> : b.name}</span>
          <span aria-hidden="true" className="bar-track">
            {b.value > 0 && <span className={b.light ? "bar-fill bar-light" : "bar-fill"} style={{ width: `${(b.value / max) * 100}%` }} />}
          </span>
          <span className="bar-value">{b.text}</span>
        </li>
      ))}
    </ul>
  );
}

const STAFFING = { confirmed: "#2f6b3a", tentative: "#7fb046", missing: "#c2412d" };

/** Required places of the listed events: filled, awaiting an answer, and missing. */
function StaffingByEvent({ rows }: { rows: View["eventTable"]["rows"] }) {
  const staffed = rows.filter((e) => e.staffing.confirmed + e.staffing.tentative + e.staffing.missing > 0);
  if (staffed.length === 0) return <EmptyState>No places are required by these events.</EmptyState>;
  return (
    <ChartArea>
      <ul className="staffing-chart">
        {staffed.map((e) => {
          const s = e.staffing;
          return (
            <li key={e.id}>
              <span className="row spread">
                <Link className="text-link" href={`/events/${e.id}`}>
                  {e.name}
                </Link>
                <span className="muted">
                  {s.confirmed} confirmed · {s.tentative} awaiting · {s.missing} missing
                </span>
              </span>
              <StackedBar
                label={e.name}
                segments={[
                  { key: "confirmed", name: "Confirmed", value: s.confirmed, text: String(s.confirmed), color: STAFFING.confirmed },
                  { key: "tentative", name: "Awaiting answer", value: s.tentative, text: String(s.tentative), color: STAFFING.tentative },
                  { key: "missing", name: "Missing", value: s.missing, text: String(s.missing), color: STAFFING.missing },
                ]}
              />
            </li>
          );
        })}
      </ul>
      <Legend
        items={[
          { key: "confirmed", name: "Confirmed", color: STAFFING.confirmed },
          { key: "tentative", name: "Awaiting answer", color: STAFFING.tentative },
          { key: "missing", name: "Missing", color: STAFFING.missing },
        ]}
      />
    </ChartArea>
  );
}

const known = (ms: number | null, unknown: string) => (ms === null ? unknown : formatDuration(ms));

function Figures({ data, query }: { data: View; query: string }) {
  const { counts: c, staffing: s, workforce: w } = data;
  const list = (type: DashboardList) => withQuery("/dashboard/items", new URLSearchParams([...new URLSearchParams(query), ["type", type]]).toString());
  const params = new URLSearchParams(query);

  const actions: Array<[DashboardList, string, number, string]> = [
    ["shortages", "Staffing shortages", c.shortages, "Add people to required duties"],
    ["missingLeads", "Missing Team Leads", c.missingLeads, "Name a lead or wait for the answer"],
    ["conflicts", "Unresolved conflicts", c.conflicts, "Move the work or record an override"],
    ["pending", "Pending employee responses", c.pending, "Follow up with the employee"],
    ["reports", "Reports awaiting review", c.reports, "Approve, correct or return"],
    ["attendance", "Missing attendance", c.attendance, "Record what happened"],
    ["inactiveManagers", "Events with an inactive manager", c.inactiveManagers, "Choose a new responsible manager"],
  ];

  return (
    <div className="stack">
      <Panel title="Action centre">
        <ul className="actions-list">
          {actions.map(([type, name, count, hint]) => (
            <li key={type}>
              <Link className={count > 0 ? "action-row action-row-open" : "action-row"} href={list(type)}>
                <span className={count > 0 ? "action-count action-open" : "action-count"}>{count}</span>
                <span>
                  <strong>{name}</strong>
                  <span className="muted">{count > 0 ? hint : "Nothing to do"}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
        {w.reportsOutsidePeriod > 0 && (
          <p className="muted">
            {w.reportsOutsidePeriod} more report(s) await review outside this period.{" "}
            <Link className="text-link" href="/attendance">
              Open all of them
            </Link>
          </p>
        )}
        {s.unchecked > 0 && <p className="note-box">{s.unchecked} assignment(s) could not be checked for conflicts.</p>}
      </Panel>

      <Panel title="Overview">
        <ul className="kpi-grid">
          <Tile detail="Draft or confirmed, not ended" href={list("upcoming")} icon="events" title="Upcoming events" value={c.upcoming} />
          <Tile detail="In progress" href={list("active")} icon="schedule" title="Active events" value={c.active} />
          <Tile
            detail={s.openShifts ? `${s.ready} of ${s.openShifts} open shifts ready` : "No open shifts in this period"}
            href={list("notReady")}
            icon="people"
            alert={s.ready < s.openShifts}
            title="Staffing readiness"
            value={s.openShifts ? `${Math.floor((s.ready / s.openShifts) * 100)}%` : "Not available"}
          >
            {s.openShifts > 0 && (
              <span aria-hidden="true" className="bar-track">
                {s.ready > 0 && <span className="bar-fill" style={{ width: `${(s.ready / s.openShifts) * 100}%` }} />}
              </span>
            )}
          </Tile>
          <Tile detail="Invitations not answered" href={list("pending")} icon="availability" alert={c.pending > 0} title="Awaiting answers" value={c.pending} />
          <Tile detail={`In ${c.shortages} shift(s)`} href={list("shortages")} icon="alert" alert={s.shortagePlaces > 0} title="Places missing" value={s.shortagePlaces} />
          <Tile detail={`${s.leadNotNamed} not named, ${s.leadNotConfirmed} not confirmed`} href={list("missingLeads")} icon="profile" alert={c.missingLeads > 0} title="Shifts without a Team Lead" value={c.missingLeads} />
          <Tile detail="Assignments without a manager decision" href={list("conflicts")} icon="alert" alert={c.conflicts > 0} title="Scheduling conflicts" value={c.conflicts} />
        </ul>
        <h3 className="chart-title">Events by status</h3>
        <Bars
          bars={data.eventsByStatus.map((x) => ({ key: x.status, name: label(x.status), value: x.count, text: String(x.count), href: withQuery("/", filterQuery(params, { status: x.status })) }))}
          title="Events by status"
        />
      </Panel>

      <Panel hint="Required places of the events listed below." title="Staffing by event">
        <StaffingByEvent rows={data.eventTable.rows} />
      </Panel>

      <Panel hint="Upcoming and active events of the period, with all their shifts. Choose a status to see finished or cancelled ones." title="Events">
        {data.eventTable.rows.length === 0 ? (
          <EmptyState>No events to show for these filters.</EmptyState>
        ) : (
          <div aria-label="Event table" className="table-scroll" role="region" tabIndex={0}>
            <table className="data-table event-table">
              <thead>
                <tr>
                  <th scope="col">Event</th>
                  <th scope="col">Dates and venue</th>
                  <th scope="col">Manager</th>
                  <th scope="col">Places</th>
                  <th scope="col">Team Leads</th>
                  <th scope="col">Planned time</th>
                  <th scope="col">Confirmed actual</th>
                </tr>
              </thead>
              <tbody>
                {data.eventTable.rows.map((e) => (
                  <tr key={e.id}>
                    <th scope="row">
                      <Link className="text-link" href={`/events/${e.id}`}>
                        {e.name}
                      </Link>
                      <br />
                      <span className="muted">{label(e.status)}</span>
                    </th>
                    <td data-label="Dates and venue">
                      {formatRange(e.plannedStartAt, e.plannedEndAt)}
                      <br />
                      <span className="muted">{e.venue}</span>
                    </td>
                    <td data-label="Manager">
                      {e.manager.displayName}
                      {!e.manager.active && (
                        <>
                          <br />
                          <Flag tone="bad">Inactive</Flag>
                        </>
                      )}
                    </td>
                    <td data-label="Places">
                      {e.staffing.required} required, {e.staffing.confirmed} confirmed, {e.staffing.tentative} pending
                      {e.staffing.missing > 0 && (
                        <>
                          <br />
                          <Flag tone="bad">{e.staffing.missing} missing</Flag>
                        </>
                      )}
                    </td>
                    <td data-label="Team Leads">
                      {e.staffing.shifts === 0 ? "No shifts" : e.staffing.shiftsWithoutConfirmedLead === 0 ? "All confirmed" : <Flag>{e.staffing.shiftsWithoutConfirmedLead} shift(s) without</Flag>}
                    </td>
                    <td data-label="Planned time">{formatDuration(e.hours.plannedMs)}</td>
                    <td data-label="Confirmed actual">
                      {known(e.hours.actualMs, "Not recorded")}
                      {e.hours.recordedPlannedMs !== null && (
                        <>
                          <br />
                          <span className="muted">planned for it: {formatDuration(e.hours.recordedPlannedMs)}</span>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data.eventTable.total > data.eventTable.pageSize && (
          <nav aria-label="Event pages" className="row spread pager">
            <span className="muted">
              Page {data.eventTable.page} of {Math.ceil(data.eventTable.total / data.eventTable.pageSize)}, {data.eventTable.total} events
            </span>
            <span className="row">
              {data.eventTable.page > 1 && (
                <Link className="text-link" href={withQuery("/", `${query}&page=${data.eventTable.page - 1}`)} scroll={false}>
                  Previous
                </Link>
              )}
              {data.eventTable.page * data.eventTable.pageSize < data.eventTable.total && (
                <Link className="text-link" href={withQuery("/", `${query}&page=${data.eventTable.page + 1}`)} scroll={false}>
                  Next
                </Link>
              )}
            </span>
          </nav>
        )}
      </Panel>

      <div className="columns">
        <Panel title="Workforce">
          <Facts
            items={[
              ["Declared time off", <Link className="text-link" href={list("unavailable")} key="u">{`${c.unavailable} of ${w.activeEmployees} active employees`}</Link>],
              ["All planned time", formatDuration(w.plannedMs)],
              ["Reported by employees", known(w.reportedActualMs, "Nothing reported")],
              ["Missing attendance", <Link className="text-link" href={list("attendance")} key="a">{`${c.attendance} assignment(s)`}</Link>],
              ["Late acceptances", <Link className="text-link" href={list("lateAcceptances")} key="l">{c.lateAcceptances}</Link>],
              ["Late withdrawals", <Link className="text-link" href={list("lateWithdrawals")} key="w">{c.lateWithdrawals}</Link>],
            ]}
          />
          <h3 className="chart-title">Planned workload</h3>
          <Bars
            bars={[
              { key: "confirmed", name: "Confirmed", value: w.confirmedMs, text: formatDuration(w.confirmedMs) },
              { key: "tentative", name: "Tentative", value: w.tentativeMs, text: formatDuration(w.tentativeMs), light: true },
            ]}
            title="Planned workload"
          />
          <h3 className="chart-title">Recorded work: planned and actual</h3>
          {w.confirmedActualMs === null ? (
            <EmptyState>Not recorded: no confirmed attendance in this period.</EmptyState>
          ) : (
            <Bars
              bars={[
                { key: "planned", name: "Planned", value: w.recordedPlannedMs ?? 0, text: known(w.recordedPlannedMs, "Not recorded"), light: true },
                { key: "actual", name: "Confirmed actual", value: w.confirmedActualMs, text: formatDuration(w.confirmedActualMs) },
              ]}
              title="Recorded work: planned and actual"
            />
          )}
          <p className="muted">
            Both bars cover the same assignments: those with confirmed attendance. Missing attendance is not counted as zero.
            {w.approximate && " Work crossing the edge of the period is split in proportion, so these hours are approximate."}
          </p>
        </Panel>

        <Panel title="Assignment completion">
          {c.done + c.openWork + c.notPerformed === 0 ? (
            <EmptyState>No accepted work of this period has ended.</EmptyState>
          ) : (
            <Bars
              bars={[
                { key: "done", name: "Done", value: c.done, text: String(c.done), href: list("done") },
                { key: "open", name: "Still open", value: c.openWork, text: String(c.openWork), href: list("openWork") },
                { key: "not", name: "Not performed", value: c.notPerformed, text: String(c.notPerformed), href: list("notPerformed") },
              ]}
              title="Ended accepted assignments"
            />
          )}
          <p className="muted">Ended assignments that were accepted, with a planned start in the period. Totals only, never a ranking of people.</p>
        </Panel>
      </div>

      <Panel title="Equipment readiness">
        <Facts
          items={[
            ["Status", "Equipment integration pending"],
            ["Readiness", "Not available"],
          ]}
        />
      </Panel>
    </div>
  );
}

export function Dashboard() {
  const params = useSearchParams();
  const query = filterQuery(params);
  const page = params.get("page");
  const report = useData<View>(withQuery("/api/dashboard", page ? `${query}${query ? "&" : ""}page=${encodeURIComponent(page)}` : query));

  return (
    <>
      <PageTitle detail={report.data ? `${periodText(report.data.period)} · Tashkent time` : "Tashkent time"} eyebrow="MANAGER WORKSPACE" title="Operations dashboard" />
      <Filters choices={report.data?.eventChoices ?? []} key={params.get("from") ?? "relative"} />
      {/* A failed or refused selection still leaves the filters usable. */}
      <Query query={report}>{(data) => <Figures data={data} query={query} />}</Query>
    </>
  );
}
