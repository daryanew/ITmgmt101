import { prisma } from "@/lib/prisma";
import { sendTelegramMessage } from "@/lib/telegram/bot";

type NewAssignment = {
  id: string;
  title: string;
  description: string | null;
  dueAt: Date | null;
  assigneeId: string;
};

const tashkentDateFormatter = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Tashkent",
});

type NotificationFailureCode =
  | "TELEGRAM_DELIVERY_FAILED"
  | "TELEGRAM_RECIPIENT_UNAVAILABLE"
  | "TELEGRAM_NOTIFICATION_INTERNAL";

async function recordNotificationFailure(
  assignmentId: string,
  notificationType: string,
  _error: unknown,
  failureCode: NotificationFailureCode = "TELEGRAM_DELIVERY_FAILED",
): Promise<void> {
  try {
    await prisma.auditEvent.create({
      data: {
        action: "TELEGRAM_NOTIFICATION_FAILED",
        entityType: "Assignment",
        entityId: assignmentId,
        metadata: {
          notificationType,
          failureCode,
          occurredAt: new Date().toISOString(),
        },
      },
    });
  } catch {
    console.error(
      `Could not record Telegram notification failure for assignment ${assignmentId}.`,
    );
  }

  console.error(
    `Telegram ${notificationType} notification failed for assignment ${assignmentId} (${failureCode}).`,
  );
}

async function sendAssignmentInvitation(
  assignment: NewAssignment,
  telegramId: string,
  displayName: string,
  notificationType: string,
): Promise<void> {
  const lines = [
    "📋 You have been assigned a task!",
    "",
    `Task: ${assignment.title}`,
    `Assigned to: ${displayName}`,
  ];

  if (assignment.description) {
    lines.push("", `Description: ${assignment.description}`);
  }

  if (assignment.dueAt) {
    lines.push(
      "",
      `Due date: ${tashkentDateFormatter.format(assignment.dueAt)} (Tashkent time)`,
    );
  }

  try {
    // Simple tasks are notification-only. They do not use response buttons.
    await sendTelegramMessage(telegramId, lines.join("\n"));
  } catch (error) {
    await recordNotificationFailure(
      assignment.id,
      notificationType,
      error,
    );
  }
}

export async function notifyAssignmentCreated(
  assignment: NewAssignment,
): Promise<void> {
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    console.warn(
      "Telegram notification skipped: bot token is not configured.",
    );
    return;
  }

  try {
    const employee = await prisma.user.findUnique({
      where: { id: assignment.assigneeId },
      select: {
        telegramId: true,
        displayName: true,
        isActive: true,
      },
    });

    if (!employee || !employee.isActive) {
      await recordNotificationFailure(
        assignment.id,
        "ASSIGNMENT_CREATED",
        null,
        "TELEGRAM_RECIPIENT_UNAVAILABLE",
      );
      return;
    }

    await sendAssignmentInvitation(
      assignment,
      employee.telegramId,
      employee.displayName,
      "ASSIGNMENT_CREATED",
    );
  } catch (error) {
    await recordNotificationFailure(
      assignment.id,
      "ASSIGNMENT_CREATED",
      error,
      "TELEGRAM_NOTIFICATION_INTERNAL",
    );
  }
}

export async function notifyAssignmentChanged(
  assignment: NewAssignment,
  previousAssigneeId: string,
): Promise<void> {
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    console.warn(
      "Telegram edit notification skipped: bot token is not configured.",
    );
    return;
  }

  const reassigned = previousAssigneeId !== assignment.assigneeId;

  if (reassigned) {
    try {
      const previousEmployee = await prisma.user.findUnique({
        where: { id: previousAssigneeId },
        select: {
          telegramId: true,
          isActive: true,
        },
      });

      if (previousEmployee?.isActive) {
        await sendTelegramMessage(
          previousEmployee.telegramId,
          [
            "ℹ️ Assignment reassigned",
            "",
            `Task: ${assignment.title}`,
            "This assignment has been reassigned to another team member.",
          ].join("\n"),
        );
      }
    } catch (error) {
      await recordNotificationFailure(
        assignment.id,
        "ASSIGNMENT_REASSIGNED_OLD_ASSIGNEE",
        error,
      );
    }

    try {
      const newEmployee = await prisma.user.findUnique({
        where: { id: assignment.assigneeId },
        select: {
          telegramId: true,
          displayName: true,
          isActive: true,
        },
      });

      if (!newEmployee || !newEmployee.isActive) {
        await recordNotificationFailure(
          assignment.id,
          "ASSIGNMENT_REASSIGNED_NEW_ASSIGNEE",
          null,
          "TELEGRAM_RECIPIENT_UNAVAILABLE",
        );
        return;
      }

      await sendAssignmentInvitation(
        assignment,
        newEmployee.telegramId,
        newEmployee.displayName,
        "ASSIGNMENT_REASSIGNED_NEW_ASSIGNEE",
      );
    } catch (error) {
      await recordNotificationFailure(
        assignment.id,
        "ASSIGNMENT_REASSIGNED_NEW_ASSIGNEE",
        error,
        "TELEGRAM_NOTIFICATION_INTERNAL",
      );
    }

    return;
  }

  try {
    const employee = await prisma.user.findUnique({
      where: { id: assignment.assigneeId },
      select: {
        telegramId: true,
        isActive: true,
      },
    });

    if (!employee || !employee.isActive) {
      await recordNotificationFailure(
        assignment.id,
        "ASSIGNMENT_DETAILS_CHANGED",
        null,
        "TELEGRAM_RECIPIENT_UNAVAILABLE",
      );
      return;
    }

    const lines = [
      "📝 Assignment details updated",
      "",
      `Task: ${assignment.title}`,
    ];

    if (assignment.description) {
      lines.push(`Description: ${assignment.description}`);
    }

    if (assignment.dueAt) {
      lines.push(
        `Due date: ${tashkentDateFormatter.format(assignment.dueAt)} (Tashkent time)`,
      );
    } else {
      lines.push("Due date: Not specified");
    }

    await sendTelegramMessage(employee.telegramId, lines.join("\n"));
  } catch (error) {
    await recordNotificationFailure(
      assignment.id,
      "ASSIGNMENT_DETAILS_CHANGED",
      error,
      "TELEGRAM_NOTIFICATION_INTERNAL",
    );
  }
}

export async function notifyAssignmentStatusChanged(
  assignmentId: string,
  newStatus: string,
): Promise<void> {
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    console.warn(
      "Telegram status notification skipped: bot token is not configured.",
    );
    return;
  }

  try {
    const assignment = await prisma.assignment.findUnique({
      where: { id: assignmentId },
      select: {
        title: true,
        assignee: {
          select: {
            telegramId: true,
            isActive: true,
          },
        },
      },
    });

    if (!assignment || !assignment.assignee.isActive) {
      await recordNotificationFailure(
        assignmentId,
        "ASSIGNMENT_STATUS_CHANGED",
        null,
        "TELEGRAM_RECIPIENT_UNAVAILABLE",
      );
      return;
    }

    await sendTelegramMessage(
      assignment.assignee.telegramId,
      [
        "🔔 Assignment progress updated",
        "",
        `Task: ${assignment.title}`,
        `New progress status: ${newStatus.replaceAll("_", " ")}`,
      ].join("\n"),
    );
  } catch (error) {
    await recordNotificationFailure(
      assignmentId,
      "ASSIGNMENT_STATUS_CHANGED",
      error,
      "TELEGRAM_NOTIFICATION_INTERNAL",
    );
  }
}
