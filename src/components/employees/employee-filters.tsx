import Link from "next/link";
import { SPECIALIZATIONS } from "@/lib/employees/specializations";
import type { DirectoryFilters } from "@/lib/employees/validation";

/** Plain GET form: works without JavaScript and keeps filters in the URL. */
export function EmployeeFilters({ filters }: { filters: DirectoryFilters }) {
  return (
    <form action="/employees" className="directory-filters" method="get" role="search">
      <label className="field field-search">
        <span>Search by name</span>
        <input defaultValue={filters.q ?? ""} maxLength={80} name="q" placeholder="Name or @username" type="search" />
      </label>
      <label className="field">
        <span>System role</span>
        <select defaultValue={filters.role ?? "all"} name="role">
          <option value="all">All roles</option>
          <option value="MANAGER">Manager</option>
          <option value="WORKER">Worker</option>
        </select>
      </label>
      <label className="field">
        <span>Specialization</span>
        <select defaultValue={filters.specialization ?? "all"} name="specialization">
          <option value="all">All specializations</option>
          {SPECIALIZATIONS.map((item) => (
            <option key={item.code} value={item.code}>
              {item.label}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span>Status</span>
        <select defaultValue={filters.status} name="status">
          <option value="active">Active</option>
          <option value="inactive">Inactive</option>
          <option value="all">All</option>
        </select>
      </label>
      <div className="filter-actions">
        <button className="button-primary" type="submit">
          Apply
        </button>
        <Link className="button-secondary" href="/employees">
          Reset
        </Link>
      </div>
    </form>
  );
}
