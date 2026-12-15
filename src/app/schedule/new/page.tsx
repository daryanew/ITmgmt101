import { PageShell } from "@/components/page-shell";
import { ShiftForm } from "@/components/scheduling/shift-form";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function NewShiftPage({ searchParams }: { searchParams: Promise<{ eventId?: string }> }) {
  await requirePagePermission("schedule.manage");
  const { eventId } = await searchParams;
  const forEvent = typeof eventId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(eventId) ? eventId : undefined;
  return (
    <PageShell role="MANAGER">
      <section className="page-title">
        <div>
          <p className="eyebrow">SCHEDULE</p>
          <h1>New shift</h1>
        </div>
      </section>
      <div className="profile-section">
        <ShiftForm eventId={forEvent} />
      </div>
    </PageShell>
  );
}
