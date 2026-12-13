// Input parsing for work reports, reviews and attendance
// (docs/ATTENDANCE_PERFORMANCE_PLAN.md §4). Pure; unknown fields are rejected.
// Clients never send working minutes or an assignment status.

import { normalizeReason } from "../assignments/lifecycle";
import { MINUTE_MS, parseInstant, toInstant } from "../time/business-time";
import { asObject, invalid, version } from "./assignment-validation";
import { workingMinutes, NOT_ATTENDED, type ActualValues } from "./attendance";
import { TECHNICAL_MAX_TRAVEL_MINUTES } from "./effective-time";
import { ID_PATTERN } from "./workflow-validation";
import {
  ATTENDANCE_OUTCOMES,
  CORRECTION_REASONS,
  WORK_REPORT_RETURN_REASONS,
  attended,
  isOneOf,
  type AttendanceOutcomeCode,
  type CorrectionReasonCode,
  type ReturnReasonCode,
} from "./types";

/** The database's technical limit of one recorded interval (30 days). */
export const MAX_ACTUAL_MINUTES = 43_200;

const VALUE_FIELDS = ["actualStartAt", "actualEndAt", "breakMinutes", "travelBeforeMinutes", "travelAfterMinutes"] as const;

function instant(value: unknown, field: string): number {
  const parsed = parseInstant(value);
  if (!parsed.ok || !toInstant(parsed.value).ok || parsed.value % MINUTE_MS !== 0) {
    invalid(field, `${field} must be a date and time in whole minutes.`);
  }
  return parsed.value;
}

function minutes(value: unknown, field: string, max: number): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    invalid(field, `${field} must be a whole number of minutes from 0 to ${max}.`);
  }
  return value;
}

function optionalText(value: unknown, field: string): string | null {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) return null;
  const text = normalizeReason(value);
  if (text === null) invalid(field, `${field} must be at most 500 characters of plain text.`);
  return text;
}

/** Times, breaks and travel of work that took place. */
function actualValues(input: Record<string, unknown>, now: number): ActualValues {
  const actualStartAt = instant(input.actualStartAt, "actualStartAt");
  const actualEndAt = instant(input.actualEndAt, "actualEndAt");
  const length = (actualEndAt - actualStartAt) / MINUTE_MS;
  if (length <= 0) invalid("actualEndAt", "The end must be after the start.");
  if (length > MAX_ACTUAL_MINUTES) invalid("actualEndAt", "The recorded time is too long.");
  if (actualEndAt > now) invalid("actualEndAt", "The end cannot be in the future.");
  const values = {
    actualStartAt,
    actualEndAt,
    breakMinutes: minutes(input.breakMinutes, "breakMinutes", MAX_ACTUAL_MINUTES),
    travelBeforeMinutes: minutes(input.travelBeforeMinutes, "travelBeforeMinutes", TECHNICAL_MAX_TRAVEL_MINUTES),
    travelAfterMinutes: minutes(input.travelAfterMinutes, "travelAfterMinutes", TECHNICAL_MAX_TRAVEL_MINUTES),
  };
  if (values.breakMinutes >= length) invalid("breakMinutes", "Breaks must be shorter than the time worked.");
  if (workingMinutes(values) <= 0) invalid("breakMinutes", "The working time must be more than zero.");
  return values;
}

/** An absence carries no times at all; sending some is a mistake, not something to drop silently. */
function valuesFor(outcome: AttendanceOutcomeCode, input: Record<string, unknown>, now: number): ActualValues {
  if (attended(outcome)) return actualValues(input, now);
  const sent = VALUE_FIELDS.filter((field) => input[field] !== undefined && input[field] !== null && input[field] !== 0);
  if (sent.length > 0) invalid(sent[0], "A no-show or an excused absence has no times.");
  return NOT_ATTENDED;
}

function outcomeOf(value: unknown): AttendanceOutcomeCode {
  if (!isOneOf(ATTENDANCE_OUTCOMES, value)) invalid("outcome", "Unknown attendance outcome.");
  return value;
}

export type ReportInput = ActualValues & { comment: string | null; expectedReportVersion: number };

export function parseWorkReport(body: unknown, now: number = Date.now()): ReportInput {
  const input = asObject(body, [...VALUE_FIELDS, "comment", "expectedReportVersion"]);
  return {
    ...actualValues(input, now),
    comment: optionalText(input.comment, "comment"),
    expectedReportVersion: version(input.expectedReportVersion),
  };
}

export type ReviewInput =
  | { decision: "RETURN"; returnReasonCode: ReturnReasonCode; returnComment: string | null }
  | { decision: "APPROVE"; outcome: "FULL_ATTENDANCE" | "PARTIAL_ATTENDANCE"; expectedAssignmentVersion: number }
  | { decision: "CORRECT"; outcome: AttendanceOutcomeCode; values: ActualValues; expectedAssignmentVersion: number };

export function parseReview(body: unknown, now: number = Date.now()): ReviewInput {
  const decision = (body as { decision?: unknown } | null)?.decision;
  if (decision === "RETURN") {
    const input = asObject(body, ["decision", "returnReasonCode", "returnComment"]);
    if (!isOneOf(WORK_REPORT_RETURN_REASONS, input.returnReasonCode)) invalid("returnReasonCode", "Choose why the report is returned.");
    const returnComment = optionalText(input.returnComment, "returnComment");
    if (input.returnReasonCode === "OTHER" && returnComment === null) invalid("returnComment", "Explain why the report is returned.");
    return { decision, returnReasonCode: input.returnReasonCode, returnComment };
  }
  if (decision === "APPROVE") {
    const input = asObject(body, ["decision", "outcome", "expectedAssignmentVersion"]);
    const outcome = outcomeOf(input.outcome);
    if (outcome !== "FULL_ATTENDANCE" && outcome !== "PARTIAL_ATTENDANCE") invalid("outcome", "Approving means full or partial attendance.");
    return { decision, outcome, expectedAssignmentVersion: version(input.expectedAssignmentVersion) };
  }
  if (decision === "CORRECT") {
    const input = asObject(body, ["decision", "outcome", "expectedAssignmentVersion", ...VALUE_FIELDS]);
    const outcome = outcomeOf(input.outcome);
    return { decision, outcome, values: valuesFor(outcome, input, now), expectedAssignmentVersion: version(input.expectedAssignmentVersion) };
  }
  return invalid("decision", "decision must be APPROVE, CORRECT or RETURN.");
}

export type AttendanceInput = {
  outcome: AttendanceOutcomeCode;
  values: ActualValues;
  expectedAssignmentVersion: number;
  /** null: no record is expected to exist yet. */
  expectedRecordVersion: number | null;
  correctionReason: CorrectionReasonCode | null;
  correctionComment: string | null;
  confirmTeamLead: boolean;
  /** With confirmTeamLead: the Team Lead the manager saw when confirming (null: nobody). */
  expectedLeadAssignmentId: string | null;
  confirmOverHeadcount: boolean;
};

export function parseAttendance(body: unknown, now: number = Date.now()): AttendanceInput {
  const input = asObject(body, [
    ...VALUE_FIELDS,
    "outcome",
    "expectedAssignmentVersion",
    "expectedRecordVersion",
    "correctionReason",
    "correctionComment",
    "confirmTeamLead",
    "expectedLeadAssignmentId",
    "confirmOverHeadcount",
  ]);
  const outcome = outcomeOf(input.outcome);
  const reason = input.correctionReason ?? null;
  if (reason !== null && !isOneOf(CORRECTION_REASONS, reason)) invalid("correctionReason", "Unknown correction reason.");
  const correctionComment = optionalText(input.correctionComment, "correctionComment");
  if (correctionComment !== null && reason === null) invalid("correctionReason", "A comment belongs to a correction.");
  if (reason === "OTHER" && correctionComment === null) invalid("correctionComment", "Explain the correction.");
  const flag = (value: unknown, field: string) => {
    if (value !== undefined && typeof value !== "boolean") invalid(field, `${field} must be true or false.`);
    return value === true;
  };
  const expectedLead = input.expectedLeadAssignmentId ?? null;
  if (expectedLead !== null && (typeof expectedLead !== "string" || !ID_PATTERN.test(expectedLead))) {
    invalid("expectedLeadAssignmentId", "expectedLeadAssignmentId is not valid.");
  }
  return {
    outcome,
    values: valuesFor(outcome, input, now),
    expectedAssignmentVersion: version(input.expectedAssignmentVersion),
    expectedRecordVersion: input.expectedRecordVersion === null ? null : version(input.expectedRecordVersion),
    correctionReason: reason as CorrectionReasonCode | null,
    correctionComment,
    confirmTeamLead: flag(input.confirmTeamLead, "confirmTeamLead"),
    expectedLeadAssignmentId: expectedLead as string | null,
    confirmOverHeadcount: flag(input.confirmOverHeadcount, "confirmOverHeadcount"),
  };
}

export const ATTENDANCE_QUEUES = ["review", "unrecorded", "recorded"] as const;
export type AttendanceQueue = (typeof ATTENDANCE_QUEUES)[number];

/** `?queue=&cursor=` or, for the own history, `?cursor=`. */
export function parseListQuery(params: URLSearchParams, queues: boolean): { queue: AttendanceQueue; cursor: string | null } {
  const allowed = queues ? ["queue", "cursor"] : ["cursor"];
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length > 1) invalid("query", "Unknown or repeated query parameter.");
  }
  const queue = params.get("queue") ?? "review";
  if (!isOneOf(ATTENDANCE_QUEUES, queue)) invalid("queue", "queue must be review, unrecorded or recorded.");
  const cursor = params.get("cursor");
  if (cursor !== null && !ID_PATTERN.test(cursor)) invalid("cursor", "cursor is not valid.");
  return { queue, cursor };
}
