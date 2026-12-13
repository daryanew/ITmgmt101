export const assignmentStatuses = ["TODO", "IN_PROGRESS", "DONE"] as const;
export type AssignmentStatus = (typeof assignmentStatuses)[number];

export function isAssignmentStatus(value: unknown): value is AssignmentStatus {
  return typeof value === "string" && assignmentStatuses.includes(value as AssignmentStatus);
}

/**
 * Statuses a legacy assignment list can display. CANCELLED is shown read-only:
 * it is never selectable and never accepted by the legacy API (§23.6).
 */
export type AssignmentDisplayStatus = AssignmentStatus | "CANCELLED";

// Telegram IDs are intentionally not part of team data (see docs/EMPLOYEE_MANAGEMENT.md).
export type WorkerRecord = {
  id: string;
  displayName: string;
  isActive: boolean;
  createdAt: string;
};

export type AssignmentRecord = {
  id: string;
  /** Present on cancelled assignments only. */
  cancelReason?: string | null;
  title: string;
  description: string | null;
  status: AssignmentDisplayStatus;
  dueAt: string | null;
  assigneeId: string;
  createdAt: string;
  assignee: {
    id: string;
    displayName: string;
    isActive: boolean;
  };
};
