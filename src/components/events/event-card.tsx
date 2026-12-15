"use client";

import Link from "next/link";
import { Flag } from "@/components/ui";
import { useData } from "@/components/ui/data";
import { Icon } from "@/components/ui/icons";
import { formatDay, formatRange, label, wallTime } from "@/lib/client/format";
import type { EventDetail, EventList } from "@/lib/client/types";
import { EventStatus } from "./event-status";
import { StaffingProgress } from "./staffing-progress";

type Event = EventList["events"][number];

/** The staffing totals the event page shows, read from the same endpoint. */
function CardStaffing({ eventId }: { eventId: string }) {
  const query = useData<EventDetail>(`/api/events/${eventId}`);
  if (!query.data) return <p className="staffing muted">{query.isError ? "Staffing could not be loaded." : "Loading staffing…"}</p>;
  return <StaffingProgress staffing={query.data.staffing} />;
}

export function EventCard({ event }: { event: Event }) {
  const [date, month] = formatDay(wallTime(event.plannedStartAt).slice(0, 10)).split(" ").slice(1);
  return (
    <Link className={`event-card tone-${event.status.toLowerCase()}`} href={`/events/${event.id}`}>
      <div className="event-head">
        <div aria-hidden="true" className="date-block">
          <strong>{date}</strong>
          <small>{month}</small>
        </div>
        <div>
          <h2>{event.name}</h2>
          <p className="muted">
            {label(event.type)}
            {event.clientName && ` · ${event.clientName}`}
          </p>
        </div>
      </div>
      <span className="row">
        <EventStatus status={event.status} />
        {!event.manager.active && <Flag>Manager is inactive</Flag>}
      </span>
      <p>{formatRange(event.plannedStartAt, event.plannedEndAt)}</p>
      <p className="event-meta">
        <Icon name="place" size={15} />
        {event.venue}
      </p>
      <p className="muted">
        {event.manager.displayName} · {event.shiftCount} {event.shiftCount === 1 ? "shift" : "shifts"}
      </p>
      {event.shiftCount > 0 && event.status !== "CANCELLED" && <CardStaffing eventId={event.id} />}
    </Link>
  );
}
