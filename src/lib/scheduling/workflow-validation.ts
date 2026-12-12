// Input parsing for conflict review, overrides and travel cover
// (docs/SCHEDULING_DESIGN.md §23.22). Pure; unknown fields are rejected.

import { normalizeReason } from "../assignments/lifecycle";
import { asObject, invalid, version } from "./assignment-validation";
import { SchedulingError } from "./errors";
import { SCHEDULING_WARNINGS, type SchedulingWarningType, isOneOf } from "./types";

export const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_FACTS_LENGTH = 4000;

export type OverrideInput = { warningType: SchedulingWarningType; relatedId: string | null; factsFingerprint: string; reason: string };
export type TravelSideName = "BEFORE" | "AFTER";
/** `transportAssignmentId: null` removes the link. */
export type TravelCoverInput = { side: TravelSideName; transportAssignmentId: string | null; expectedVersion: number };

export function requiredReason(value: unknown, field = "reason"): string {
  const text = normalizeReason(value);
  if (text === null) throw new SchedulingError("REASON_REQUIRED", "A reason of 1 to 500 characters is required.", { fields: [field] });
  return text;
}

export function recordId(value: unknown, field: string): string {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) invalid(field, `${field} is not a valid record id.`);
  return value;
}

export function parseOverride(body: unknown): OverrideInput {
  const input = asObject(body, ["warningType", "relatedId", "factsFingerprint", "reason"]);
  if (!isOneOf(SCHEDULING_WARNINGS, input.warningType)) invalid("warningType", "Unknown warning type.");
  const facts = input.factsFingerprint;
  if (typeof facts !== "string" || !facts.trim() || facts.length > MAX_FACTS_LENGTH) {
    invalid("factsFingerprint", "Send the factsFingerprint of the warning you reviewed.");
  }
  return {
    warningType: input.warningType,
    relatedId: input.relatedId === undefined || input.relatedId === null ? null : recordId(input.relatedId, "relatedId"),
    factsFingerprint: facts,
    reason: requiredReason(input.reason),
  };
}

export type RespondInput = { response: "ACCEPTED" | "DECLINED"; expectedVersion: number; reasonCode?: unknown; comment?: unknown };
/** CANCELLED is not offered here: cancelling has its own endpoint. */
export type ProgressInput = { status: "TODO" | "IN_PROGRESS" | "DONE"; expectedVersion: number; reason?: string };

export function parseRespond(body: unknown): RespondInput {
  const input = asObject(body, ["response", "expectedVersion", "reasonCode", "comment"]);
  if (input.response !== "ACCEPTED" && input.response !== "DECLINED") invalid("response", "response must be ACCEPTED or DECLINED.");
  if (input.response === "ACCEPTED" && (input.reasonCode !== undefined || input.comment !== undefined)) {
    invalid("reasonCode", "A reason belongs to a decline only.");
  }
  // The reason code and the comment rule (D4) are checked by the lifecycle policy.
  return { response: input.response, expectedVersion: version(input.expectedVersion), reasonCode: input.reasonCode, comment: input.comment };
}

export function parseProgress(body: unknown): ProgressInput {
  const input = asObject(body, ["status", "expectedVersion", "reason"]);
  if (input.status !== "TODO" && input.status !== "IN_PROGRESS" && input.status !== "DONE") invalid("status", "Unknown status.");
  const parsed: ProgressInput = { status: input.status, expectedVersion: version(input.expectedVersion) };
  if (input.reason !== undefined) parsed.reason = requiredReason(input.reason);
  return parsed;
}

export type TeamLeadInput = { assignmentId: string | null; expectedLeadAssignmentId: string | null };

/** Both fields are required, so a forgotten field can never clear the lead. */
export function parseTeamLead(body: unknown): TeamLeadInput {
  const input = asObject(body, ["assignmentId", "expectedLeadAssignmentId"]);
  const id = (field: string) => {
    const value = input[field];
    if (value === undefined) invalid(field, `Send ${field}; use null for no Team Lead.`);
    return value === null ? null : recordId(value, field);
  };
  return { assignmentId: id("assignmentId"), expectedLeadAssignmentId: id("expectedLeadAssignmentId") };
}

export function parseTravelCover(body: unknown): TravelCoverInput {
  const input = asObject(body, ["side", "transportAssignmentId", "expectedVersion"]);
  if (input.side !== "BEFORE" && input.side !== "AFTER") invalid("side", "side must be BEFORE or AFTER.");
  if (input.transportAssignmentId === undefined) invalid("transportAssignmentId", "Send the transport assignment, or null to remove the link.");
  return {
    side: input.side,
    transportAssignmentId: input.transportAssignmentId === null ? null : recordId(input.transportAssignmentId, "transportAssignmentId"),
    expectedVersion: version(input.expectedVersion),
  };
}
