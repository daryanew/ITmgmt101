"use client";

// Times, breaks and travel of actual work: one form and one display, used for
// reports, approvals, recording and corrections.

import { DateTimeField, Facts, Field } from "@/components/ui";
import { formatDuration, formatRange, inputToIso, isoToInput } from "@/lib/client/format";

export type Values = { actualStartAt: string; actualEndAt: string; breakMinutes: number; travelBeforeMinutes: number; travelAfterMinutes: number };
export type StoredValues = {
  actualStartAt: string | null;
  actualEndAt: string | null;
  breakMinutes: number;
  travelBeforeMinutes: number;
  travelAfterMinutes: number;
  workingMinutes: number;
};
type Planned = { plannedStartAt: string | null; plannedEndAt: string | null; travelBeforeMinutes: number; travelAfterMinutes: number };

const minutes = (value: number) => formatDuration(value * 60_000);

/** The form starts from what was already entered, else from the plan (never beyond now). */
export function initialValues(stored: StoredValues | null | undefined, planned: Planned): Values {
  if (stored?.actualStartAt && stored.actualEndAt) {
    return {
      actualStartAt: isoToInput(stored.actualStartAt),
      actualEndAt: isoToInput(stored.actualEndAt),
      breakMinutes: stored.breakMinutes,
      travelBeforeMinutes: stored.travelBeforeMinutes,
      travelAfterMinutes: stored.travelAfterMinutes,
    };
  }
  const end = planned.plannedEndAt ? new Date(Math.min(new Date(planned.plannedEndAt).getTime(), Date.now())).toISOString() : null;
  return {
    actualStartAt: isoToInput(planned.plannedStartAt),
    actualEndAt: isoToInput(end),
    breakMinutes: 0,
    travelBeforeMinutes: planned.travelBeforeMinutes,
    travelAfterMinutes: planned.travelAfterMinutes,
  };
}

/** What the API expects. */
export const valuesBody = (values: Values) => ({ ...values, actualStartAt: inputToIso(values.actualStartAt), actualEndAt: inputToIso(values.actualEndAt) });

export function ValuesFields({ values, onChange }: { values: Values; onChange: (values: Values) => void }) {
  const set = (change: Partial<Values>) => onChange({ ...values, ...change });
  const number = (key: "breakMinutes" | "travelBeforeMinutes" | "travelAfterMinutes", text: string) => (
    <Field label={text}>
      <input inputMode="numeric" min={0} onChange={(e) => set({ [key]: Math.max(0, Math.round(Number(e.target.value) || 0)) })} step={1} type="number" value={values[key]} />
    </Field>
  );
  return (
    <div className="form-grid">
      <DateTimeField label="Work started" onChange={(actualStartAt) => set({ actualStartAt })} value={values.actualStartAt} />
      <DateTimeField label="Work ended" onChange={(actualEndAt) => set({ actualEndAt })} value={values.actualEndAt} />
      {number("breakMinutes", "Breaks (min)")}
      {number("travelBeforeMinutes", "Travel before (min)")}
      {number("travelAfterMinutes", "Travel after (min)")}
    </div>
  );
}

export function ValuesFacts({ values, extra = [] }: { values: StoredValues; extra?: Array<[string, React.ReactNode] | null> }) {
  return (
    <Facts
      items={[
        ...(values.actualStartAt && values.actualEndAt
          ? ([
              ["Worked", formatRange(values.actualStartAt, values.actualEndAt)],
              ["Breaks", minutes(values.breakMinutes)],
              values.travelBeforeMinutes ? ["Travel before", minutes(values.travelBeforeMinutes)] : null,
              values.travelAfterMinutes ? ["Travel after", minutes(values.travelAfterMinutes)] : null,
            ] as Array<[string, React.ReactNode] | null>)
          : []),
        ["Working time, travel included", minutes(values.workingMinutes)],
        ...extra,
      ]}
    />
  );
}
