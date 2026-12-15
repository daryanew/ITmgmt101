import { ChartArea, StackedBar } from "@/components/ui/charts";

type Staffing = { required: number; confirmed: number; tentative: number; missing: number };

/** Confirmed and awaiting people against what is still missing, written out below the bar. */
export function StaffingProgress({ staffing: s }: { staffing: Staffing }) {
  if (s.confirmed + s.tentative + s.missing === 0) return <p className="staffing muted">No people needed or assigned yet.</p>;
  return (
    <ChartArea className="staffing">
      <span className="staffing-line">
        <span>
          <strong>{s.confirmed}</strong> confirmed{s.required > 0 && ` · ${s.required} needed`}
        </span>
        <span>{s.missing > 0 ? <strong>{s.missing} missing</strong> : "Nothing missing"}</span>
      </span>
      <StackedBar
        segments={[
          { key: "confirmed", name: "Confirmed", value: s.confirmed, text: String(s.confirmed), color: "#2f6b3a" },
          { key: "tentative", name: "Awaiting answer", value: s.tentative, text: String(s.tentative), color: "#7fb046" },
          { key: "missing", name: "Missing", value: s.missing, text: String(s.missing), color: "#c2412d" },
        ]}
      />
      {s.tentative > 0 && <span className="muted">{s.tentative} awaiting an answer</span>}
    </ChartArea>
  );
}
