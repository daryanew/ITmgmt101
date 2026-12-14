"use client";

// Day, week or month around a chosen date; shared by the report screens.

import { useState } from "react";
import { Field } from "@/components/ui";
import { formatDay, label, today } from "@/lib/client/format";
import type { Workload } from "@/lib/client/types";

export function usePeriod() {
  const [period, setPeriod] = useState("week");
  const [date, setDate] = useState(today());
  const picker = (
    <div className="toolbar">
      <div className="row control-row">
        <div aria-label="Period" className="segmented" role="group">
          {["day", "week", "month"].map((name) => (
            <button aria-pressed={period === name} key={name} onClick={() => setPeriod(name)} type="button">
              {label(name.toUpperCase())}
            </button>
          ))}
        </div>
        <Field label="Containing">
          <input onChange={(e) => e.target.value && setDate(e.target.value)} type="date" value={date} />
        </Field>
      </div>
    </div>
  );
  return { query: `period=${period}&date=${date}`, picker };
}

export const periodText = (p: Workload["period"]) => (p.firstDate === p.lastDate ? formatDay(p.firstDate) : `${formatDay(p.firstDate)} – ${formatDay(p.lastDate)}`);
