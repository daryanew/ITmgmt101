import { notFound } from "next/navigation";
import { PageShell } from "@/components/page-shell";
import { AssignmentManager } from "@/components/scheduling/assignment-detail";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function Page({ params }: { params: Promise<{ assignmentId: string }> }) {
  await requirePagePermission("assignments.view_all");
  const { assignmentId } = await params;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(assignmentId)) notFound();
  return (
    <PageShell role="MANAGER">
      <AssignmentManager assignmentId={assignmentId} />
    </PageShell>
  );
}
