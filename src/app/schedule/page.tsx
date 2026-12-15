import { PageShell } from "@/components/page-shell";
import { ScheduleBoard } from "@/components/scheduling/schedule-board";
import { requirePagePermission } from "@/lib/auth/page-guards";
import { hasPermission } from "@/lib/auth/permissions";

export const dynamic = "force-dynamic";

export default async function SchedulePage({ searchParams }: { searchParams: Promise<{ view?: string; date?: string }> }) {
  const user = await requirePagePermission("schedule.view_all");
  const { view = "", date = "" } = await searchParams;
  return (
    <PageShell role="MANAGER">
      <ScheduleBoard canManage={hasPermission(user.role, "schedule.manage")} initialDate={date} initialView={view} />
    </PageShell>
  );
}
