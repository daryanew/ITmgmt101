import Link from "next/link";
import { Avatar } from "@/components/ui/avatar";
import type { EmployeeDto } from "@/lib/employees/dto";
import { RoleBadge, SpecializationChips, StatusBadge } from "./badges";

/** Directory results: a table on desktop and cards on mobile (switched in CSS). */
export function EmployeeList({ employees }: { employees: EmployeeDto[] }) {
  return (
    <>
      <div className="table-wrap">
        <table className="directory-table">
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Job title</th>
              <th scope="col">Specializations</th>
              <th scope="col">Role</th>
              <th scope="col">Status</th>
            </tr>
          </thead>
          <tbody>
            {employees.map((employee) => (
              <tr key={employee.id}>
                <td>
                  <span className="person">
                    <Avatar name={employee.displayName} />
                    <span>
                      <Link className="employee-link" href={`/employees/${employee.id}`}>
                        {employee.displayName}
                      </Link>
                      {employee.username && <span className="muted-text">@{employee.username}</span>}
                    </span>
                  </span>
                </td>
                <td>{employee.jobTitle ?? <span className="muted-text">—</span>}</td>
                <td>
                  <SpecializationChips codes={employee.specializations} />
                </td>
                <td>
                  <RoleBadge role={employee.role} />
                </td>
                <td>
                  <StatusBadge isActive={employee.isActive} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ul className="directory-cards">
        {employees.map((employee) => (
          <li key={employee.id}>
            <Link className="employee-card" href={`/employees/${employee.id}`}>
              <span className="employee-card-head">
                <span className="person">
                  <Avatar name={employee.displayName} />
                  <strong>{employee.displayName}</strong>
                </span>
                <StatusBadge isActive={employee.isActive} />
              </span>
              <span className="muted-text">{employee.jobTitle ?? "No job title"}</span>
              <span className="employee-card-meta">
                <RoleBadge role={employee.role} />
                <SpecializationChips codes={employee.specializations} />
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}
