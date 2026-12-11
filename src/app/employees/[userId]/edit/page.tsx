import Link from "next/link";
import { notFound } from "next/navigation";
import { AppHeader, MANAGER_NAV } from "@/components/app-header";
import { EmployeeEditForm } from "@/components/employees/employee-edit-form";
import { StatusToggle } from "@/components/employees/status-toggle";
import { AuthorizationError } from "@/lib/auth/authorize";
import { requirePagePermission } from "@/lib/auth/page-guards";
import type { EmployeeDto } from "@/lib/employees/dto";
import { EmployeeOperationError, getEmployeeForViewer } from "@/lib/employees/service";
import { isValidUserId } from "@/lib/employees/validation";

export const dynamic = "force-dynamic";

type PageProps = { params: Promise<{ userId: string }> };

export default async function EditEmployeePage({ params }: PageProps) {
  const viewer = await requirePagePermission("employees.manage");
  const { userId } = await params;
  if (!isValidUserId(userId)) notFound();

  let employee: EmployeeDto;
  try {
    employee = await getEmployeeForViewer(viewer, userId);
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof EmployeeOperationError) notFound();
    throw error;
  }

  return (
    <main className="page-shell">
      <AppHeader nav={MANAGER_NAV} />
      <section className="welcome compact profile-head">
        <div>
          <p className="eyebrow">EDIT EMPLOYEE</p>
          <h1>{employee.displayName}</h1>
        </div>
        <div className="head-actions">
          <Link className="button-secondary" href={`/employees/${employee.id}`}>
            Back to profile
          </Link>
        </div>
      </section>
      <div className="profile-layout">
        <EmployeeEditForm employee={employee} />
        <StatusToggle employeeId={employee.id} isActive={employee.isActive} isSelf={viewer.id === employee.id} />
      </div>
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>FOUNDATION PREVIEW</span></footer>
    </main>
  );
}
