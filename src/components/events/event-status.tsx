import { Flag } from "@/components/ui";
import { label } from "@/lib/client/format";

const TONES = { DRAFT: "warn", CONFIRMED: "good", IN_PROGRESS: "info", COMPLETED: "idle", CANCELLED: "bad" } as const;

export function EventStatus({ status }: { status: string }) {
  return <Flag tone={TONES[status as keyof typeof TONES] ?? "info"}>{label(status)}</Flag>;
}
