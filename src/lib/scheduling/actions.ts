// What a viewer may currently do with one scheduled assignment, for the UI
// (docs/SCHEDULING_DESIGN.md §23.33). Pure. Every answer comes from asking the
// lifecycle policy (lib/assignments/lifecycle.ts) a hypothetical question, so
// timing, late flags and status rules are not restated here. These flags only
// decide which controls are shown; each request is checked again by its service.

import { canTransitionProgress, canTransitionResponse, classifyScheduleChange, type LifecycleState } from "@/lib/assignments/lifecycle";
import { MINUTE_MS } from "../time/business-time";
import type { ScheduleInput } from "./effective-time";
import { releasesPlace, type LifecycleActor, type ProgressStatus, type ResponseStatus, type ShiftStatus } from "./types";

export type ActionFacts = {
  status: ProgressStatus;
  response: ResponseStatus;
  shiftStatus: ShiftStatus;
  assigneeActive: boolean;
  schedule: ScheduleInput;
  /** Another assignment already replaces this one. */
  replaced?: boolean;
};

export type AssignmentActions = {
  accept: { late: boolean } | null;
  /** `withdrawal` means an accepted assignment is being given up. */
  decline: { withdrawal: boolean; late: boolean } | null;
  progress: Array<{ to: ProgressStatus; reasonRequired: boolean }>;
  cancel: boolean;
  reassign: boolean;
  changeTiming: boolean;
  adjustEnd: boolean;
  /** Overrides and travel-cover links. */
  decide: boolean;
  lead: boolean;
};

const PROGRESS = ["TODO", "IN_PROGRESS", "DONE"] as const;

export function assignmentActions(facts: ActionFacts, actor: LifecycleActor, now: number): AssignmentActions {
  const state: LifecycleState = { kind: "SCHEDULED", status: facts.status, response: facts.response };
  const isManager = actor === "MANAGER";
  const respond = (target: "ACCEPTED" | "DECLINED") =>
    canTransitionResponse({
      state,
      actor,
      target,
      now,
      schedule: facts.schedule,
      shiftStatus: facts.shiftStatus,
      assigneeActive: facts.assigneeActive,
      decline: { reasonCode: "PERSONAL", comment: null },
      // Conflicts are reported separately; this asks only whether the step itself is possible.
      warnings: [],
      overrides: [],
    });
  const accepted = respond("ACCEPTED");
  const declined = respond("DECLINED");

  const move = (to: ProgressStatus) => canTransitionProgress({ state, actor, to, assigneeActive: facts.assigneeActive });
  const progress: AssignmentActions["progress"] = [];
  for (const to of PROGRESS) {
    if (to === facts.status) continue;
    const decision = move(to);
    if (decision.ok && decision.changed) progress.push({ to, reasonRequired: false });
    else if (!decision.ok && decision.code === "REASON_REQUIRED") progress.push({ to, reasonRequired: true });
  }

  const cancellation = isManager ? move("CANCELLED") : null;
  const open = !releasesPlace(facts.status) && facts.response !== "DECLINED";
  const planned = facts.shiftStatus === "PLANNED";

  // Would moving the end by a minute be allowed, as a timing change or as the ongoing-end operation?
  const later = { ...facts.schedule, plannedEnd: facts.schedule.plannedEnd + MINUTE_MS };
  const change = (allowOngoingEndAdjustment: boolean) =>
    classifyScheduleChange({ state, previous: facts.schedule, next: later, now, allowOngoingEndAdjustment });
  const asTiming = change(false);
  const asEnd = change(true);

  return {
    accept: accepted.ok ? { late: accepted.lateAcceptance } : null,
    decline: declined.ok ? { withdrawal: declined.withdrawal, late: declined.lateWithdrawal } : null,
    progress,
    cancel: cancellation !== null && !cancellation.ok && cancellation.code === "REASON_REQUIRED",
    reassign: isManager && planned && !releasesPlace(facts.status) && facts.status !== "DONE" && !facts.replaced,
    changeTiming: isManager && planned && open && asTiming.ok && !asTiming.blocked && asTiming.effect !== "SKIP_TERMINAL",
    adjustEnd: isManager && planned && open && asEnd.ok && asEnd.effect === "ONGOING_END_ADJUST",
    decide: isManager && open && facts.status !== "DONE",
    lead: isManager && planned && open && facts.status !== "DONE" && facts.assigneeActive,
  };
}
