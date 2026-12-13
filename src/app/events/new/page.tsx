import { EventForm } from "@/components/events/event-form";
import { PageShell } from "@/components/page-shell";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function NewEventPage() {
  const user = await requirePagePermission("schedule.manage");
  return (
    <PageShell role="MANAGER">
      <section className="page-title">
        <div>
          <p className="eyebrow">EVENTS</p>
          <h1>New event</h1>
        </div>
      </section>
      <div className="profile-section">
        <EventForm currentUserId={user.id} />
      </div>
    </PageShell>
  );
}
