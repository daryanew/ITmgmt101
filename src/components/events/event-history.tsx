"use client";

import { EmptyState, Panel, Query } from "@/components/ui";
import { useData } from "@/components/ui/data";
import { formatRange, formatWhen, label } from "@/lib/client/format";
import type { EventHistory } from "@/lib/client/types";

const ACTIONS: Record<string, string> = {
  "event.create": "Event created",
  "event.update": "Details changed",
  "event.status_change": "Status changed",
  "event.cancel": "Event cancelled",
  "event.shift_link": "Shift added",
  "event.shift_unlink": "Shift removed",
  "shift.create": "Shift created",
  "shift.update": "Shift edited",
  "shift.cancel": "Shift cancelled",
  "shift.requirements_replace": "Shift requirements changed",
  "shift.long_duration_ack": "Long shift acknowledged",
  "shift.reschedule": "Shift times changed",
};
const FIELDS: Record<string, string> = {
  name: "name", type: "type", clientName: "client name", clientContact: "client contact", venue: "venue", address: "address",
  plannedStartAt: "start", plannedEndAt: "end", managerId: "responsible manager", description: "description",
  technicalRequirements: "technical requirements", internalNotes: "internal notes",
};

function summary(details: Record<string, unknown>, titles: Record<string, string>): string[] {
  const out: string[] = [];
  const text = (key: string) => (typeof details[key] === "string" ? (details[key] as string) : null);
  const list = (key: string) => (Array.isArray(details[key]) ? (details[key] as string[]) : []);
  const from = text("from");
  const to = text("to");
  if (from && to) out.push(`${label(from)} → ${label(to)}`);
  const shiftId = text("shiftId");
  if (shiftId) out.push(titles[shiftId] ?? "A shift");
  if (list("fields").length) out.push(`Changed: ${list("fields").map((f) => FIELDS[f] ?? f).join(", ")}`);
  const [a, b, c, d] = [text("startsAtBefore"), text("endsAtBefore"), text("startsAtAfter"), text("endsAtAfter")];
  if (a && b && c && d) out.push(`Was ${formatRange(a, b)}; now ${formatRange(c, d)}`);
  if (list("cancelledShiftIds").length) out.push(`Cancelled: ${list("cancelledShiftIds").map((id) => titles[id] ?? "a shift").join(", ")}`);
  if (list("retainedShiftIds").length) out.push(`Kept: ${list("retainedShiftIds").map((id) => titles[id] ?? "a shift").join(", ")}`);
  if (details.confirmedRecordedWork === true) out.push("Confirmed: the shift already had recorded work");
  if (typeof details.cancelledAssignmentCount === "number") out.push(`${details.cancelledAssignmentCount} assignments cancelled`);
  return out;
}

export function EventHistoryPanel({ eventId }: { eventId: string }) {
  const query = useData<EventHistory>(`/api/events/${eventId}/history`);
  return (
    <Panel hint="Changes of the event and of its current shifts, newest first." title="History">
      <Query query={query}>
        {(data) =>
          data.entries.length === 0 ? (
            <EmptyState>No changes recorded.</EmptyState>
          ) : (
            <details>
              <summary>Show {data.entries.length} changes</summary>
              <ul className="plain-list">
                {[...data.entries].reverse().map((entry) => (
                  <li className="item" key={entry.id}>
                    <p>
                      <strong>{ACTIONS[entry.action] ?? entry.action}</strong>
                    </p>
                    {summary(entry.details, data.shiftTitles).map((line) => (
                      <p key={line}>{line}</p>
                    ))}
                    <p className="muted">
                      {formatWhen(entry.at)} · {(entry.actorId && data.names[entry.actorId]) || "Unknown"}
                    </p>
                  </li>
                ))}
              </ul>
            </details>
          )
        }
      </Query>
    </Panel>
  );
}
