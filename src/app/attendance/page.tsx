import { AttendanceQueues } from "@/components/scheduling/attendance-manager";
import { PageShell } from "@/components/page-shell";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function Page() {
  await requirePagePermission("work_completion.view_all");
  return (
    <PageShell role="MANAGER">
      <AttendanceQueues />
    </PageShell>
  );
}
