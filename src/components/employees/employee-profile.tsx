import type { EmployeeDto } from "@/lib/employees/dto";
import { RoleBadge, SpecializationChips, StatusBadge } from "./badges";

/** Read-only profile. `managerNotes` exists on the DTO only for managers. */
export function EmployeeProfileView({ employee }: { employee: EmployeeDto }) {
  const showNotes = Object.prototype.hasOwnProperty.call(employee, "managerNotes");

  return (
    <div className="profile-layout">
      <section className="profile-section">
        <h2>Professional information</h2>
        <dl className="profile-grid">
          <div>
            <dt>Job title</dt>
            <dd>{employee.jobTitle ?? <span className="muted-text">Not set</span>}</dd>
          </div>
          <div>
            <dt>System role</dt>
            <dd>
              <RoleBadge role={employee.role} />
            </dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd>
              <StatusBadge isActive={employee.isActive} />
            </dd>
          </div>
          <div>
            <dt>Telegram</dt>
            <dd>{employee.username ? `@${employee.username}` : <span className="muted-text">Not linked</span>}</dd>
          </div>
          <div>
            <dt>Phone</dt>
            <dd>{employee.phone ?? <span className="muted-text">Not set</span>}</dd>
          </div>
          <div className="profile-grid-wide">
            <dt>Specializations</dt>
            <dd>
              <SpecializationChips codes={employee.specializations} />
            </dd>
          </div>
        </dl>
      </section>

      {showNotes && (
        <section className="profile-section">
          <h2>Manager notes</h2>
          <p className="section-hint">Visible to managers only.</p>
          {employee.managerNotes ? (
            <p className="notes-text">{employee.managerNotes}</p>
          ) : (
            <p className="muted-text">No notes yet.</p>
          )}
        </section>
      )}

      <section className="profile-section">
        <h2>Workload</h2>
        <p className="muted-text">Statistics will appear when the assignment module is connected.</p>
      </section>
    </div>
  );
}
