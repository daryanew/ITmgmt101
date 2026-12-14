
import { prisma } from "@/lib/prisma";
import { sendTelegramMessage } from "@/lib/telegram/bot";
import { createAssignmentCallbackData } from "@/lib/telegram/callbacks";
import { loadAssignmentSnapshot } from "@/lib/telegram/load-assignment-snapshot";
import type { AssignmentSnapshot } from "@/lib/telegram/assignment-snapshot";

type NotificationFailureCode =
  | "TELEGRAM_SNAPSHOT_UNAVAILABLE"
  | "TELEGRAM_RECIPIENT_UNAVAILABLE"
  | "TELEGRAM_DELIVERY_FAILED";

function formatDate(value: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Tashkent",
  }).format(new Date(value));
}

function buildScheduledAssignmentMessage(
  snapshot: AssignmentSnapshot,
): string {
  const lines = [
    "New shift assignment",
    "",
    `Shift: ${snapshot.shiftTitle}`,
    `Location: ${snapshot.locationLabel ?? "Not specified"}`,
    `Shift period: ${formatDate(snapshot.shiftStartsAt)} - ${formatDate(snapshot.shiftEndsAt)}`,
    `Your planned time: ${formatDate(snapshot.plannedStartAt)} - ${formatDate(snapshot.plannedEndAt)}`,
    `Shift type: ${snapshot.shiftKind}`,
    `Complexity: ${snapshot.complexity}`,
    `Duty: ${snapshot.dutySpecialization ?? "Not specified"}`,
    `Team lead: ${snapshot.isTeamLead ? "Yes" : "No"}`,
    `Travel before: ${snapshot.travelBeforeMinutes} minutes`,
    `Travel after: ${snapshot.travelAfterMinutes} minutes`,
    "",
    "Please confirm whether you can take this assignment.",
  ];

  return lines.join("\n");
}

async function recordNotificationFailure(
  assignmentId: string,
  failureCode: NotificationFailureCode,
): Promise<void> {
  try {
    await prisma.auditEvent.create({
      data: {
        action: "TELEGRAM_NOTIFICATION_FAILED",
        entityType: "Assignment",
        entityId: assignmentId,
        metadata: {
          notificationType: "SCHEDULED_ASSIGNMENT",
          failureCode,
        },
      },
    });
  } catch {
    // Notification auditing must not interrupt assignment creation.
  }
}

async function notifyOneScheduledAssignment(
  assignmentId: string,
): Promise<void> {
  let snapshot: AssignmentSnapshot | null;

  try {
    snapshot = await loadAssignmentSnapshot(assignmentId);
  } catch {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_SNAPSHOT_UNAVAILABLE",
    );
    return;
  }

  if (!snapshot) {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_SNAPSHOT_UNAVAILABLE",
    );
    return;
  }

  let employee: {
    telegramId: string | null;
    isActive: boolean;
  } | null;

  try {
    employee = await prisma.user.findUnique({
      where: { id: snapshot.assigneeId },
      select: {
        telegramId: true,
        isActive: true,
      },
    });
  } catch {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_RECIPIENT_UNAVAILABLE",
    );
    return;
  }

  if (!employee?.isActive || !employee.telegramId) {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_RECIPIENT_UNAVAILABLE",
    );
    return;
  }

  try {
    const keyboard = {
      inline_keyboard: [
        [
          {
            text: "Accept",
            callback_data: createAssignmentCallbackData(
              snapshot,
              "ACCEPTED",
            ),
          },
          {
            text: "Decline",
            callback_data: createAssignmentCallbackData(
              snapshot,
              "DECLINED",
            ),
          },
        ],
      ],
    };

    await sendTelegramMessage(
      employee.telegramId,
      buildScheduledAssignmentMessage(snapshot),
      keyboard,
    );
  } catch {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_DELIVERY_FAILED",
    );
  }
}

async function notifyPreviousAssignee(
  assignmentId: string,
): Promise<void> {
  let snapshot: AssignmentSnapshot | null;

  try {
    snapshot = await loadAssignmentSnapshot(assignmentId);
  } catch {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_SNAPSHOT_UNAVAILABLE",
    );
    return;
  }

  if (!snapshot) {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_SNAPSHOT_UNAVAILABLE",
    );
    return;
  }

  let employee: {
    telegramId: string | null;
    isActive: boolean;
  } | null;

  try {
    employee = await prisma.user.findUnique({
      where: { id: snapshot.assigneeId },
      select: {
        telegramId: true,
        isActive: true,
      },
    });
  } catch {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_RECIPIENT_UNAVAILABLE",
    );
    return;
  }

  if (!employee?.isActive || !employee.telegramId) {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_RECIPIENT_UNAVAILABLE",
    );
    return;
  }

  try {
    const message = [
      "Shift assignment update",
      "",
      `Your previous assignment for "${snapshot.shiftTitle}" has been cancelled.`,
      `Planned time: ${formatDate(snapshot.plannedStartAt)} - ${formatDate(snapshot.plannedEndAt)}`,
      "",
      "This is an information-only notification. No response is required.",
    ].join("\n");

    await sendTelegramMessage(employee.telegramId, message);
  } catch {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_DELIVERY_FAILED",
    );
  }
}

export async function notifyScheduledAssignmentsCreated(
  assignmentIds: string[],
): Promise<void> {
  for (const assignmentId of assignmentIds) {
    await notifyOneScheduledAssignment(assignmentId);
  }
}

export async function notifyScheduledAssignmentReassigned(
  previousAssignmentId: string,
  newAssignmentId: string,
  notifyPrevious: boolean,
): Promise<void> {
  await notifyOneScheduledAssignment(newAssignmentId);

  if (notifyPrevious) {
    await notifyPreviousAssignee(previousAssignmentId);
  }
}
