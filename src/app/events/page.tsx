import { EventList } from "@/components/events/event-list";
import { PageShell } from "@/components/page-shell";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function EventsPage() {
  await requirePagePermission("schedule.view_all");
  return (
    <PageShell role="MANAGER">
      <EventList />
    </PageShell>
  );
}
