
import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { listOwnSchedule } from "@/lib/scheduling/assignment-service";
import { ownScheduleDetails } from "@/lib/scheduling/view-service";
import { SchedulingError } from "@/lib/scheduling/errors";

import { respondToAssignment } from "@/lib/telegram/pending-responses";
import {
  TELEGRAM_RESPONSES_DISABLED_MESSAGE,
  TELEGRAM_RESPONSES_ENABLED,
} from "@/lib/telegram/availability";


import { buildDeclineReasonKeyboard } from "@/lib/telegram/decline-keyboard";
import { getDeclineReasonLabel } from "@/lib/telegram/decline-reasons";
import { loadAssignmentSnapshot } from "@/lib/telegram/load-assignment-snapshot";
import { fingerprintAssignmentSnapshot } from "@/lib/telegram/assignment-snapshot";

import {
  answerTelegramCallback,
  sendTelegramMessage,
} from "@/lib/telegram/bot";

import {
  createAssignmentCallbackData,
  verifyAssignmentCallbackData,
  verifyDeclineReasonCallbackData,
} from "@/lib/telegram/callbacks";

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

function getTelegramResponseErrorMessage(error: unknown): string {
  if (!(error instanceof SchedulingError)) {
    return "Could not record your response. Please try again.";
  }

  switch (error.code) {
    case "STALE_VERSION":
    case "CONCURRENT_CHANGE":
    case "FACTS_CHANGED":
      return "This assignment has changed. Please check the latest notification.";

    case "ASSIGNMENT_CANCELLED":
    case "SHIFT_CANCELLED":
      return "This assignment or shift has been cancelled.";

    case "ASSIGNEE_INACTIVE":
    case "FORBIDDEN":
      return "You are no longer authorized to respond to this assignment.";

    case "INVALID_STATE":
    case "TRANSITION_NOT_ALLOWED":
    case "ACCEPTANCE_GATED":
      return "This assignment can no longer be responded to.";

    default:
      return "Could not record your response. Please try again.";
  }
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


function splitTelegramText(text: string, maxLength = 4000): string[] {
  const chunks: string[] = [];
  let current = "";

  for (const line of text.split("\n")) {
    const pieces: string[] = [];
    let piece = "";

    for (const character of line) {
      if (piece.length + character.length > maxLength) {
        pieces.push(piece);
        piece = character;
      } else {
        piece += character;
      }
    }

    if (piece || line.length === 0) {
      pieces.push(piece);
    }

    for (const part of pieces) {
      const candidate = current ? `${current}\n${part}` : part;

      if (candidate.length > maxLength && current) {
        chunks.push(current);
        current = part;
      } else {
        current = candidate;
      }
    }
  }

  if (current) chunks.push(current);

  return chunks;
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
  const scheduleDetails = await ownScheduleDetails(
    { id: employee.id, role: employee.role },
    scheduledAssignments.map((assignment) => assignment.id),
  );

  if (scheduledAssignments.length > 0) {
    lines.push(`🗓️ SCHEDULED SHIFTS (${scheduledAssignments.length})`, "");

    for (const [index, assignment] of scheduledAssignments.slice(0, 10).entries()) {
      const shift = assignment.shift;

      if (!shift) continue;
      const event = scheduleDetails[assignment.id]?.event;

      lines.push(
        `${index + 1}. ${shift.title}`,
        `Location: ${shift.locationLabel || "Not specified"}`,
      );

      if (event) {
        lines.push(
          `Event: ${event.name}`,
          `Event status: ${event.status.replace(/_/g, " ")}`,
          `Venue: ${event.venue || "Not specified"}`,
          `Address: ${event.address || "Not specified"}`,
          `Event time: ${formatter.format(new Date(event.plannedStartAt))}`,
          `Manager: ${event.managerName || "Not specified"}`,
          `Attendance expected: ${event.stillExpected ? "Yes" : "No"}`,
        );
      }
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

  const messages = splitTelegramText(lines.join("\n"));

  for (const messageText of messages) {
    await sendTelegramMessage(chatId, messageText);
  }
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
  } catch (error) {
    console.error("Telegram acceptance failed:", error);

    await answerTelegramCallback(
      callback.id,
      getTelegramResponseErrorMessage(error),
    );
    return;
  }

  // The acceptance is now recorded. Telegram delivery failures
  // must not make the employee think the database operation failed.
  try {
    await answerTelegramCallback(
      callback.id,
      "Your acceptance has been recorded.",
    );

    await sendTelegramMessage(
      String(callback.from.id),
      "You accepted the assignment successfully.",
    );
  } catch {
    console.error("Could not send Telegram acceptance confirmation.");
  }

  // Offer withdrawal only when the existing scheduling lifecycle allows it.
  try {
    const currentSnapshot = await loadAssignmentSnapshot(
      verified.assignmentId,
    );

    if (currentSnapshot) {
      const details = await ownScheduleDetails(
        { id: employee.id, role: employee.role },
        [verified.assignmentId],
      );

      const canWithdraw =
        details[verified.assignmentId]?.actions.decline?.withdrawal === true;

      if (canWithdraw) {
        await sendTelegramMessage(
          String(callback.from.id),
          "You can withdraw your acceptance if your plans change.",
          {
            inline_keyboard: [
              [
                {
                  text: "Withdraw",
                  callback_data: createAssignmentCallbackData(
                    currentSnapshot,
                    "DECLINED",
                  ),
                },
              ],
            ],
          },
        );
      }
    }
  } catch {
    console.error("Could not prepare the Telegram withdrawal option.");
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
  } catch (error) {
    console.error("Telegram decline failed:", error);

    await answerTelegramCallback(
      callback.id,
      getTelegramResponseErrorMessage(error),
    );
    return;
  }

  // The decline is recorded. Telegram delivery failures must not
  // make the employee think the database operation failed.
  try {
    await answerTelegramCallback(callback.id, "Decline recorded.");

    await sendTelegramMessage(
      String(callback.from.id),
      `You declined the assignment.\nReason: ${getDeclineReasonLabel(verified.reasonCode)}`,
    );
  } catch {
    console.error("Could not send Telegram decline confirmation.");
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
  } catch (error) {
    console.error("Telegram decline comment failed:", error);

    await sendTelegramMessage(
      String(message.chat.id),
      getTelegramResponseErrorMessage(error),
    );
    return;
  }

  // The decline and explanation are recorded. Confirmation delivery
  // must not change the result of the database operation.
  try {
    await sendTelegramMessage(
      String(message.chat.id),
      "Your decline and explanation have been recorded.",
    );
  } catch {
    console.error("Could not send Telegram decline-comment confirmation.");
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
