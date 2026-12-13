// Shapes of the API responses the screens read. They mirror the server
// projections (lib/scheduling/dto.ts and the services); types only.

export type Requirement = { specialization: string; quantity: number };

export type Shift = {
  id: string;
  title: string;
  locationLabel: string | null;
  kind: string;
  status: string;
  startsAt: string;
  endsAt: string;
  complexity: string;
  headcount: number | null;
  notes: string | null;
  version: number;
  cancelReason: string | null;
  requirements: Requirement[];
  longDuration: { acknowledged: boolean; reason: string | null } | null;
  /** Manager reads only. */
  event?: { id: string; name: string; status: string } | null;
};

export type ShiftStaffingSummary = {
  limit: number | null;
  activeAssignments: number;
  confirmed: number;
  tentative: number;
  declined: number;
  required: number;
  missing: number;
  teamLead: "REQUIRED" | "CONFIRMED" | "NOT_CONFIRMED";
};

export type Coverage = {
  headcount: { limit: number | null; activeAssignments: number; freePlaces: number | null; confirmed: number; tentative: number };
  requirements: Array<{ specialization: string; required: number; confirmed: number; tentative: number; remaining: number; surplus: number }>;
  withoutDuty: { confirmed: number; tentative: number };
  teamLead: { status: "REQUIRED" | "CONFIRMED" | "NOT_CONFIRMED"; assignmentId: string | null };
};

export type Actions = {
  accept: { late: boolean } | null;
  decline: { withdrawal: boolean; late: boolean } | null;
  progress: Array<{ to: string; reasonRequired: boolean }>;
  cancel: boolean;
  reassign: boolean;
  changeTiming: boolean;
  adjustEnd: boolean;
  decide: boolean;
  lead: boolean;
};

export type CoverState = "CONFIRMED" | "UNCONFIRMED" | "INVALID" | null;
export type TravelCover = { before: CoverState; after: CoverState };
export type Reconfirmation = { previousStartsAt: string; previousEndsAt: string };
export type WarningSummary = { type: string; relatedId: string | null; acceptanceGating: boolean };

export type ManagerAssignment = {
  id: string;
  shiftId: string;
  assigneeId: string;
  assigneeName: string | null;
  status: string;
  responseStatus: string;
  responseSource: string | null;
  respondedAt: string | null;
  startOffsetMinutes: number;
  endOffsetMinutes: number;
  plannedStartAt: string;
  plannedEndAt: string;
  travelBeforeMinutes: number;
  travelAfterMinutes: number;
  travelBeforeCoveredById: string | null;
  travelAfterCoveredById: string | null;
  dutySpecialization: string | null;
  isTeamLead: boolean;
  lateAcceptance: boolean;
  lateWithdrawal: boolean;
  declineReasonCode: string | null;
  declineComment: string | null;
  cancelReason: string | null;
  replacesAssignmentId: string | null;
  version: number;
};

export type ShiftAssignmentRow = {
  assignment: ManagerAssignment;
  employeeActive: boolean;
  actions: Actions;
  travelCover: TravelCover;
  reconfirmation: Reconfirmation | null;
  warnings: WarningSummary[];
  uncoveredWarnings: number;
  acceptanceBlocked: boolean;
  attendance: { outcome: string | null; reportStatus: string | null };
};

export type RelatedRecord =
  | { kind: "ASSIGNMENT"; shiftId: string | null; title: string; startsAt: string | null; endsAt: string | null; responseStatus: string }
  | { kind: "UNAVAILABILITY"; startsAt: string; endsAt: string; reason: string };

export type AssignmentDetail = {
  assignment: ManagerAssignment;
  shift: Shift;
  employee: { id: string; displayName: string; isActive: boolean; specializations: string[] };
  actions: Actions;
  travelCover: TravelCover;
  reconfirmation: Reconfirmation | null;
};

export type ConflictReview = {
  version: number;
  acceptanceBlocked: boolean;
  warnings: Array<WarningSummary & { factsFingerprint: string; overridable: boolean; decision: "VALID" | "STALE" | "NONE" }>;
  overrides: Array<{ id: string; warningType: string; relatedId: string | null; reason: string; createdById: string; createdAt: string; valid: boolean }>;
  related: Record<string, RelatedRecord>;
  authors: Record<string, string>;
};

export type History = {
  entries: Array<{ id: string; action: string; actorId: string; at: string; details: Record<string, unknown> }>;
  names: Record<string, string>;
};

export type EmployeeShift = { id: string; title: string; locationLabel: string | null; kind: string; status: string; startsAt: string; endsAt: string; complexity: string };

export type OwnAssignment = {
  id: string;
  shiftId: string;
  status: string;
  responseStatus: string;
  responseSource: string | null;
  plannedStartAt: string;
  plannedEndAt: string;
  travelBeforeMinutes: number;
  travelAfterMinutes: number;
  dutySpecialization: string | null;
  isTeamLead: boolean;
  lateAcceptance: boolean;
  lateWithdrawal: boolean;
  declineReasonCode: string | null;
  declineComment: string | null;
  cancelReason: string | null;
  version: number;
  acknowledgedWarnings: Array<{ warningType: string }>;
  shift: EmployeeShift;
};

export type OwnEvent = import("../events/own-view").OwnEventView;
export type OwnDetails = { actions: Actions; travelCover: TravelCover; reconfirmation: Reconfirmation | null; event: OwnEvent | null };

type EventViews = typeof import("../events/event-views");
export type EventList = Awaited<ReturnType<EventViews["listEvents"]>>;
export type EventManagers = Awaited<ReturnType<EventViews["listEventManagers"]>>;
type EventDetailData = Awaited<ReturnType<EventViews["getEvent"]>>;
export type EventDetail = Omit<EventDetailData, "shifts"> & {
  shifts: Array<{ shift: Shift; staffing: ShiftStaffingSummary; timing: "BEFORE" | "DURING" | "AFTER" }>;
};
export type EventCancelPreview = Awaited<ReturnType<EventViews["previewEventCancellation"]>>;
export type EventHistory = Awaited<ReturnType<EventViews["getEventHistory"]>>;
export type OwnSchedule = { assignments: OwnAssignment[]; details: Record<string, OwnDetails>; nextCursor: string | null };
// Attendance and performance: the shapes are exactly what the services return.
export type OwnAttendance = Awaited<ReturnType<typeof import("../scheduling/attendance-views").getOwnAttendance>>;
export type ManagerAttendance = Awaited<ReturnType<typeof import("../scheduling/attendance-views").getAttendanceForManager>>;
export type OwnAttendanceList = Awaited<ReturnType<typeof import("../scheduling/attendance-views").listOwnAttendance>>;
export type AttendanceQueueList = Awaited<ReturnType<typeof import("../scheduling/attendance-views").listAttendanceQueue>>;
export type OwnPerformance = Awaited<ReturnType<typeof import("../scheduling/performance-service").getOwnPerformance>>;
export type TeamPerformance = Awaited<ReturnType<typeof import("../scheduling/performance-service").getTeamPerformance>>;

export type OwnAssignmentDetail = OwnDetails & { attendance: OwnAttendance; assignment: OwnAssignment; acceptanceBlockedBy: Array<{ type: string; relatedId: string | null }> };
export type CrewMember = { displayName: string; isTeamLead: boolean; dutySpecialization: string | null };

export type Unavailability = { id: string; userId: string; startsAt: string; endsAt: string; reason: string; note: string | null; updatedAt: string };

export type Split = { operationalMs: number; travelBeforeMs: number; travelAfterMs: number; totalMs: number };
export type Workload = {
  period: { kind: string; firstDate: string; lastDate: string };
  assignedMs: number;
  confirmedMs: number;
  tentativeMs: number;
  occupiedMs: number;
  conflictMs: number;
  overlappingClockMs: number;
  assigned: Split;
  confirmed: Split;
  tentative: Split;
  complexity: Record<"LOW" | "MEDIUM" | "HIGH", { confirmed: number; tentative: number }>;
  eligibleAssignmentCount: number;
  unscheduledBacklogCount: number;
};
export type TeamWorkload = {
  period: Workload["period"];
  teamSize: number;
  medianAssignedMs: number;
  medianConfirmedMs: number;
  employees: Array<
    Omit<Workload, "period"> & {
      employee: { id: string; displayName: string; isActive: boolean };
      assignedRank: { rank: number; differenceFromMedianMs: number };
      coverageIssues: Array<{ assignmentId: string; code: string }>;
      invalidAssignmentIds: string[];
    }
  >;
};
