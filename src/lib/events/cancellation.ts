// R3: what cancelling an event does to its shifts. Pure functions only.
//
// Only planned shifts whose work has not started are cancelled, and the manager
// may keep some of them (for example dismantling). Started and ended shifts are
// never touched, so their reports and attendance stay usable.

import { MINUTE_MS } from "../time/business-time";

export type CancellationShift = {
  id: string;
  status: string;
  startsAt: number;
  endsAt: number;
  assignments: ReadonlyArray<{
    status: string;
    responseStatus: string;
    plannedStartAt: number | null;
    travelBeforeMinutes: number;
    hasAttendance: boolean;
    hasReport: boolean;
  }>;
};

/** CANCELLABLE shifts may be cancelled or kept; the others are always left as they are. */
export type ShiftFate = "CANCELLABLE" | "STARTED" | "ENDED" | "ALREADY_CANCELLED";

export function shiftFate(shift: CancellationShift, now: number): ShiftFate {
  if (shift.status === "CANCELLED") return "ALREADY_CANCELLED";
  if (shift.endsAt <= now) return "ENDED";
  if (shift.startsAt <= now) return "STARTED";
  // A person's own time (offset or travel) can begin before the shift does.
  const begun = shift.assignments.some(
    (a) =>
      a.status === "IN_PROGRESS" ||
      a.status === "DONE" ||
      a.status === "NOT_PERFORMED" ||
      a.hasAttendance ||
      (a.responseStatus === "ACCEPTED" && a.status !== "CANCELLED" && a.plannedStartAt !== null && a.plannedStartAt - a.travelBeforeMinutes * MINUTE_MS <= now),
  );
  // A report alone does not mean the work counts as started: a submitted one
  // refuses the cancellation instead (R3).
  return begun ? "STARTED" : "CANCELLABLE";
}
