"use client";

// Schedule and time off of one employee, on their profile (managers).

import Link from "next/link";
import { EmptyState, MorePages, Panel, ProgressPill, Query, ResponseBadge } from "@/components/ui";
import { usePages } from "@/components/ui/data";
import { formatRange, startOfDay, today } from "@/lib/client/format";
import type { EmployeeShift, ManagerAssignment } from "@/lib/client/types";
import { TimeOffEditor } from "./availability";
import { EmployeePerformancePanel } from "./performance";

type Schedule = { assignments: Array<{ assignment: ManagerAssignment; shift: EmployeeShift }>; nextCursor: string | null };

export function EmployeeScheduling({ employeeId }: { employeeId: string }) {
  const query = usePages<Schedule>(`/api/employees/${employeeId}/schedule?from=${startOfDay(today())}`);
  return (
    <div className="stack">
      <Panel title="Upcoming shifts">
        <Query query={query}>
          {({ pages }) => {
            const rows = pages.flatMap((p) => p.assignments);
            return rows.length === 0 ? (
              <EmptyState>No current or upcoming shifts.</EmptyState>
            ) : (
              <>
                <ul className="plain-list">
                  {rows.map(({ assignment: a, shift }) => (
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
                </ul>
                <MorePages query={query} />
              </>
            );
          }}
        </Query>
      </Panel>
      <EmployeePerformancePanel employeeId={employeeId} />
      <div id="time-off">
        <TimeOffEditor userId={employeeId} />
      </div>
    </div>
  );
}
