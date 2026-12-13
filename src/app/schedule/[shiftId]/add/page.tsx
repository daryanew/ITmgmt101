import { notFound } from "next/navigation";
import { PageShell } from "@/components/page-shell";
import { AddAssignments } from "@/components/scheduling/add-assignments";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ shiftId: string }> }) {
  await requirePagePermission("assignments.manage");
  const { shiftId } = await params;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(shiftId)) notFound();
  return (
    <PageShell role="MANAGER">
      <AddAssignments shiftId={shiftId} />
    </PageShell>
  );
}
