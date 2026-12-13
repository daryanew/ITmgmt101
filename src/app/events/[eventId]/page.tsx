import { notFound } from "next/navigation";
import { EventDetail } from "@/components/events/event-detail";
import { PageShell } from "@/components/page-shell";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ eventId: string }> }) {
  await requirePagePermission("schedule.view_all");
  const { eventId } = await params;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(eventId)) notFound();
  return (
    <PageShell role="MANAGER">
      <EventDetail eventId={eventId} />
    </PageShell>
  );
}
