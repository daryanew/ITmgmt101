import { PageShell } from "@/components/page-shell";
import { TeamAvailability } from "@/components/scheduling/availability";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function Page() {
  await requirePagePermission("schedule.manage");
  return (
    <PageShell role="MANAGER">
      <TeamAvailability />
    </PageShell>
  );
}
