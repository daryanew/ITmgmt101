import Link from "next/link";
import { AppHeader, MANAGER_NAV } from "@/components/app-header";
import { EmployeeFilters } from "@/components/employees/employee-filters";
import { EmployeeList } from "@/components/employees/employee-list";
import { requirePagePermission } from "@/lib/auth/page-guards";
import { hasPermission } from "@/lib/auth/permissions";
import { listEmployees } from "@/lib/employees/service";
import { DEFAULT_DIRECTORY_FILTERS, parseDirectoryFilters, type DirectoryFilters } from "@/lib/employees/validation";

export const dynamic = "force-dynamic";

type PageProps = { searchParams: Promise<Record<string, string | string[] | undefined>> };

function directoryHref(filters: DirectoryFilters, cursor: string | null) {
  const params = new URLSearchParams();
  if (filters.q) params.set("q", filters.q);
  if (filters.role) params.set("role", filters.role);
  if (filters.specialization) params.set("specialization", filters.specialization);
  if (filters.status !== "active") params.set("status", filters.status);
  if (cursor) params.set("cursor", cursor);
  const query = params.toString();
  return query ? `/employees?${query}` : "/employees";
}

export default async function EmployeesPage({ searchParams }: PageProps) {
  const viewer = await requirePagePermission("employees.view");
  const parsed = parseDirectoryFilters(await searchParams, { strict: false });
  const filters = parsed.ok ? parsed.value : DEFAULT_DIRECTORY_FILTERS;
  const { items, nextCursor } = await listEmployees(viewer, filters);
  const canRegister = hasPermission(viewer.role, "users.manage");
  const filtered = Boolean(filters.q || filters.role || filters.specialization || filters.status !== "active");

  return (
    <main className="page-shell">
      <AppHeader nav={MANAGER_NAV} />
      <section className="welcome compact profile-head">
        <div>
          <p className="eyebrow">EMPLOYEE DIRECTORY</p>
          <h1>Employees</h1>
          <p className="subheading">Search, filter and maintain professional information for every employee.</p>
        </div>
        {canRegister && (
          <div className="head-actions">
            <Link className="button-primary" href="/employees/new">
              Add employee
            </Link>
          </div>
        )}
      </section>

      <EmployeeFilters filters={filters} />

      {!parsed.ok && (
        <p className="notice" role="status">
          Some filters were not recognised and have been reset.
        </p>
      )}

      {items.length === 0 ? (
        <section className="worker-empty">
          <span className="empty-mark">∅</span>
          <h2>{filtered ? "No employees match your filters" : "No employees yet"}</h2>
          <p>
            {filtered
              ? "Try a different name, role, specialization or status."
              : "Employees appear here once their accounts are provisioned."}
          </p>
        </section>
      ) : (
        <>
          <p className="result-count">
            Showing {items.length} {items.length === 1 ? "employee" : "employees"}
            {filters.cursor ? " (continued)" : ""}
          </p>
          <EmployeeList employees={items} />
        </>
      )}

      {(filters.cursor || nextCursor) && (
        <nav className="pagination" aria-label="Pagination">
          {filters.cursor && (
            <Link className="button-secondary" href={directoryHref(filters, null)}>
              First page
            </Link>
          )}
          {nextCursor && (
            <Link className="button-secondary" href={directoryHref(filters, nextCursor)}>
              Next page
            </Link>
          )}
        </nav>
      )}

      <footer className="page-footer">IOSIS OPERATIONS HUB <span>TIMES ARE ASIA/TASHKENT</span></footer>
    </main>
  );
}
