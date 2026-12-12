// Audit integration for scheduling (docs/SCHEDULING_DESIGN.md §14).
//
// Uses the existing recordAudit (src/lib/auth/authorize.ts): one AuditEvent per
// business change, written with the transaction client inside the same
// transaction, attributed to the user who actually acted.
//
// Additional rules for scheduling:
//  - Only the approved action names (§14) can be written.
//  - Metadata holds codes, ids, numbers, booleans and ISO timestamps only -
//    never free text (reasons, comments, notes stay in their own columns and
//    out of the audit log). Per-action key allowlists keep the shape stable.
//  - ONE approved exception (2026-12-12): the mandatory reason for completing
//    never-started work (N9, managers) and for resetting work (N11, assignee
//    or manager) has no column of its own, so `reason` of exactly those two
//    actions is free text. No API returns audit records.
//  - The AuditEvent INSERT references the actor (AuditEvent.actorId -> User),
//    so the actor's User row must already be locked by the transaction's single
//    User lock statement (Stage 3.0 deadlock finding, §15). This is asserted
//    before writing.

import { recordAudit, recordAuditMany, type AuthenticatedUser } from "@/lib/auth/authorize";
import { type ErrorDetails, isStructuredDetails } from "./errors";
import type { LockSession } from "./locks";

/** Approved scheduling audit actions and the metadata keys each may carry (§14). */
export const SCHEDULING_AUDIT_ACTIONS = {
  "shift.create": ["status", "kind", "startsAt", "endsAt", "headcount", "requirementCodes"],
  "shift.update": ["fields", "version", "requirementCodes", "quantitiesBefore", "quantitiesAfter", "headcountBefore", "headcountAfter", "startsAtBefore", "endsAtBefore", "startsAtAfter", "endsAtAfter"],
  "shift.cancel": ["cancelledAssignmentIds", "version"],
  "shift.long_duration_ack": ["startsAt", "endsAt"],
  "assignment.create": ["shiftId", "assigneeId", "dutySpecialization", "isTeamLead", "warningTypes"],
  "assignment.respond": ["from", "to", "source", "reasonCode", "withdrawal", "lateWithdrawal", "lateAcceptance"],
  "assignment.status_change": ["from", "to"],
  "assignment.progress_correction": ["from", "to", "reason"],
  "assignment.manager_complete": ["from", "to", "reason"],
  "assignment.cancel": ["from", "shiftId", "viaShiftCancel"],
  "assignment.reassign": ["replacedAssignmentId", "newAssignmentId", "fromAssigneeId", "toAssigneeId"],
  "assignment.reschedule": ["shiftId", "effect", "previousResponse", "previousResponseSource", "previousRespondedAt", "previousRespondedById", "previousStartsAt", "previousEndsAt"],
  "assignment.lead_change": ["shiftId", "previousLeadAssignmentId", "newLeadAssignmentId"],
  "assignment.travel_cover": ["side", "coveredById", "previousCoveredById"],
  "scheduling.override": ["warningType", "relatedId"],
  "availability.create": ["userId", "reason", "startsAt", "endsAt"],
  "availability.update": ["userId", "reason", "startsAt", "endsAt"],
  "availability.delete": ["userId"],
} as const satisfies Record<string, readonly string[]>;
export type SchedulingAuditAction = keyof typeof SCHEDULING_AUDIT_ACTIONS;

export const SCHEDULING_AUDIT_ENTITY_TYPES = ["Shift", "Assignment", "SchedulingOverride", "EmployeeUnavailability"] as const;
export type SchedulingAuditEntityType = (typeof SCHEDULING_AUDIT_ENTITY_TYPES)[number];

export type SchedulingAuditEntry = {
  action: SchedulingAuditAction;
  entityType: SchedulingAuditEntityType;
  entityId: string;
  metadata?: ErrorDetails;
};

export class AuditPolicyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "AuditPolicyError";
    this.code = code;
  }
}

/** Throws AuditPolicyError when the entry is not an approved, structured scheduling audit record. */
export function validateSchedulingAuditEntry(entry: SchedulingAuditEntry): void {
  if (!Object.hasOwn(SCHEDULING_AUDIT_ACTIONS, entry.action)) {
    throw new AuditPolicyError("UNKNOWN_ACTION", `Audit action ${String(entry.action)} is not an approved scheduling action.`);
  }
  if (!(SCHEDULING_AUDIT_ENTITY_TYPES as readonly string[]).includes(entry.entityType)) {
    throw new AuditPolicyError("UNKNOWN_ENTITY", "Unknown audit entity type.");
  }
  if (typeof entry.entityId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(entry.entityId)) {
    throw new AuditPolicyError("INVALID_ENTITY_ID", "Audit entity id is invalid.");
  }
  if (entry.metadata === undefined) return;
  let structured: unknown = entry.metadata;
  if (entry.action === "assignment.progress_correction" || entry.action === "assignment.manager_complete") {
    const { reason, ...rest } = entry.metadata;
    if (reason !== undefined && (typeof reason !== "string" || !reason.trim() || reason.length > 500)) {
      throw new AuditPolicyError("FREE_TEXT_METADATA", "The audit reason must be text of at most 500 characters.");
    }
    structured = rest;
  }
  if (!isStructuredDetails(structured)) {
    throw new AuditPolicyError("FREE_TEXT_METADATA", "Audit metadata may contain only codes, ids, numbers, booleans and timestamps.");
  }
  const allowed = SCHEDULING_AUDIT_ACTIONS[entry.action] as readonly string[];
  for (const key of Object.keys(entry.metadata)) {
    if (!allowed.includes(key)) throw new AuditPolicyError("UNKNOWN_METADATA_KEY", `Metadata key ${key} is not allowed for ${entry.action}.`);
  }
}

/**
 * Writes one scheduling audit record in the current transaction. The actor's
 * User row must be locked by `locks` (implicit FK lock protection).
 */
export async function recordSchedulingAudit(
  locks: LockSession,
  actor: Pick<AuthenticatedUser, "id">,
  entry: SchedulingAuditEntry,
): Promise<void> {
  validateSchedulingAuditEntry(entry);
  locks.assertUsersLocked([actor.id], `audit ${entry.action}`);
  await recordAudit(locks.tx as unknown as Parameters<typeof recordAudit>[0], actor, {
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    metadata: entry.metadata as Record<string, string | number | boolean | null | Array<string | number | boolean | null>> | undefined,
  });
}

/** Several scheduling audit records in one insert, with the same rules as recordSchedulingAudit. */
export async function recordSchedulingAudits(
  locks: LockSession,
  actor: Pick<AuthenticatedUser, "id">,
  entries: readonly SchedulingAuditEntry[],
): Promise<void> {
  for (const entry of entries) validateSchedulingAuditEntry(entry);
  locks.assertUsersLocked([actor.id], "audit batch");
  await recordAuditMany(
    locks.tx as unknown as Parameters<typeof recordAuditMany>[0],
    actor,
    entries.map((entry) => ({
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      metadata: entry.metadata as Record<string, string | number | boolean | null | Array<string | number | boolean | null>> | undefined,
    })),
  );
}
