import type { UserRole } from "@prisma/client";
import { ROLE_LABELS } from "@/lib/auth/permissions";
import { specializationLabel } from "@/lib/employees/specializations";

export function RoleBadge({ role }: { role: UserRole }) {
  return <span className={`badge badge-role badge-${role.toLowerCase()}`}>{ROLE_LABELS[role]}</span>;
}

export function StatusBadge({ isActive }: { isActive: boolean }) {
  return (
    <span className={`badge ${isActive ? "badge-active" : "badge-inactive"}`}>{isActive ? "Active" : "Inactive"}</span>
  );
}

export function SpecializationChips({ codes }: { codes: string[] }) {
  if (codes.length === 0) return <span className="muted-text">No specializations</span>;
  return (
    <ul className="chip-list" aria-label="Specializations">
      {codes.map((code) => (
        <li className="chip" key={code}>
          {specializationLabel(code)}
        </li>
      ))}
    </ul>
  );
}
