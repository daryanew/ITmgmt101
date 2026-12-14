import { redirect } from "next/navigation";
import { AppHeader, MANAGER_NAV } from "@/components/app-header";
import { SignIn } from "@/components/sign-in";
import { TeamWorkspace } from "@/components/team-workspace";
import { hasPermission } from "@/lib/auth/permissions";
import { getCurrentUser } from "@/lib/auth/session";
import { isValidAssignmentId } from "@/lib/assignments/validation";
import { isAssignmentStatus } from "@/lib/operations-types";

export const dynamic = "force-dynamic";

type PageProps = { searchParams: Promise<Record<string, string | string[] | undefined>> };

// Assignments workspace (route kept as /team for compatibility).
export default async function TeamPage({ searchParams }: PageProps) {
  const user = await getCurrentUser();

  if (!user) return <SignIn />;
  if (!hasPermission(user.role, "assignments.manage")) redirect("/");

  const params = await searchParams;
  const assignee = typeof params.assignee === "string" && isValidAssignmentId(params.assignee) ? params.assignee : "";
  const status = typeof params.status === "string" && isAssignmentStatus(params.status) ? params.status : "";
  const canRegister = hasPermission(user.role, "users.manage");

  return (
    <main className="page-shell">
      <AppHeader nav={MANAGER_NAV} />
      <section className="welcome compact-welcome">
        <p className="eyebrow">MANAGER WORKSPACE</p>
        <h1>Assignments</h1>
        <p className="subheading">Allocate work to your team and keep it moving.</p>
      </section>
      <TeamWorkspace canRegister={canRegister} initialAssignee={assignee} initialStatus={status} />
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>TIMES ARE ASIA/TASHKENT</span></footer>
    </main>
  );
}
