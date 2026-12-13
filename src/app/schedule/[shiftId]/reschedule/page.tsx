import { notFound } from "next/navigation";
import { PageShell } from "@/components/page-shell";
import { Reschedule } from "@/components/scheduling/reschedule";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ shiftId: string }> }) {
  await requirePagePermission("schedule.manage");
  const { shiftId } = await params;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(shiftId)) notFound();
  return (
    <PageShell role="MANAGER">
      <Reschedule shiftId={shiftId} />
    </PageShell>
  );
}
