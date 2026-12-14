"use client";

// Totals of the whole team, added up from the figures the performance report
// returns. Counts only: nothing is scored or ranked.

import { Breakdown } from "@/components/ui/charts";
import type { OwnPerformance, TeamPerformance } from "@/lib/client/types";

type Indicators = OwnPerformance["indicators"];

/** `show` limits the charts to the attendance outcomes, or to the other two. */
export function AttendanceCharts({ figures, show }: { figures: Indicators[]; show?: "outcomes" | "records" }) {
  const sum = (of: (f: Indicators) => number) => figures.reduce((total, f) => total + of(f), 0);
  const part = (key: string, name: string, value: number, color: string) => ({ key, name, value, text: String(value), color });
  return (
    <div className="breakdown-grid">
      {show !== "records" && (
      <Breakdown
        empty="No attendance recorded in this period."
        segments={[
          part("full", "Attended in full", sum((f) => f.attendance.full), "#1e7f3c"),
          part("partial", "Attended partly", sum((f) => f.attendance.partial), "#d08a00"),
          part("noShow", "Did not attend", sum((f) => f.attendance.noShow), "#c2412d"),
          part("excused", "Excused", sum((f) => f.attendance.excused), "#3b6ea8"),
        ]}
        title="Attendance outcomes"
      />
      )}
      {show !== "outcomes" && (
      <>
      <Breakdown
        empty="No accepted work has ended in this period."
        segments={[
          part("recorded", "Recorded", sum((f) => f.recorded), "#2f6b3a"),
          part("missing", "Ended, not recorded", sum((f) => f.notRecorded), "#d08a00"),
        ]}
        title="Attendance records"
      />
      <Breakdown
        empty="No accepted work has ended in this period."
        segments={[
          part("done", "Done", sum((f) => f.completion.done), "#1e7f3c"),
          part("open", "Still open", sum((f) => f.completion.open), "#d08a00"),
          part("not", "Not performed", sum((f) => f.completion.notPerformed), "#c2412d"),
        ]}
        title="Work completion"
      />
      </>
      )}
    </div>
  );
}

export const teamFigures = (data: TeamPerformance) => data.employees.map((e) => e.indicators);
