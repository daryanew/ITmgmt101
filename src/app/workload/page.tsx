import { PageShell } from "@/components/page-shell";
import { TeamWorkloadView } from "@/components/scheduling/workload";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function Page() {
  await requirePagePermission("workload.view_all");
  return (
    <PageShell role="MANAGER">
      <TeamWorkloadView />
    </PageShell>
  );
}
