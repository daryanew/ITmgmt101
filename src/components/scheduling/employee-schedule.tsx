"use client";

// Schedule and time off of one employee, on their profile (managers).

import Link from "next/link";
import { EmptyState, Panel, ProgressPill, Query, ResponseBadge } from "@/components/ui";
import { useData } from "@/components/ui/data";
import { formatRange, startOfDay, today } from "@/lib/client/format";
import type { EmployeeShift, ManagerAssignment } from "@/lib/client/types";
import { TimeOffEditor } from "./availability";

type Schedule = { assignments: Array<{ assignment: ManagerAssignment; shift: EmployeeShift }>; nextCursor: string | null };

export function EmployeeScheduling({ employeeId }: { employeeId: string }) {
  const query = useData<Schedule>(`/api/employees/${employeeId}/schedule?from=${startOfDay(today())}`);
  return (
    <div className="stack">
      <Panel title="Upcoming shifts">
        <Query query={query}>
          {(data) =>
            data.assignments.length === 0 ? (
              <EmptyState>No current or upcoming shifts.</EmptyState>
            ) : (
              <ul className="plain-list">
                {data.assignments.map(({ assignment: a, shift }) => (
                  <li key={a.id}>
                    <Link className="item" href={`/schedule/assignments/${a.id}`}>
                      <div className="row spread">
                        <h3>{shift.title}</h3>
                        <span className="row">
                          {a.status !== "CANCELLED" && <ResponseBadge response={a.responseStatus} />}
                          <ProgressPill status={a.status} />
                        </span>
                      </div>
                      <p>{formatRange(a.plannedStartAt, a.plannedEndAt)}</p>
                    </Link>
                  </li>
                ))}
                {data.nextCursor && <li className="muted">Only the first shifts are shown.</li>}
              </ul>
            )
          }
        </Query>
      </Panel>
      <div id="time-off">
        <TimeOffEditor userId={employeeId} />
      </div>
    </div>
  );
}
