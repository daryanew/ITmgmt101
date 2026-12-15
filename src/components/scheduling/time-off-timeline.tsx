"use client";

// Declared time off drawn on a line of days, one row per person. The list under
// it says the same in words.

import { ChartArea, Legend } from "@/components/ui/charts";
import { UNAVAILABILITY_REASONS, addDays, formatDay, formatRange, label, startOfDay } from "@/lib/client/format";
import type { Unavailability } from "@/lib/client/types";

const COLORS: Record<string, string> = { TIME_OFF: "#2a78d6", SICK: "#e34948", OTHER_WORK: "#eda100", OTHER: "#4a3aa7" };

type Props = { records: Unavailability[]; names: Record<string, string>; from: string; days: number };

export function TimeOffTimeline({ records, names, from, days }: Props) {
  const start = Date.parse(startOfDay(from));
  const end = Date.parse(startOfDay(addDays(from, days)));
  const percent = (ms: number) => ((Math.min(Math.max(ms, start), end) - start) / (end - start)) * 100;
  const shown = records.filter((r) => Date.parse(r.startsAt) < end && Date.parse(r.endsAt) > start);
  const people = [...new Set(shown.map((r) => r.userId))].sort((a, b) => (names[a] ?? "").localeCompare(names[b] ?? ""));
  if (people.length === 0) return null;
  const step = days <= 7 ? 1 : days <= 31 ? 7 : 14;
  const ticks = Array.from({ length: Math.ceil(days / step) }, (_, i) => i * step);

  return (
    <ChartArea className="timeline">
      <div aria-hidden="true" className="timeline-row">
        <span />
        <span className="timeline-axis">
          {ticks.map((day) => (
            <span key={day} style={{ left: `${(day / days) * 100}%` }}>
              {formatDay(addDays(from, day)).split(" ").slice(1, 3).join(" ")}
            </span>
          ))}
        </span>
      </div>
      {people.map((id) => (
        <div className="timeline-row" key={id}>
          <span className="timeline-name">{names[id] ?? "Employee"}</span>
          <span aria-hidden="true" className="timeline-track" style={{ "--step": `${100 / days}%` } as React.CSSProperties}>
            {shown
              .filter((r) => r.userId === id)
              .map((r) => (
                <span
                  className="timeline-block"
                  data-tip={`${label(r.reason)} · ${formatRange(r.startsAt, r.endsAt)}`}
                  key={r.id}
                  style={{ left: `${percent(Date.parse(r.startsAt))}%`, width: `${percent(Date.parse(r.endsAt)) - percent(Date.parse(r.startsAt))}%`, background: COLORS[r.reason] ?? COLORS.OTHER }}
                />
              ))}
          </span>
        </div>
      ))}
      <Legend items={UNAVAILABILITY_REASONS.map((code) => ({ key: code, name: label(code), color: COLORS[code] }))} />
    </ChartArea>
  );
}
