"use client";

// The manager's operational overview. Every figure comes from the server; this
// file only shows them. An unknown value is written as unknown, never as zero.

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import { periodText } from "@/components/scheduling/period";
import { EmptyState, Facts, Field, Flag, More, PageTitle, Panel, Query } from "@/components/ui";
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
            <option value="">All events</option>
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
    ["shortages", "Staffing shortages", c.shortages, "Add people"],
    ["missingLeads", "Missing Team Leads", c.missingLeads, `${s.leadNotNamed} not named, ${s.leadNotConfirmed} not confirmed`],
    ["conflicts", "Conflicts", c.conflicts, "Move work or override"],
    ["pending", "Awaiting answers", c.pending, "Follow up"],
    ["reports", "Reports to review", c.reports, "Approve or return"],
    ["attendance", "Missing attendance", c.attendance, "Record it"],
    ["inactiveManagers", "Inactive event managers", c.inactiveManagers, "Choose a new manager"],
  ];
  const open = actions.filter(([, , count]) => count > 0);

  return (
    <div className="stack">
      <Panel title="Overview">
        <ul className="kpi-grid">
          <Tile detail="Not yet started" href={list("upcoming")} icon="events" title="Upcoming events" value={c.upcoming} />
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
          <Tile detail={`In ${c.shortages} shift(s)`} href={list("shortages")} icon="alert" alert={s.shortagePlaces > 0} title="Places missing" value={s.shortagePlaces} />
        </ul>
      </Panel>

      <Panel title="Action centre">
        {open.length === 0 ? (
          <EmptyState>Nothing needs your attention.</EmptyState>
        ) : (
          <ul className="actions-list">
            {open.map(([type, name, count, hint]) => (
              <li key={type}>
                <Link className="action-row action-row-open" href={list(type)}>
                  <span className="action-count action-open">{count}</span>
                  <span>
                    <strong>{name}</strong>
                    <span className="muted">{hint}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {w.reportsOutsidePeriod > 0 && (
          <p className="muted">
            {w.reportsOutsidePeriod} more report(s) outside this period.{" "}
            <Link className="text-link" href="/attendance">
              Open all
            </Link>
          </p>
        )}
        {s.unchecked > 0 && <p className="note-box">{s.unchecked} assignment(s) could not be checked for conflicts.</p>}
      </Panel>

      <Panel title="Staffing by event">
        <StaffingByEvent rows={data.eventTable.rows} />
      </Panel>

      {/* Opened again when a further page of the table is asked for. */}
      <More open={data.eventTable.page > 1}>
        <Panel hint="Upcoming and active events of the period. Choose a status filter to see finished or cancelled ones." title="Events">
          {data.eventTable.rows.length === 0 ? (
            <EmptyState>No events to show for these filters.</EmptyState>
          ) : (
            <div aria-label="Event table" className="table-scroll" role="region" tabIndex={0}>
              <table className="data-table event-table">
                <thead>
                  <tr>
                    <th scope="col">Event</th>
                    <th scope="col">When and where</th>
                    <th scope="col">Staffing</th>
                    <th scope="col">Hours</th>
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
                      <td data-label="When and where">
                        {formatRange(e.plannedStartAt, e.plannedEndAt)}
                        <br />
                        <span className="muted">
                          {e.venue} · {e.manager.displayName}
                        </span>{" "}
                        {!e.manager.active && <Flag tone="bad">Inactive manager</Flag>}
                      </td>
                      <td data-label="Staffing">
                        {e.staffing.required} required, {e.staffing.confirmed} confirmed, {e.staffing.tentative} pending
                        <br />
                        {e.staffing.missing > 0 && <Flag tone="bad">{e.staffing.missing} missing</Flag>}{" "}
                        {e.staffing.shiftsWithoutConfirmedLead > 0 && <Flag>{e.staffing.shiftsWithoutConfirmedLead} shift(s) without Team Lead</Flag>}
                      </td>
                      <td data-label="Hours">
                        Planned {formatDuration(e.hours.plannedMs)}
                        <br />
                        Actual {known(e.hours.actualMs, "Not recorded")}
                        {e.hours.recordedPlannedMs !== null && <span className="muted"> (planned {formatDuration(e.hours.recordedPlannedMs)})</span>}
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

        <Panel title="Events by status">
          <Bars
            bars={data.eventsByStatus.map((x) => ({ key: x.status, name: label(x.status), value: x.count, text: String(x.count), href: withQuery("/", filterQuery(params, { status: x.status })) }))}
            title="Events by status"
          />
        </Panel>

        <div className="columns">
          <Panel title="Workforce">
            <Facts
              items={[
                ["Declared time off", <Link className="text-link" href={list("unavailable")} key="u">{`${c.unavailable} of ${w.activeEmployees} active employees`}</Link>],
                ["All planned time", formatDuration(w.plannedMs)],
                ["Self-reported", known(w.reportedActualMs, "Nothing reported")],
                ["Late acceptances", <Link className="text-link" href={list("lateAcceptances")} key="l">{c.lateAcceptances}</Link>],
                ["Late withdrawals", <Link className="text-link" href={list("lateWithdrawals")} key="w">{c.lateWithdrawals}</Link>],
              ]}
            />
            <h3 className="chart-title">Planned workload</h3>
            {w.confirmedMs + w.tentativeMs === 0 ? (
              <EmptyState>No planned work in this period.</EmptyState>
            ) : (
              <Bars
                bars={[
                  { key: "confirmed", name: "Accepted", value: w.confirmedMs, text: formatDuration(w.confirmedMs) },
                  { key: "tentative", name: "Awaiting", value: w.tentativeMs, text: formatDuration(w.tentativeMs), light: true },
                ]}
                title="Planned workload"
              />
            )}
            <h3 className="chart-title">Planned vs actual</h3>
            {w.confirmedActualMs === null ? (
              <EmptyState>Not recorded: no confirmed attendance in this period.</EmptyState>
            ) : (
              <>
                <Bars
                  bars={[
                    { key: "planned", name: "Planned", value: w.recordedPlannedMs ?? 0, text: known(w.recordedPlannedMs, "Not recorded"), light: true },
                    { key: "actual", name: "Actual", value: w.confirmedActualMs, text: formatDuration(w.confirmedActualMs) },
                  ]}
                  title="Planned vs actual"
                />
                <p className="muted">
                  Only work with confirmed attendance.
                  {w.approximate && " Hours are approximate."}
                </p>
              </>
            )}
          </Panel>

          <Panel hint="Accepted assignments that ended, with a planned start in the period. Totals only, never a ranking of people." title="Assignment completion">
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
      </More>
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
      <PageTitle detail={report.data ? periodText(report.data.period) : undefined} info="All times are Tashkent time." title="Operations dashboard" />
      <Filters choices={report.data?.eventChoices ?? []} key={params.get("from") ?? "relative"} />
      {/* A failed or refused selection still leaves the filters usable. */}
      <Query query={report}>{(data) => <Figures data={data} query={query} />}</Query>
    </>
  );
}
