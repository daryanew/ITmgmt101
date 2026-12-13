"use client";

import Link from "next/link";
import { useState } from "react";
import { EmptyState, Field, Flag, MorePages, PageTitle, Query } from "@/components/ui";
import { useData, usePages } from "@/components/ui/data";
import { addDays, formatRange, label, startOfDay } from "@/lib/client/format";
import type { EventList as EventPage, EventManagers } from "@/lib/client/types";
import { EVENT_STATUSES, EVENT_TYPES } from "@/lib/events/types";
import { EventStatus } from "./event-status";

export function EventList() {
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [type, setType] = useState("");
  const [managerId, setManagerId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const params = new URLSearchParams();
  if (q) params.set("q", q);
  if (status) params.set("status", status);
  if (type) params.set("type", type);
  if (managerId) params.set("managerId", managerId);
  if (from) params.set("from", startOfDay(from));
  // Both dates count as included.
  if (to) params.set("to", startOfDay(addDays(to, 1)));
  const managers = useData<EventManagers>("/api/events/managers");
  const query = usePages<EventPage>(`/api/events?${params}`);
  const filtered = params.toString() !== "";

  return (
    <>
      <PageTitle eyebrow="EVENTS" title="Events">
        <Link className="button-primary" href="/events/new">
          New event
        </Link>
      </PageTitle>
      <div className="toolbar">
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            setQ(search.trim());
          }}
          role="search"
        >
          <Field label="Name, venue or client">
            <input maxLength={120} onChange={(e) => setSearch(e.target.value)} type="search" value={search} />
          </Field>
          <button className="button-secondary" type="submit">
            Search
          </button>
        </form>
        <div className="row">
          <Field label="Status">
            <select onChange={(e) => setStatus(e.target.value)} value={status}>
              <option value="">All</option>
              {EVENT_STATUSES.map((code) => (
                <option key={code} value={code}>
                  {label(code)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Type">
            <select onChange={(e) => setType(e.target.value)} value={type}>
              <option value="">All</option>
              {EVENT_TYPES.map((code) => (
                <option key={code} value={code}>
                  {label(code)}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Manager">
            <select onChange={(e) => setManagerId(e.target.value)} value={managerId}>
              <option value="">All</option>
              {managers.data?.managers.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                </option>
              ))}
            </select>
          </Field>
          <Field label="From date">
            <input onChange={(e) => setFrom(e.target.value)} type="date" value={from} />
          </Field>
          <Field label="To date">
            <input min={from || undefined} onChange={(e) => setTo(e.target.value)} type="date" value={to} />
          </Field>
        </div>
      </div>
      <Query query={query}>
        {({ pages }) => {
          const events = pages.flatMap((p) => p.events);
          if (events.length === 0) return <EmptyState>{filtered ? "No events match these filters." : "No events yet."}</EmptyState>;
          return (
            <ul className="plain-list">
              {events.map((event) => (
                <li key={event.id}>
                  <Link className="item" href={`/events/${event.id}`}>
                    <h2>{event.name}</h2>
                    <p>
                      {formatRange(event.plannedStartAt, event.plannedEndAt)} · {event.venue}
                    </p>
                    <p className="muted">
                      {label(event.type)}
                      {event.clientName && ` · ${event.clientName}`} · {event.manager.displayName} · {event.shiftCount} {event.shiftCount === 1 ? "shift" : "shifts"}
                    </p>
                    <span className="row">
                      <EventStatus status={event.status} />
                      {!event.manager.active && <Flag>Manager is inactive</Flag>}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          );
        }}
      </Query>
      <MorePages query={query} />
    </>
  );
}
