import Link from "next/link";
import { notFound } from "next/navigation";
import { AppHeader, MANAGER_NAV, WORKER_NAV } from "@/components/app-header";
import { Avatar } from "@/components/ui/avatar";
import { EmployeeProfileView } from "@/components/employees/employee-profile";
import { EmployeeScheduling } from "@/components/scheduling/employee-schedule";
import { AuthorizationError } from "@/lib/auth/authorize";
import { requirePageUser } from "@/lib/auth/page-guards";
import { hasPermission } from "@/lib/auth/permissions";
import type { EmployeeDto } from "@/lib/employees/dto";
import { getAssignmentSummary } from "@/lib/assignments/service";
import { EmployeeOperationError, getEmployeeAccount, getEmployeeForViewer } from "@/lib/employees/service";
import { isValidUserId } from "@/lib/employees/validation";

export const dynamic = "force-dynamic";

type PageProps = { params: Promise<{ userId: string }> };

export default async function EmployeeProfilePage({ params }: PageProps) {
  const viewer = await requirePageUser();
  const { userId } = await params;
  if (!isValidUserId(userId)) notFound();

  let employee: EmployeeDto;
  try {
    employee = await getEmployeeForViewer(viewer, userId);
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof EmployeeOperationError) notFound();
    throw error;
  }

  const canManage = hasPermission(viewer.role, "employees.manage");
  const isOwn = viewer.id === employee.id;
  const [assignmentSummary, account] = await Promise.all([
    getAssignmentSummary(viewer, employee.id),
    getEmployeeAccount(viewer, employee.id),
  ]);
  const assignmentsHref = hasPermission(viewer.role, "assignments.view_all")
    ? `/team?assignee=${encodeURIComponent(employee.id)}`
    : isOwn
      ? "/"
      : null;

  return (
    <main className="page-shell">
      <AppHeader nav={canManage ? MANAGER_NAV : WORKER_NAV} />
      <section className="welcome compact profile-head">
        <div className="person">
          <Avatar name={employee.displayName} size="large" />
          <div>
            <p className="eyebrow">{isOwn ? "MY PROFILE" : "EMPLOYEE PROFILE"}</p>
            <h1>{employee.displayName}</h1>
            <p className="subheading">{employee.jobTitle ?? "No job title yet"}</p>
          </div>
        </div>
        {canManage && (
          <div className="head-actions">
            <Link className="button-secondary" href="/employees">
              Back to directory
            </Link>
            <Link className="button-primary" href={`/employees/${employee.id}/edit`}>
              Edit profile
            </Link>
          </div>
        )}
      </section>
      <EmployeeProfileView
        account={account}
        assignmentSummary={assignmentSummary}
        assignmentsHref={assignmentsHref}
        employee={employee}
      />
      {hasPermission(viewer.role, "schedule.manage") && employee.role === "WORKER" && <EmployeeScheduling employeeId={employee.id} />}
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>TIMES ARE ASIA/TASHKENT</span></footer>
    </main>
  );
}
