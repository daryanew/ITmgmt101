
import { prisma } from "@/lib/prisma";
import { sendTelegramMessage } from "@/lib/telegram/bot";
import { createAssignmentCallbackData } from "@/lib/telegram/callbacks";
import { TELEGRAM_RESPONSES_ENABLED } from "@/lib/telegram/availability";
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
    TELEGRAM_RESPONSES_ENABLED
      ? "Please confirm whether you can take this assignment."
      : "This is an information-only notification. Please use the IOSIS app for assignment responses.",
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
    const keyboard = TELEGRAM_RESPONSES_ENABLED
      ? {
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
        }
      : undefined;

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

export async function notifyScheduledAssignmentCancelled(
  assignmentId: string,
  cancelReason: string | null,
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

  const message = [
    "Shift assignment cancelled",
    "",
    `Shift: ${snapshot.shiftTitle}`,
    `Location: ${snapshot.locationLabel ?? "Not specified"}`,
    `Your planned time: ${formatDate(snapshot.plannedStartAt)} - ${formatDate(snapshot.plannedEndAt)}`,
    `Reason: ${cancelReason?.trim() || "Not specified"}`,
    "",
    "This is an information-only notification. No response is required.",
  ].join("\n");

  try {
    await sendTelegramMessage(employee.telegramId, message);
  } catch {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_DELIVERY_FAILED",
    );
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
export async function notifyScheduledAssignmentRescheduled(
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

  const requiresResponse = TELEGRAM_RESPONSES_ENABLED && snapshot.responseStatus === "PENDING";

  const lines = [
    "Shift assignment rescheduled",
    "",
    `Shift: ${snapshot.shiftTitle}`,
    `Location: ${snapshot.locationLabel ?? "Not specified"}`,
    `Shift period: ${formatDate(snapshot.shiftStartsAt)} - ${formatDate(snapshot.shiftEndsAt)}`,
    `Your updated planned time: ${formatDate(snapshot.plannedStartAt)} - ${formatDate(snapshot.plannedEndAt)}`,
    "",
    !TELEGRAM_RESPONSES_ENABLED
      ? "This is an information-only notification. Please use the IOSIS app for assignment responses."
      : snapshot.responseStatus === "PENDING"
        ? "Please confirm whether you can take this updated assignment."
        : snapshot.responseStatus === "ACCEPTED"
          ? "Your previous acceptance remains valid. No response is required."
          : snapshot.responseStatus === "DECLINED"
            ? "Your previous response was a decline. Please contact your manager if this needs to change."
            : "No response is required for this assignment.",
  ];

  try {
    const keyboard = requiresResponse
      ? {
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
        }
      : undefined;

    await sendTelegramMessage(
      employee.telegramId,
      lines.join("\n"),
      keyboard,
    );
  } catch {
    await recordNotificationFailure(
      assignmentId,
      "TELEGRAM_DELIVERY_FAILED",
    );
  }
}
export async function notifyScheduledTeamLeadChanged(
  previousAssignmentId: string | null,
  newAssignmentId: string | null,
): Promise<void> {
  const notifications = [
    previousAssignmentId
      ? {
          assignmentId: previousAssignmentId,
          message: "You are no longer the Team Lead for this shift.",
        }
      : null,
    newAssignmentId
      ? {
          assignmentId: newAssignmentId,
          message: "You have been assigned as the Team Lead for this shift.",
        }
      : null,
  ].filter(
    (item): item is { assignmentId: string; message: string } =>
      item !== null,
  );

  for (const notification of notifications) {
    const { assignmentId, message } = notification;

    let snapshot: AssignmentSnapshot | null;

    try {
      snapshot = await loadAssignmentSnapshot(assignmentId);
    } catch {
      await recordNotificationFailure(
        assignmentId,
        "TELEGRAM_SNAPSHOT_UNAVAILABLE",
      );
      continue;
    }

    if (!snapshot) {
      await recordNotificationFailure(
        assignmentId,
        "TELEGRAM_SNAPSHOT_UNAVAILABLE",
      );
      continue;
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
      continue;
    }

    if (!employee?.isActive || !employee.telegramId) {
      await recordNotificationFailure(
        assignmentId,
        "TELEGRAM_RECIPIENT_UNAVAILABLE",
      );
      continue;
    }

    try {
      const text = [
        "Team Lead update",
        "",
        `Shift: ${snapshot.shiftTitle}`,
        `Shift period: ${formatDate(snapshot.shiftStartsAt)} - ${formatDate(snapshot.shiftEndsAt)}`,
        "",
        message,
        "",
        "This is an information-only notification. No response is required.",
      ].join("\n");

      await sendTelegramMessage(employee.telegramId, text);
    } catch {
      await recordNotificationFailure(
        assignmentId,
        "TELEGRAM_DELIVERY_FAILED",
      );
    }
  }
}
