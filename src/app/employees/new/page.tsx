import Link from "next/link";
import { AppHeader, MANAGER_NAV } from "@/components/app-header";
import { EmployeeRegisterForm } from "@/components/employees/employee-register-form";
import { requirePagePermission } from "@/lib/auth/page-guards";

export const dynamic = "force-dynamic";

// Employee registration (account administration: users.manage).
export default async function NewEmployeePage() {
  await requirePagePermission("users.manage");

  return (
    <main className="page-shell">
      <AppHeader nav={MANAGER_NAV} />
      <section className="welcome compact profile-head">
        <div>
          <p className="eyebrow">EMPLOYEE REGISTRATION</p>
          <h1>Add an employee.</h1>
          <p className="subheading">Register a worker account linked to their Telegram account.</p>
        </div>
        <div className="head-actions">
          <Link className="button-secondary" href="/employees">
            Back to directory
          </Link>
        </div>
      </section>
      <div className="profile-layout">
        <EmployeeRegisterForm />
      </div>
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>FOUNDATION PREVIEW</span></footer>
    </main>
  );
}
