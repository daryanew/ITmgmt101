import Link from "next/link";
import { InfoTip } from "@/components/ui";
import type { AssignmentSummary } from "@/lib/assignments/service";
import type { EmployeeDto } from "@/lib/employees/dto";
import { RoleBadge, SpecializationChips, StatusBadge } from "./badges";

type EmployeeProfileViewProps = {
  employee: EmployeeDto;
  /** Task counts by status; null when the viewer may not see them. */
  assignmentSummary?: AssignmentSummary | null;
  /** Where the full assignment list for this employee can be opened. */
  assignmentsHref?: string | null;
  /** Account administration data; only for viewers with users.manage. */
  account?: { telegramIdMasked: string } | null;
};

const SUMMARY_ITEMS = [
  { key: "TODO", label: "To do" },
  { key: "IN_PROGRESS", label: "In progress" },
  { key: "DONE", label: "Done" },
] as const;

/** Read-only profile. `managerNotes` exists on the DTO only for managers. */
export function EmployeeProfileView({ employee, assignmentSummary, assignmentsHref, account }: EmployeeProfileViewProps) {
  const showNotes = Object.prototype.hasOwnProperty.call(employee, "managerNotes");

  return (
    <div className="profile-layout">
      <section className="profile-section">
        <h2>Profile</h2>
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
            {/* Every account is linked through its (never displayed) Telegram user ID; the username is optional. */}
            <dd>{employee.username ? `@${employee.username}` : <span className="muted-text">Linked (no public username)</span>}</dd>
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
          <p className="section-hint">Managers only.</p>
          {employee.managerNotes ? (
            <p className="notes-text">{employee.managerNotes}</p>
          ) : (
            <p className="muted-text">No notes yet.</p>
          )}
        </section>
      )}

      {assignmentSummary && (
        <section className="profile-section">
          <div className="section-title-row">
            <span className="title-line">
              <h2>Tasks</h2>
              <InfoTip about="Tasks">Assigned tasks by status. Task counts are not a measure of workload.</InfoTip>
            </span>
            {assignmentsHref && assignmentSummary.total > 0 && (
              <Link className="text-link" href={assignmentsHref}>
                View assignments
              </Link>
            )}
          </div>
          {assignmentSummary.total === 0 ? (
            <p className="muted-text">No assignments yet.</p>
          ) : (
            <dl className="summary-grid">
              {SUMMARY_ITEMS.map((item) => (
                <div key={item.key}>
                  <dt>{item.label}</dt>
                  <dd>{assignmentSummary[item.key]}</dd>
                </div>
              ))}
              <div>
                <dt>Total</dt>
                <dd>{assignmentSummary.total}</dd>
              </div>
            </dl>
          )}
        </section>
      )}

      {account && (
        <section className="profile-section">
          <h2>Account</h2>
          <p className="section-hint">Administrators only.</p>
          <dl className="profile-grid">
            <div>
              <dt>Telegram user ID</dt>
              <dd className="mono-text">{account.telegramIdMasked}</dd>
            </div>
          </dl>
        </section>
      )}
    </div>
  );
}
