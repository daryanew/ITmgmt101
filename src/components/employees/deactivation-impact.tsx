"use client";

import Link from "next/link";
import { useData } from "@/components/ui/data";
import { formatRange, label } from "@/lib/client/format";

type Impact = {
  blocked: boolean;
  total: number;
  blockers: Array<{ assignmentId: string; category: string; title: string; shiftId: string | null; startsAt: string | null; endsAt: string | null }>;
};

/** The open work that prevents deactivation. The server decides; this only shows it. */
export function DeactivationImpact({ employeeId }: { employeeId: string }) {
  const { data: response } = useData<{ impact: Impact }>(`/api/employees/${employeeId}/deactivation-impact`);
  const data = response?.impact;
  if (!data?.blocked) return null;
  return (
    <div className="stale-box" role="status">
      <span>
        {data.total} open {data.total === 1 ? "assignment blocks" : "assignments block"} deactivation. Cancel, reassign or complete them first.
      </span>
      <ul className="plain-list" style={{ width: "100%" }}>
        {data.blockers.map((b) => (
          <li key={b.assignmentId}>
            <Link className="text-link" href={b.shiftId ? `/schedule/assignments/${b.assignmentId}` : `/team?assignee=${employeeId}`}>
              {b.title}
            </Link>{" "}
            · {b.category === "UNSCHEDULED_LEGACY" ? "Task without a time" : label(b.category)}
            {b.startsAt && b.endsAt && ` · ${formatRange(b.startsAt, b.endsAt)}`}
          </li>
        ))}
      </ul>
    </div>
  );
}
