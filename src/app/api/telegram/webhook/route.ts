
import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { listOwnSchedule } from "@/lib/scheduling/assignment-service";

import { respondToAssignment } from "@/lib/telegram/pending-responses";
import {
  TELEGRAM_RESPONSES_DISABLED_MESSAGE,
  TELEGRAM_RESPONSES_ENABLED,
} from "@/lib/telegram/availability";

import {
  verifyAssignmentCallbackData,
  verifyDeclineReasonCallbackData,
} from "@/lib/telegram/callbacks";

import { buildDeclineReasonKeyboard } from "@/lib/telegram/decline-keyboard";
import { getDeclineReasonLabel } from "@/lib/telegram/decline-reasons";
import { loadAssignmentSnapshot } from "@/lib/telegram/load-assignment-snapshot";
import { fingerprintAssignmentSnapshot } from "@/lib/telegram/assignment-snapshot";

import {
  answerTelegramCallback,
  sendTelegramMessage,
} from "@/lib/telegram/bot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type TelegramMessage = {
  text?: string;
  chat: { id: number; type: string };
  from?: { id: number };
};

type TelegramCallbackQuery = {
  id: string;
  data?: string;
  from: { id: number };
  message?: TelegramMessage;
};

type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
};

function isValidWebhookSecret(
  receivedSecret: string | null,
  expectedSecret: string,
): boolean {
  if (!receivedSecret) return false;

  const received = Buffer.from(receivedSecret);
  const expected = Buffer.from(expectedSecret);

  if (received.length !== expected.length) return false;

  return timingSafeEqual(received, expected);
}

async function findTelegramEmployee(telegramUserId: number) {
  return prisma.user.findUnique({
    where: { telegramId: String(telegramUserId) },
    select: {
      id: true,
      displayName: true,
      role: true,
      isActive: true,
    },
  });
}

async function handleSchedule(message: TelegramMessage) {
  const chatId = String(message.chat.id);

  if (!message.from) {
    await sendTelegramMessage(
      chatId,
      "I couldn't identify your Telegram account.",
    );
    return;
  }

  const employee = await findTelegramEmployee(message.from.id);

  if (!employee || !employee.isActive) {
    await sendTelegramMessage(
      chatId,
      "Your Telegram account is not linked to an active IOSIS account. Please contact your manager.",
    );
    return;
  }

  // Keep the existing simple-task workflow unchanged.
  const assignments = await prisma.assignment.findMany({
    where: {
      assigneeId: employee.id,
      shiftId: null,
      status: { in: ["TODO", "IN_PROGRESS"] },
    },
    select: {
      title: true,
      description: true,
      status: true,
      dueAt: true,
    },
    orderBy: { createdAt: "desc" },
    take: 50,
  });

  // Read scheduled shifts using the existing employee-facing scheduling service.
  const schedule = await listOwnSchedule(
    { id: employee.id, role: employee.role },
    { from: new Date(), to: null, cursor: null },
  );

  const formatter = new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Asia/Tashkent",
  });

  const lines = [
    `📅 ${employee.displayName}'s IOSIS schedule`,
    "",
  ];

  if (assignments.length > 0) {
    lines.push(`📋 SIMPLE TASKS (${assignments.length})`, "");

    assignments.sort((a, b) => {
      if (!a.dueAt && !b.dueAt) return 0;
      if (!a.dueAt) return 1;
      if (!b.dueAt) return -1;
      return a.dueAt.getTime() - b.dueAt.getTime();
    });

    for (const [index, assignment] of assignments.slice(0, 10).entries()) {
      lines.push(
        `${index + 1}. ${assignment.title}`,
        `Progress: ${assignment.status.replace("_", " ")}`,
      );

      if (assignment.dueAt) {
        lines.push(`Due: ${formatter.format(assignment.dueAt)} (Tashkent time)`);
      } else {
        lines.push("Due: No deadline set");
      }

      if (assignment.description) {
        lines.push(`Description: ${assignment.description}`);
      }

      lines.push("");
    }

    if (assignments.length > 10) {
      lines.push(`Showing 10 of ${assignments.length} simple tasks.`, "");
    }
  }

  const scheduledAssignments = schedule.assignments;

  if (scheduledAssignments.length > 0) {
    lines.push(`🗓️ SCHEDULED SHIFTS (${scheduledAssignments.length})`, "");

    for (const [index, assignment] of scheduledAssignments.slice(0, 10).entries()) {
      const shift = assignment.shift;

      if (!shift) continue;

      lines.push(
        `${index + 1}. ${shift.title}`,
        `Location: ${shift.locationLabel || "Not specified"}`,
      );

      if (assignment.plannedStartAt && assignment.plannedEndAt) {
        lines.push(
          `Your assigned time: ${formatter.format(new Date(assignment.plannedStartAt))} – ${formatter.format(new Date(assignment.plannedEndAt))}`,
        );
      }

      if (shift.startsAt && shift.endsAt) {
  lines.push(
    `Shift period: ${formatter.format(new Date(shift.startsAt))} – ${formatter.format(new Date(shift.endsAt))}`,
  );
}

lines.push(
  `Assignment status: ${assignment.status.replace(/_/g, " ")}`,
  `Response: ${assignment.responseStatus.replace(/_/g, " ")}`,
  `Duty: ${assignment.dutySpecialization || "Not specified"}`,
  `Team Lead: ${assignment.isTeamLead ? "Yes" : "No"}`,
  `Travel before: ${assignment.travelBeforeMinutes} min`,
  `Travel after: ${assignment.travelAfterMinutes} min`,
);

      if (assignment.cancelReason) {
        lines.push(`Cancellation reason: ${assignment.cancelReason}`);
      }

      lines.push("");
    }

    if (scheduledAssignments.length > 10) {
      lines.push(
        `Showing 10 of ${scheduledAssignments.length} scheduled shifts on this page.`,
        "Additional shifts may be available in IOSIS.",
        "",
      );
    }

    if (schedule.nextCursor) {
      lines.push("There are additional schedule pages available in IOSIS.", "");
    }
  }

  if (assignments.length === 0 && scheduledAssignments.length === 0) {
    lines.push("You don't have any upcoming tasks or scheduled shifts right now.");
  }

  await sendTelegramMessage(chatId, lines.join("\n"));
}

async function handleMessage(message: TelegramMessage) {
  const chatId = String(message.chat.id);
  const text = message.text?.trim();

  if (!text || !message.from) return;

  const command = text.split(/\s+/)[0].split("@")[0].toLowerCase();

  if (command === "/start") {
    const employee = await findTelegramEmployee(message.from.id);

    if (!employee || !employee.isActive) {
      await sendTelegramMessage(
        chatId,
        "Hello! Your Telegram account is not linked to an active IOSIS account yet. Please contact your manager.",
      );
      return;
    }

    await sendTelegramMessage(
      chatId,
      `Welcome to IOSIS, ${employee.displayName}!\n\nYour account is connected successfully.\nRole: ${employee.role}\n\nUse /help to see available commands.`,
    );
    return;
  }

  if (command === "/help") {
    await sendTelegramMessage(
      chatId,
      "IOSIS Bot commands:\n\n/start - Check your account connection\n/help - Show available commands\n/schedule - View your active assignments",
    );
    return;
  }

  if (command === "/schedule") {
    await handleSchedule(message);
    return;
  }

  if (command === "/declinecomment") {
    if (!TELEGRAM_RESPONSES_ENABLED) {
      await sendTelegramMessage(chatId, TELEGRAM_RESPONSES_DISABLED_MESSAGE);
      return;
    }
    await handleDeclineComment(message, text);
    return;
  }

  await sendTelegramMessage(
    chatId,
    "I didn't recognize that command. Send /help to see available commands.",
  );
}

async function handleAssignmentCallback(
  callback: TelegramCallbackQuery,
) {
  if (!callback.data) {
    await answerTelegramCallback(callback.id, "Invalid button.");
    return;
  }

  const verified = verifyAssignmentCallbackData(callback.data);

  if (!verified) {
    await answerTelegramCallback(
      callback.id,
      "This button is invalid or has expired.",
    );
    return;
  }

  const employee = await findTelegramEmployee(callback.from.id);

  if (!employee || !employee.isActive) {
    await answerTelegramCallback(
      callback.id,
      "Your account is not linked to an active IOSIS account.",
    );
    return;
  }

    if (verified.decision === "DECLINED") {
    const snapshot = await loadAssignmentSnapshot(verified.assignmentId);

    if (
      !snapshot ||
      snapshot.assigneeId !== employee.id ||
      snapshot.assignmentVersion !== verified.assignmentVersion ||
      fingerprintAssignmentSnapshot(snapshot) !== verified.fingerprint
    ) {
      await answerTelegramCallback(
        callback.id,
        "This assignment has changed. Please check the latest notification.",
      );
      return;
    }

    await answerTelegramCallback(
      callback.id,
      "Please select a reason for declining.",
    );

    await sendTelegramMessage(
      String(callback.from.id),
      "Why are you declining this assignment?",
      buildDeclineReasonKeyboard(snapshot),
    );
    return;
  }

  const snapshot = await loadAssignmentSnapshot(verified.assignmentId);

  if (
    !snapshot ||
    snapshot.assigneeId !== employee.id ||
    snapshot.assignmentVersion !== verified.assignmentVersion ||
    fingerprintAssignmentSnapshot(snapshot) !== verified.fingerprint
  ) {
    await answerTelegramCallback(
      callback.id,
      "This assignment has changed. Please check the latest notification.",
    );
    return;
  }

  try {
    await respondToAssignment(
      { id: employee.id, role: employee.role },
      verified.assignmentId,
      {
        response: "ACCEPTED",
        expectedVersion: verified.assignmentVersion,
      },
      { telegramSnapshot: snapshot },
    );

    await answerTelegramCallback(
      callback.id,
      "Your acceptance has been recorded.",
    );

    await sendTelegramMessage(
      String(callback.from.id),
      "You accepted the assignment successfully.",
    );
  } catch (error) {
    console.error("Telegram acceptance failed:", error);

    await answerTelegramCallback(
      callback.id,
      "Could not record your response. Please try again.",
    );
  }
}

async function handleDeclineReasonCallback(
  callback: TelegramCallbackQuery,
) {
  if (!callback.data) {
    await answerTelegramCallback(callback.id, "Invalid button.");
    return;
  }

  const verified = verifyDeclineReasonCallbackData(callback.data);

  if (!verified) {
    await answerTelegramCallback(
      callback.id,
      "This decline option is invalid or has expired.",
    );
    return;
  }

  const employee = await findTelegramEmployee(callback.from.id);

  if (!employee || !employee.isActive) {
    await answerTelegramCallback(
      callback.id,
      "Your account is not linked to an active IOSIS account.",
    );
    return;
  }

  const snapshot = await loadAssignmentSnapshot(verified.assignmentId);

  if (
    !snapshot ||
    snapshot.assigneeId !== employee.id ||
    snapshot.assignmentVersion !== verified.assignmentVersion ||
    fingerprintAssignmentSnapshot(snapshot) !== verified.fingerprint
  ) {
    await answerTelegramCallback(
      callback.id,
      "This assignment has changed. Please check the latest notification.",
    );
    return;
  }

  if (verified.reasonCode === "OTHER") {
    await answerTelegramCallback(
      callback.id,
      "Please provide an explanation.",
    );

    await sendTelegramMessage(
      String(callback.from.id),
      `Please send your explanation using this format:\n\n/declinecomment ${callback.data} Your explanation\n\nMaximum 500 characters.`,
    );
    return;
  }

  try {
    await respondToAssignment(
      { id: employee.id, role: employee.role },
      verified.assignmentId,
      {
        response: "DECLINED",
        expectedVersion: verified.assignmentVersion,
        reasonCode: verified.reasonCode,
      },
      { telegramSnapshot: snapshot },
    );

    await answerTelegramCallback(callback.id, "Decline recorded.");

    await sendTelegramMessage(
      String(callback.from.id),
      `You declined the assignment.\nReason: ${getDeclineReasonLabel(verified.reasonCode)}`,
    );
  } catch (error) {
    console.error("Telegram decline failed:", error);

    await answerTelegramCallback(
      callback.id,
      "Could not record your response. Please try again.",
    );
  }
}

async function handleDeclineComment(
  message: TelegramMessage,
  text: string,
) {
  if (!message.from) return;

  const match = text.match(
    /^\/declinecomment(?:@\w+)?\s+(\S+)\s+([\s\S]+)$/i,
  );

  if (!match) {
    await sendTelegramMessage(
      String(message.chat.id),
      "Please include the signed decline token and your explanation.",
    );
    return;
  }

  const [, token, comment] = match;

  if (!comment.trim() || comment.trim().length > 500) {
    await sendTelegramMessage(
      String(message.chat.id),
      "Your explanation must contain 1–500 characters.",
    );
    return;
  }

  const verified = verifyDeclineReasonCallbackData(token);

  if (!verified || verified.reasonCode !== "OTHER") {
    await sendTelegramMessage(
      String(message.chat.id),
      "This decline request is invalid or has expired. Please use the latest assignment notification.",
    );
    return;
  }

  const employee = await findTelegramEmployee(message.from.id);

  if (!employee || !employee.isActive) {
    await sendTelegramMessage(
      String(message.chat.id),
      "Your account is not linked to an active IOSIS account.",
    );
    return;
  }

  const snapshot = await loadAssignmentSnapshot(verified.assignmentId);

  if (
    !snapshot ||
    snapshot.assigneeId !== employee.id ||
    snapshot.assignmentVersion !== verified.assignmentVersion ||
    fingerprintAssignmentSnapshot(snapshot) !== verified.fingerprint
  ) {
    await sendTelegramMessage(
      String(message.chat.id),
      "This assignment has changed. Please check the latest notification.",
    );
    return;
  }

  try {
    await respondToAssignment(
      { id: employee.id, role: employee.role },
      verified.assignmentId,
      {
        response: "DECLINED",
        expectedVersion: verified.assignmentVersion,
        reasonCode: "OTHER",
        comment: comment.trim(),
      },
      { telegramSnapshot: snapshot },
    );

    await sendTelegramMessage(
      String(message.chat.id),
      "Your decline and explanation have been recorded.",
    );
  } catch (error) {
    console.error("Telegram decline comment failed:", error);

    await sendTelegramMessage(
      String(message.chat.id),
      "Could not record your response. Check that the assignment is still awaiting your response.",
    );
  }
}

export async function POST(request: NextRequest) {
  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET;

  if (!expectedSecret) {
    console.error("Telegram webhook secret is not configured");

    return NextResponse.json(
      { error: "Webhook is not configured" },
      { status: 503 },
    );
  }

  const receivedSecret = request.headers.get(
    "x-telegram-bot-api-secret-token",
  );

  if (!isValidWebhookSecret(receivedSecret, expectedSecret)) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 },
    );
  }

  let update: TelegramUpdate;

  try {
    const body: unknown = await request.json();

    if (
      typeof body !== "object" ||
      body === null ||
      !("update_id" in body) ||
      typeof body.update_id !== "number"
    ) {
      return NextResponse.json(
        { error: "Invalid Telegram update" },
        { status: 400 },
      );
    }

    update = body as TelegramUpdate;
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON" },
      { status: 400 },
    );
  }

  try {
    if (update.message && update.message.chat.type === "private") {
      await handleMessage(update.message);
    }

    if (update.callback_query) {
      const callback = update.callback_query;

      if (callback.message?.chat.type !== "private") {
        await answerTelegramCallback(
          callback.id,
          "Please use the bot in a private chat.",
        );
      } else {
        const data = callback.data ?? "";

        if (!TELEGRAM_RESPONSES_ENABLED && (data.startsWith("a:") || data.startsWith("r:"))) {
          // Buttons already sent to people must not change anything.
          await answerTelegramCallback(callback.id, TELEGRAM_RESPONSES_DISABLED_MESSAGE);
        } else if (data.startsWith("a:")) {
          await handleAssignmentCallback(callback);
        } else if (data.startsWith("r:")) {
          await handleDeclineReasonCallback(callback);
        } else {
          await answerTelegramCallback(
            callback.id,
            "Unknown button.",
          );
        }
      }
    }

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Telegram webhook processing failed:", error);

    return NextResponse.json(
      { error: "Update processing failed" },
      { status: 500 },
    );
  }
}
