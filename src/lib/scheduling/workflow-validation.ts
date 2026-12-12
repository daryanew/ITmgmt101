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
