import { TimeOffEditor } from "@/components/scheduling/availability";
import { PageTitle } from "@/components/ui";
import { PageShell } from "@/components/page-shell";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

export default async function Page() {
  await requirePagePermission("availability.manage_own");
  return (
    <PageShell role="WORKER">
      <PageTitle detail="Tell managers when you cannot work. It warns about conflicts; it does not change assignments." eyebrow="AVAILABILITY" title="My time off" />
      <TimeOffEditor />
    </PageShell>
  );
}
