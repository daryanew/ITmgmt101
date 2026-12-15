import { prisma } from "@/lib/prisma";
import type { AssignmentSnapshot } from "@/lib/telegram/assignment-snapshot";

export async function loadAssignmentSnapshot(
  assignmentId: string,
): Promise<AssignmentSnapshot | null> {
  const assignment = await prisma.assignment.findUnique({
    where: { id: assignmentId },
    select: {
      id: true,
      shiftId: true,
      assigneeId: true,
      status: true,
      responseStatus: true,
      version: true,
      timingMode: true,
      plannedStartAt: true,
      plannedEndAt: true,
      travelBeforeMinutes: true,
      travelAfterMinutes: true,
      travelBeforeCoveredById: true,
      travelAfterCoveredById: true,
      dutySpecialization: true,
      isTeamLead: true,
      shift: {
        select: {
          id: true,
          version: true,
          title: true,
          locationLabel: true,
          kind: true,
          status: true,
          startsAt: true,
          endsAt: true,
          complexity: true,
        },
      },
    },
  });

  if (
    !assignment ||
    !assignment.shiftId ||
    !assignment.shift ||
    !assignment.plannedStartAt ||
    !assignment.plannedEndAt
  ) {
    return null;
  }

  return {
    assignmentId: assignment.id,
    shiftId: assignment.shiftId,
    assigneeId: assignment.assigneeId,
    assignmentVersion: assignment.version,
    shiftVersion: assignment.shift.version,

    assignmentStatus: assignment.status,
    responseStatus: assignment.responseStatus,

    timingMode: assignment.timingMode,
    plannedStartAt: assignment.plannedStartAt.toISOString(),
    plannedEndAt: assignment.plannedEndAt.toISOString(),
    travelBeforeMinutes: assignment.travelBeforeMinutes,
    travelAfterMinutes: assignment.travelAfterMinutes,
    travelBeforeCoveredById: assignment.travelBeforeCoveredById,
    travelAfterCoveredById: assignment.travelAfterCoveredById,
    dutySpecialization: assignment.dutySpecialization,
    isTeamLead: assignment.isTeamLead,

    shiftTitle: assignment.shift.title,
    locationLabel: assignment.shift.locationLabel,
    shiftKind: assignment.shift.kind,
    shiftStatus: assignment.shift.status,
    shiftStartsAt: assignment.shift.startsAt.toISOString(),
    shiftEndsAt: assignment.shift.endsAt.toISOString(),
    complexity: assignment.shift.complexity,
  };
}
