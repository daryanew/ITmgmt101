"use client";

import dayGridPlugin from "@fullcalendar/daygrid";
import FullCalendar from "@fullcalendar/react";
import timeGridPlugin from "@fullcalendar/timegrid";
import { useInfiniteQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { EmptyState, Field, Flag, PageTitle, Query } from "@/components/ui";
import { api, type ApiError } from "@/lib/client/api";
import { SHIFT_KINDS, addDays, formatRange, label, startOfDay, today, wallTime } from "@/lib/client/format";
import type { Shift, ShiftStaffingSummary } from "@/lib/client/types";

type Page = { shifts: Shift[]; staffing: Record<string, ShiftStaffingSummary>; nextCursor: string | null };
type View = "month" | "week" | "day" | "list";
const VIEWS: View[] = ["month", "week", "day", "list"];
const CALENDAR_VIEW = { month: "dayGridMonth", week: "timeGridWeek", day: "timeGridDay", list: "" };
/** Calendar pages are read until the range is complete, up to this many. */
const MAX_PAGES = 6;

/** The first and the first-excluded business date each view shows. */
function rangeOf(view: View, date: string): [string, string] {
  const weekday = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
  const monday = addDays(date, -weekday);
  if (view === "day") return [date, addDays(date, 1)];
  if (view === "week") return [monday, addDays(monday, 7)];
  if (view === "month") {
    const first = `${date.slice(0, 7)}-01`;
    const start = addDays(first, -((new Date(`${first}T00:00:00Z`).getUTCDay() + 6) % 7));
    return [start, addDays(start, 42)];
  }
  return [date, addDays(date, 31)];
}

export function StaffingBadges({ shift, staffing }: { shift: Shift; staffing: ShiftStaffingSummary | undefined }) {
  if (shift.status === "CANCELLED") return <Flag tone="bad">Cancelled</Flag>;
  if (!staffing) return null;
  return (
    <span className="row">
      <Flag tone="good">{staffing.confirmed} confirmed</Flag>
      {staffing.tentative > 0 && <Flag tone="info">{staffing.tentative} awaiting</Flag>}
      {staffing.declined > 0 && <Flag>{staffing.declined} declined</Flag>}
      {staffing.missing > 0 && <Flag tone="bad">{staffing.missing} more needed</Flag>}
      {staffing.teamLead !== "CONFIRMED" && <Flag>{staffing.teamLead === "REQUIRED" ? "No Team Lead" : "Team Lead not confirmed"}</Flag>}
    </span>
  );
}

export function ScheduleBoard({ initialView, initialDate, canManage }: { initialView: string; initialDate: string; canManage: boolean }) {
  const router = useRouter();
  const [view, setView] = useState<View>(VIEWS.includes(initialView as View) ? (initialView as View) : "month");
  const [date, setDate] = useState(/^\d{4}-\d{2}-\d{2}$/.test(initialDate) ? initialDate : today());
  const [status, setStatus] = useState("");
  const [kind, setKind] = useState("");
  const [from, to] = rangeOf(view, date);
  const calendar = useRef<FullCalendar>(null);

  // The view and date live in the address, so a page can be shared and reloaded.
  useEffect(() => {
    window.history.replaceState(null, "", `/schedule?view=${view}&date=${date}`);
  }, [view, date]);
  // Phones get the list unless a view was asked for.
  useEffect(() => {
    if (!initialView && window.matchMedia("(max-width: 760px)").matches) setView("list");
  }, [initialView]);
  useEffect(() => {
    const apiRef = calendar.current?.getApi();
    if (!apiRef || view === "list") return;
    queueMicrotask(() => apiRef.changeView(CALENDAR_VIEW[view], date));
  }, [view, date]);

  const params = new URLSearchParams({ from: startOfDay(from), to: startOfDay(to), include: "staffing" });
  if (status) params.set("status", status);
  if (kind) params.set("kind", kind);
  const query = useInfiniteQuery<Page, ApiError>({
    queryKey: ["shifts", params.toString()],
    queryFn: ({ pageParam }) => api.get<Page>(`/api/shifts?${params}${pageParam ? `&cursor=${pageParam}` : ""}`),
    initialPageParam: "",
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const { data, hasNextPage, isFetchingNextPage, fetchNextPage } = query;
  const pages = data?.pages.length ?? 0;
  useEffect(() => {
    if (view !== "list" && hasNextPage && !isFetchingNextPage && pages < MAX_PAGES) void fetchNextPage();
  }, [view, hasNextPage, isFetchingNextPage, fetchNextPage, pages]);

  const shifts = useMemo(() => data?.pages.flatMap((p) => p.shifts) ?? [], [data]);
  const staffing = useMemo(() => Object.assign({}, ...(data?.pages.map((p) => p.staffing) ?? [])) as Record<string, ShiftStaffingSummary>, [data]);
  const events = shifts.map((shift) => {
    const counts = staffing[shift.id];
    const gap = counts && (counts.missing > 0 || counts.teamLead !== "CONFIRMED");
    return {
      id: shift.id,
      // Business wall time, shown as written: the calendar runs in "UTC" so the device zone never applies.
      start: wallTime(shift.startsAt),
      end: wallTime(shift.endsAt),
      url: `/schedule/${shift.id}`,
      title: `${shift.title}${counts && shift.status !== "CANCELLED" ? ` · ${counts.confirmed}/${counts.activeAssignments}${gap ? " !" : ""}` : ""}`,
      className: shift.status === "CANCELLED" ? "shift-cancelled" : gap ? "shift-gap" : "",
    };
  });

  const move = (direction: number) => {
    if (view === "month") {
      const [y, m] = date.split("-").map(Number);
      setDate(new Date(Date.UTC(y, m - 1 + direction, 1)).toISOString().slice(0, 10));
    } else setDate(addDays(date, direction * (view === "day" ? 1 : view === "week" ? 7 : 31)));
  };

  return (
    <>
      <PageTitle eyebrow="SCHEDULE" title="Shifts">
        {canManage && (
          <Link className="button-primary" href="/schedule/new">
            New shift
          </Link>
        )}
      </PageTitle>
      <div className="toolbar">
        <div className="row">
          <div aria-label="View" className="segmented" role="group">
            {VIEWS.map((name) => (
              <button aria-pressed={view === name} key={name} onClick={() => setView(name)} type="button">
                {label(name.toUpperCase())}
              </button>
            ))}
          </div>
          <button aria-label="Previous" className="button-secondary" onClick={() => move(-1)} type="button">
            ‹
          </button>
          <button className="button-secondary" onClick={() => setDate(today())} type="button">
            Today
          </button>
          <button aria-label="Next" className="button-secondary" onClick={() => move(1)} type="button">
            ›
          </button>
        </div>
        <div className="row">
          <Field label="Date">
            <input onChange={(e) => e.target.value && setDate(e.target.value)} type="date" value={date} />
          </Field>
          <Field label="Status">
            <select onChange={(e) => setStatus(e.target.value)} value={status}>
              <option value="">All</option>
              <option value="PLANNED">Planned</option>
              <option value="CANCELLED">Cancelled</option>
            </select>
          </Field>
          <Field label="Kind">
            <select onChange={(e) => setKind(e.target.value)} value={kind}>
              <option value="">All</option>
              {SHIFT_KINDS.map((code) => (
                <option key={code} value={code}>
                  {label(code)}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </div>
      <Query query={query}>
        {() => (
          <>
            {view !== "list" && (
              <div className="calendar">
                <FullCalendar
                  allDaySlot={false}
                  // The cell is read by its day number and events, as shown.
                  dayCellDidMount={(cell) => cell.el.removeAttribute("aria-labelledby")}
                  dayMaxEvents={4}
                  displayEventEnd
                  eventDisplay="block"
                  eventTextColor="#fff"
                  eventClick={(info) => {
                    info.jsEvent.preventDefault();
                    router.push(info.event.url);
                  }}
                  eventTimeFormat={{ hour: "2-digit", minute: "2-digit", hour12: false }}
                  events={events}
                  firstDay={1}
                  headerToolbar={{ left: "title", center: "", right: "" }}
                  height="auto"
                  initialDate={date}
                  initialView={CALENDAR_VIEW[view]}
                  now={() => wallTime(new Date().toISOString())}
                  plugins={[dayGridPlugin, timeGridPlugin]}
                  ref={calendar}
                  slotLabelFormat={{ hour: "2-digit", minute: "2-digit", hour12: false }}
                  timeZone="UTC"
                />
                <p className="muted">
                  Numbers are confirmed / assigned people. “!” and amber mean a requirement or the Team Lead is still open.
                  {hasNextPage && pages >= MAX_PAGES && " Not every shift of this range is shown: narrow the filters."}
                </p>
              </div>
            )}
            {view === "list" &&
              (shifts.length === 0 ? (
                <EmptyState>No shifts in the 31 days from this date.</EmptyState>
              ) : (
                <ul className="plain-list">
                  {shifts.map((shift) => (
                    <li key={shift.id}>
                      <Link className="item" href={`/schedule/${shift.id}`}>
                        <h3>{shift.title}</h3>
                        <p>
                          {formatRange(shift.startsAt, shift.endsAt)}
                          {shift.locationLabel && ` · ${shift.locationLabel}`} · {label(shift.kind)}
                        </p>
                        <StaffingBadges shift={shift} staffing={staffing[shift.id]} />
                      </Link>
                    </li>
                  ))}
                </ul>
              ))}
            {view === "list" && hasNextPage && (
              <div className="form-actions centered">
                <button className="button-secondary" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()} type="button">
                  Show more
                </button>
              </div>
            )}
          </>
        )}
      </Query>
    </>
  );
}
