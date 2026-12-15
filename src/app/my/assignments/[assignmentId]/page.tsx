import { notFound } from "next/navigation";
import { MyAssignment } from "@/components/my/assignments";
import { PageShell } from "@/components/page-shell";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

// A stable address for one assignment (also for later Telegram messages).
export default async function Page({ params }: { params: Promise<{ assignmentId: string }> }) {
  await requirePagePermission("schedule.view_own");
  const { assignmentId } = await params;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(assignmentId)) notFound();
  return (
    <PageShell role="WORKER">
      <MyAssignment assignmentId={assignmentId} />
    </PageShell>
  );
}
