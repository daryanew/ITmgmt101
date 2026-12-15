import { createHmac, timingSafeEqual } from "node:crypto";
import {
  isDeclineReasonCode,
  type DeclineReasonCode,
} from "@/lib/telegram/decline-reasons";
import {
  fingerprintAssignmentSnapshot,
  type AssignmentSnapshot,
} from "@/lib/telegram/assignment-snapshot";

export type AssignmentDecision = "ACCEPTED" | "DECLINED";

const REASON_TO_SHORT: Record<DeclineReasonCode, string> = {
  SCHEDULE_CONFLICT: "C",
  ILLNESS: "I",
  PERSONAL: "P",
  LACKS_SKILL: "S",
  TRAVEL: "T",
  OTHER: "O",
};

const SHORT_TO_REASON = Object.fromEntries(
  Object.entries(REASON_TO_SHORT).map(([reason, short]) => [short, reason]),
) as Record<string, DeclineReasonCode>;

function getSignature(payload: string): string {
  const secret = process.env.TELEGRAM_CALLBACK_SECRET;
  if (!secret) throw new Error("TELEGRAM_CALLBACK_SECRET is not configured");

  return createHmac("sha256", secret)
    .update(payload)
    .digest("hex")
    .slice(0, 16);
}

function verifySignature(payload: string, signature: string): boolean {
  if (!/^[a-f0-9]{16}$/.test(signature)) return false;

  const secret = process.env.TELEGRAM_CALLBACK_SECRET;
  if (!secret) return false;

  const expected = createHmac("sha256", secret)
    .update(payload)
    .digest("hex")
    .slice(0, 16);

  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

function snapshotParts(snapshot: AssignmentSnapshot) {
  if (!/^[a-zA-Z0-9_-]+$/.test(snapshot.assignmentId)) {
    throw new Error("Invalid assignment ID");
  }

  if (
    !Number.isSafeInteger(snapshot.assignmentVersion) ||
    snapshot.assignmentVersion < 0
  ) {
    throw new Error("Invalid assignment version");
  }

  return {
    id: snapshot.assignmentId,
    version: snapshot.assignmentVersion.toString(36),
    fingerprint: fingerprintAssignmentSnapshot(snapshot),
  };
}

function assertLength(data: string): string {
  if (Buffer.byteLength(data, "utf8") > 64) {
    throw new Error("Telegram callback data exceeds 64 bytes");
  }
  return data;
}

export function createAssignmentCallbackData(
  snapshot: AssignmentSnapshot,
  decision: AssignmentDecision,
): string {
  const { id, version, fingerprint } = snapshotParts(snapshot);
  const shortDecision = decision === "ACCEPTED" ? "A" : "D";
  const payload = `a:${id}:${version}:${fingerprint}:${shortDecision}`;
  return assertLength(`${payload}:${getSignature(payload)}`);
}

export function verifyAssignmentCallbackData(data: string): {
  assignmentId: string;
  assignmentVersion: number;
  fingerprint: string;
  decision: AssignmentDecision;
} | null {
  const parts = data.split(":");
  if (parts.length !== 6 || parts[0] !== "a") return null;

  const [, assignmentId, version, fingerprint, shortDecision, signature] =
    parts;

  if (!/^[a-zA-Z0-9_-]+$/.test(assignmentId)) return null;
  if (!/^[0-9a-z]+$/.test(version)) return null;
  if (!/^[a-f0-9]{12}$/.test(fingerprint)) return null;

  const assignmentVersion = Number.parseInt(version, 36);
  if (!Number.isSafeInteger(assignmentVersion) || assignmentVersion < 0) {
    return null;
  }

  const decision =
    shortDecision === "A"
      ? "ACCEPTED"
      : shortDecision === "D"
        ? "DECLINED"
        : null;

  if (!decision) return null;

  const payload = parts.slice(0, 5).join(":");
  if (!verifySignature(payload, signature)) return null;

  return { assignmentId, assignmentVersion, fingerprint, decision };
}

export function createDeclineReasonCallbackData(
  snapshot: AssignmentSnapshot,
  reasonCode: DeclineReasonCode,
): string {
  const { id, version, fingerprint } = snapshotParts(snapshot);
  const shortReason = REASON_TO_SHORT[reasonCode];
  const payload = `r:${id}:${version}:${fingerprint}:${shortReason}`;
  return assertLength(`${payload}:${getSignature(payload)}`);
}

export function verifyDeclineReasonCallbackData(data: string): {
  assignmentId: string;
  assignmentVersion: number;
  fingerprint: string;
  reasonCode: DeclineReasonCode;
} | null {
  const parts = data.split(":");
  if (parts.length !== 6 || parts[0] !== "r") return null;

  const [, assignmentId, version, fingerprint, shortReason, signature] =
    parts;

  if (!/^[a-zA-Z0-9_-]+$/.test(assignmentId)) return null;
  if (!/^[0-9a-z]+$/.test(version)) return null;
  if (!/^[a-f0-9]{12}$/.test(fingerprint)) return null;

  const reasonCode = SHORT_TO_REASON[shortReason];
  if (!reasonCode || !isDeclineReasonCode(reasonCode)) return null;

  const assignmentVersion = Number.parseInt(version, 36);
  if (!Number.isSafeInteger(assignmentVersion) || assignmentVersion < 0) {
    return null;
  }

  const payload = parts.slice(0, 5).join(":");
  if (!verifySignature(payload, signature)) return null;

  return { assignmentId, assignmentVersion, fingerprint, reasonCode };
}
