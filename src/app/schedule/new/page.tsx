import { PageShell } from "@/components/page-shell";
import { ShiftForm } from "@/components/scheduling/shift-form";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function NewShiftPage() {
  await requirePagePermission("schedule.manage");
  return (
    <PageShell role="MANAGER">
      <section className="page-title">
        <div>
          <p className="eyebrow">SCHEDULE</p>
          <h1>New shift</h1>
        </div>
      </section>
      <div className="profile-section">
        <ShiftForm />
      </div>
    </PageShell>
  );
}
