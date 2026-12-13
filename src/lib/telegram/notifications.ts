
import { prisma } from "@/lib/prisma";
import { sendTelegramMessage } from "@/lib/telegram/bot";
import { createAssignmentCallbackData } from "@/lib/telegram/callbacks";
import { TELEGRAM_RESPONSES_ENABLED } from "@/lib/telegram/availability";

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

async function recordNotificationFailure(
  assignmentId: string,
  notificationType: string,
  error: unknown,
): Promise<void> {
  const errorMessage =
    error instanceof Error
      ? error.message
      : "Unknown Telegram delivery error";

  try {
    await prisma.auditEvent.create({
      data: {
        action: "TELEGRAM_NOTIFICATION_FAILED",
        entityType: "Assignment",
        entityId: assignmentId,
        metadata: {
          notificationType,
          error: errorMessage.slice(0, 1000),
          occurredAt: new Date().toISOString(),
        },
      },
    });
  } catch (auditError) {
    console.error(
      "Could not record Telegram notification failure in the audit log:",
      auditError,
    );
  }

  console.error(
    `Telegram ${notificationType} notification failed for assignment ${assignmentId}:`,
    error,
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

  if (TELEGRAM_RESPONSES_ENABLED) {
    lines.push("", "Please accept or decline this assignment:");
  }

  try {
    await sendTelegramMessage(telegramId, lines.join("\n"), !TELEGRAM_RESPONSES_ENABLED ? undefined : {
      inline_keyboard: [
        [
          {
            text: "✅ Accept",
            callback_data: createAssignmentCallbackData(
              assignment.id,
              "ACCEPTED",
            ),
          },
          {
            text: "❌ Decline",
            callback_data: createAssignmentCallbackData(
              assignment.id,
              "DECLINED",
            ),
          },
        ],
      ],
    });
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
  if (
    !process.env.TELEGRAM_BOT_TOKEN ||
    !process.env.TELEGRAM_CALLBACK_SECRET
  ) {
    console.warn(
      "Telegram notification skipped: bot credentials are not configured.",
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
      throw new Error("Assigned employee was not found or is inactive.");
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
    );
  }
}

export async function notifyAssignmentChanged(
  assignment: NewAssignment,
  previousAssigneeId: string,
): Promise<void> {
  if (
    !process.env.TELEGRAM_BOT_TOKEN ||
    !process.env.TELEGRAM_CALLBACK_SECRET
  ) {
    console.warn(
      "Telegram edit notification skipped: bot credentials are not configured.",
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
        try {
          await sendTelegramMessage(
            previousEmployee.telegramId,
            [
              "ℹ️ Assignment reassigned",
              "",
              `Task: ${assignment.title}`,
              "This assignment has been reassigned to another team member.",
            ].join("\n"),
          );
        } catch (error) {
          await recordNotificationFailure(
            assignment.id,
            "ASSIGNMENT_REASSIGNED_OLD_ASSIGNEE",
            error,
          );
        }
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
        throw new Error("New assigned employee was not found or is inactive.");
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
      throw new Error("Assigned employee was not found or is inactive.");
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
      throw new Error("Assignment or active assignee was not found.");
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
    );
  }
}
