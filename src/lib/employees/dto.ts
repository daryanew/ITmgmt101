// The single place that turns database rows into API/UI data for employees.
// - telegramId is never included.
// - managerNotes is included only when explicitly allowed (managers); for
//   everyone else the key is absent, not just empty.

import type { UserRole } from "@prisma/client";

export type EmployeeSource = {
  id: string;
  displayName: string;
  username: string | null;
  role: UserRole;
  isActive: boolean;
  createdAt: Date;
  employeeProfile: {
    jobTitle: string | null;
    specializations: string[];
    phone: string | null;
    managerNotes: string | null;
    updatedAt: Date;
  } | null;
};

export type EmployeeDto = {
  id: string;
  displayName: string;
  username: string | null;
  role: UserRole;
  isActive: boolean;
  jobTitle: string | null;
  specializations: string[];
  phone: string | null;
  hasProfile: boolean;
  createdAt: string;
  profileUpdatedAt: string | null;
  managerNotes?: string | null;
};

export function toEmployeeDto(source: EmployeeSource, { includeManagerNotes }: { includeManagerNotes: boolean }): EmployeeDto {
  const profile = source.employeeProfile;
  const dto: EmployeeDto = {
    id: source.id,
    displayName: source.displayName,
    username: source.username,
    role: source.role,
    isActive: source.isActive,
    jobTitle: profile?.jobTitle ?? null,
    specializations: profile ? [...profile.specializations] : [],
    phone: profile?.phone ?? null,
    hasProfile: profile !== null,
    createdAt: source.createdAt.toISOString(),
    profileUpdatedAt: profile ? profile.updatedAt.toISOString() : null,
  };
  if (includeManagerNotes) {
    dto.managerNotes = profile?.managerNotes ?? null;
  }
  return dto;
}
