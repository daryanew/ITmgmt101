
export const assignmentStatuses = [
  "TODO",
  "IN_PROGRESS",
  "DONE",
  "CANCELLED",
] as const;

export type AssignmentStatus = (typeof assignmentStatuses)[number];

export function isAssignmentStatus(value: unknown): value is AssignmentStatus {
  return (
    typeof value === "string" &&
    assignmentStatuses.includes(value as AssignmentStatus)
  );
}

// Telegram IDs are intentionally not part of team data
// (see docs/EMPLOYEE_MANAGEMENT.md).
export type WorkerRecord = {
  id: string;
  displayName: string;
  isActive: boolean;
  createdAt: string;
};

export type AssignmentRecord = {
  id: string;
  title: string;
  description: string | null;
  status: AssignmentStatus;
  dueAt: string | null;
  assigneeId: string;
  createdAt: string;
  assignee: {
    id: string;
    displayName: string;
    isActive: boolean;
  };
};
