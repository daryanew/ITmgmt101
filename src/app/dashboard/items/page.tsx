import { DashboardListView } from "@/components/dashboard/dashboard-list";
import { PageShell } from "@/components/page-shell";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function DashboardItemsPage() {
  await requirePagePermission("schedule.view_all");
  return (
    <PageShell role="MANAGER">
      <DashboardListView />
    </PageShell>
  );
}
