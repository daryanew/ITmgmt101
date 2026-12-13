import { MyAttendance } from "@/components/scheduling/attendance-employee";
import { PageShell } from "@/components/page-shell";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function Page() {
  await requirePagePermission("work_completion.view_own");
  return (
    <PageShell role="WORKER">
      <MyAttendance />
    </PageShell>
  );
}
