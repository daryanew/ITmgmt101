import { OwnWorkloadView } from "@/components/scheduling/workload";
import { PageShell } from "@/components/page-shell";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function Page() {
  await requirePagePermission("workload.view_own");
  return (
    <PageShell role="WORKER">
      <OwnWorkloadView />
    </PageShell>
  );
}
