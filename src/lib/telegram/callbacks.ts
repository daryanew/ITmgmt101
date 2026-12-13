
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  isDeclineReasonCode,
  type DeclineReasonCode,
} from "@/lib/telegram/decline-reasons";

export type AssignmentDecision = "ACCEPTED" | "DECLINED";

function getSignature(payload: string): string {
  const secret = process.env.TELEGRAM_CALLBACK_SECRET;

  if (!secret) {
    throw new Error("TELEGRAM_CALLBACK_SECRET is not configured");
  }

  return createHmac("sha256", secret)
    .update(payload)
    .digest("hex")
    .slice(0, 16);
}

function verifySignature(payload: string, signature: string): boolean {
  if (!/^[a-f0-9]{16}$/.test(signature)) return false;

  const expected = getSignature(payload);
  const receivedBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);

  return (
    receivedBuffer.length === expectedBuffer.length &&
    timingSafeEqual(receivedBuffer, expectedBuffer)
  );
}

// Existing assignment Confirm/Decline callbacks.
// Kept for compatibility with the current webhook.
export function createAssignmentCallbackData(
  assignmentId: string,
  decision: AssignmentDecision,
): string {
  const shortDecision = decision === "ACCEPTED" ? "A" : "D";
  const payload = `${assignmentId}:${decision}`;
  const data = `a:${assignmentId}:${shortDecision}:${getSignature(payload)}`;

  if (Buffer.byteLength(data, "utf8") > 64) {
    throw new Error("Telegram callback data exceeds 64 bytes");
  }

  return data;
}

export function verifyAssignmentCallbackData(data: string): {
  assignmentId: string;
  decision: AssignmentDecision;
} | null {
  const parts = data.split(":");

  if (parts.length !== 4 || parts[0] !== "a") return null;

  const [, assignmentId, shortDecision, signature] = parts;

  if (!assignmentId || !/^[a-zA-Z0-9_-]+$/.test(assignmentId)) {
    return null;
  }

  const decision: AssignmentDecision | null =
    shortDecision === "A"
      ? "ACCEPTED"
      : shortDecision === "D"
        ? "DECLINED"
        : null;

  if (!decision) return null;

  if (!verifySignature(`${assignmentId}:${decision}`, signature)) {
    return null;
  }

  return { assignmentId, decision };
}

// Signed decline-reason callbacks.
export function createDeclineReasonCallbackData(
  assignmentId: string,
  reasonCode: DeclineReasonCode,
): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(assignmentId)) {
    throw new Error("Invalid assignment ID");
  }

  const payload = `${assignmentId}:DECLINED:${reasonCode}`;
  const data = `r:${assignmentId}:${reasonCode}:${getSignature(payload)}`;

  if (Buffer.byteLength(data, "utf8") > 64) {
    throw new Error("Telegram callback data exceeds 64 bytes");
  }

  return data;
}

export function verifyDeclineReasonCallbackData(data: string): {
  assignmentId: string;
  reasonCode: DeclineReasonCode;
} | null {
  const parts = data.split(":");

  if (parts.length !== 4 || parts[0] !== "r") return null;

  const [, assignmentId, reasonCode, signature] = parts;

  if (!assignmentId || !/^[a-zA-Z0-9_-]+$/.test(assignmentId)) {
    return null;
  }

  if (!isDeclineReasonCode(reasonCode)) return null;

  const payload = `${assignmentId}:DECLINED:${reasonCode}`;

  if (!verifySignature(payload, signature)) return null;

  return {
    assignmentId,
    reasonCode,
  };
}
