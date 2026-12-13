"use client";

// The employee's own shifts. Buttons come from the server's action flags, and
// every write is checked there again.

import Link from "next/link";
import { useState } from "react";
import { ActionResult, ConfirmDialog, EmptyState, MorePages, Facts, Flag, PageTitle, Panel, ProgressPill, Query, ResponseBadge } from "@/components/ui";
import { useAction, useData, usePages, type ActionState } from "@/components/ui/data";
import { EmployeeAttendancePanel, ReportsToSend } from "@/components/scheduling/attendance-employee";
import { DeclineDialog, sendAccept } from "@/components/scheduling/respond-dialogs";
import { api } from "@/lib/client/api";
import { formatDuration, formatRange, formatTime, label, startOfDay, today, wallTime } from "@/lib/client/format";
import type { CrewMember, OwnAssignment, OwnAssignmentDetail, OwnDetails, OwnEvent, OwnSchedule, TravelCover } from "@/lib/client/types";
import { specializationLabel } from "@/lib/employees/specializations";

const COVER = { CONFIRMED: "Transport confirmed", UNCONFIRMED: "Transport not yet confirmed", INVALID: "Transport needs checking: ask a manager" } as const;
const PROGRESS = { IN_PROGRESS: "Start work", DONE: "Mark as done", TODO: "I have not started" } as Record<string, string>;

const before = (iso: string, minutes: number) => new Date(new Date(iso).getTime() - minutes * 60_000).toISOString();

function Notes({ assignment: a, details }: { assignment: OwnAssignment; details: OwnDetails | undefined }) {
  const cover: TravelCover = details?.travelCover ?? { before: null, after: null };
  const states = [cover.before, cover.after];
  return (
    <>
      {details?.reconfirmation && a.responseStatus === "PENDING" && (
        <p className="note-box">
          The time changed. Please answer again.
          <br />
          Before: {formatRange(details.reconfirmation.previousStartsAt, details.reconfirmation.previousEndsAt)}
          <br />
          Now: {formatRange(a.plannedStartAt, a.plannedEndAt)}
        </p>
      )}
      {details?.event?.status === "CANCELLED" && details.event.stillExpected && (
        <p className="note-box">
          <strong>The event was cancelled, but this shift still goes ahead.</strong>{" "}
          {a.responseStatus === "ACCEPTED" ? "You are still expected." : "Please answer."}
        </p>
      )}
      <span className="row">
        {details?.event?.status === "CANCELLED" && <Flag tone="bad">Event cancelled</Flag>}
        {details?.event?.status === "DRAFT" && <Flag>Event not confirmed yet</Flag>}
        {a.shift.status === "CANCELLED" && <Flag tone="bad">Shift cancelled</Flag>}
        {a.isTeamLead && <Flag tone="info">You are Team Lead</Flag>}
        {states.includes("INVALID") && <Flag tone="bad">{COVER.INVALID}</Flag>}
        {states.includes("UNCONFIRMED") && <Flag>{COVER.UNCONFIRMED}</Flag>}
        {a.lateAcceptance && <Flag tone="info">Late acceptance</Flag>}
        {a.lateWithdrawal && <Flag tone="info">Late withdrawal</Flag>}
        {a.responseSource === "MANAGER_ON_BEHALF" && <span className="muted">Recorded by a manager</span>}
      </span>
      {a.status === "CANCELLED" && <p>Cancelled.{a.cancelReason && ` Reason: ${a.cancelReason}`}</p>}
    </>
  );
}

/** The outcome of an answer. It outlives the card, which may leave the list. */
function Outcome({ action }: { action: ActionState }) {
  return (
    <div className="outcome">
      <ActionResult action={action} />
      {action.error?.code === "ACCEPTANCE_GATED" && <p className="note-box">Open the assignment details to see what blocks it.</p>}
    </div>
  );
}

/** Accept, decline or withdraw, and progress. */
function Buttons({ assignment: a, details, action }: { assignment: OwnAssignment; details: OwnDetails; action: ActionState }) {
  const [declining, setDeclining] = useState(false);
  const [asking, setAsking] = useState<{ to: string } | null>(null);
  const { accept, decline, progress } = details.actions;
  const send = (status: string, reason: string) =>
    action.run(() => api.post(`/api/assignments/${a.id}/progress`, { status, expectedVersion: a.version, ...(reason ? { reason } : {}) }), "Saved.");

  return (
    <>
      {accept?.late && <p className="note-box">The start time has passed. Accepting is recorded as late; there is no penalty.</p>}
      <div className="big-actions">
        {accept && (
          <button className="button-primary" disabled={action.pending} onClick={() => void sendAccept(action, a)} type="button">
            {action.pending ? "Saving…" : "Accept"}
          </button>
        )}
        {decline && (
          <button
            className="button-secondary"
            disabled={action.pending}
            onClick={() => {
              action.clear();
              setDeclining(true);
            }}
            type="button"
          >
            {decline.withdrawal ? "Withdraw" : "Decline"}
          </button>
        )}
        {progress.map((p) => (
          <button className="button-secondary" disabled={action.pending} key={p.to} onClick={() => (p.reasonRequired ? setAsking(p) : void send(p.to, ""))} type="button">
            {PROGRESS[p.to] ?? label(p.to)}
          </button>
        ))}
      </div>
      {declining && decline && <DeclineDialog action={action} late={decline.late} onClose={() => setDeclining(false)} target={a} withdrawal={decline.withdrawal} />}
      {asking && (
        <ConfirmDialog
          confirm="Save"
          onClose={() => setAsking(null)}
          onConfirm={async (reason) => {
            if (await send(asking.to, reason)) setAsking(null);
          }}
          pending={action.pending}
          reason={{ label: "Reason", hint: "Managers will read this. Do not include medical or other sensitive information.", required: true }}
          title={PROGRESS[asking.to] ?? "Change progress"}
        >
          <ActionResult action={action} />
        </ConfirmDialog>
      )}
    </>
  );
}

/** `action` shows the answer buttons. */
export function AssignmentCard({ assignment: a, details, action }: { assignment: OwnAssignment; details: OwnDetails | undefined; action?: ActionState }) {
  return (
    <li className="item">
      <div className="row spread">
        <h3>
          <Link href={`/my/assignments/${a.id}`}>{a.shift.title}</Link>
        </h3>
        <span className="row">
          {a.status !== "CANCELLED" && <ResponseBadge response={a.responseStatus} />}
          <ProgressPill status={a.status} />
        </span>
      </div>
      <p>
        {formatRange(a.plannedStartAt, a.plannedEndAt)}
        {a.shift.locationLabel && ` · ${a.shift.locationLabel}`}
      </p>
      {details?.event && <p>Event: {details.event.name}</p>}
      {a.dutySpecialization && <p className="muted">{specializationLabel(a.dutySpecialization)}</p>}
      <Notes assignment={a} details={details} />
      {action && details && <Buttons action={action} assignment={a} details={details} />}
      <Link className="text-link" href={`/my/assignments/${a.id}`}>
        Details
      </Link>
    </li>
  );
}

export function EmployeeHome() {
  // Every page: an assignment waiting for an answer must not be left out.
  const query = usePages<OwnSchedule>(`/api/me/schedule?from=${startOfDay(today())}`, true);
  const action = useAction();
  return (
    <div className="stack">
      <Query query={query}>
        {({ pages }) => {
          const data = {
            assignments: pages.flatMap((p) => p.assignments),
            details: Object.assign({}, ...pages.map((p) => p.details)) as OwnSchedule["details"],
          };
          const open = data.assignments.filter((a) => a.status !== "CANCELLED");
          const pending = open.filter((a) => a.responseStatus === "PENDING" && (data.details[a.id]?.actions.accept || data.details[a.id]?.actions.decline));
          const next = open.find((a) => a.responseStatus === "ACCEPTED" && a.status !== "DONE" && a.status !== "NOT_PERFORMED" && a.shift.status !== "CANCELLED");
          return (
            <>
              <Panel title={`Needs your answer (${pending.length})`}>
                {pending.length === 0 ? (
                  <EmptyState>Nothing is waiting for your answer.</EmptyState>
                ) : (
                  <ul className="plain-list">
                    {pending.map((a) => (
                      <AssignmentCard action={action} assignment={a} details={data.details[a.id]} key={a.id} />
                    ))}
                  </ul>
                )}
              </Panel>
              <Panel
                actions={
                  <Link className="text-link" href="/my/schedule">
                    Full schedule
                  </Link>
                }
                title="Next shift"
              >
                {next ? (
                  <ul className="plain-list">
                    <AssignmentCard action={action} assignment={next} details={data.details[next.id]} />
                  </ul>
                ) : (
                  <EmptyState>No accepted shift ahead.</EmptyState>
                )}
              </Panel>
            </>
          );
        }}
      </Query>
      <MorePages auto query={query} />
      <ReportsToSend />
      <Outcome action={action} />
    </div>
  );
}

export function MySchedule() {
  const [past, setPast] = useState(false);
  const [cursor, setCursor] = useState("");
  const query = useData<OwnSchedule>(`/api/me/schedule?${past ? "to" : "from"}=${startOfDay(today())}${cursor ? `&cursor=${cursor}` : ""}`);
  const choose = (value: boolean) => {
    setPast(value);
    setCursor("");
  };
  return (
    <>
      <PageTitle eyebrow="MY SCHEDULE" title={past ? "Past shifts" : "Upcoming shifts"} />
      <div className="toolbar">
        <div aria-label="Which shifts" className="segmented" role="group">
          <button aria-pressed={!past} onClick={() => choose(false)} type="button">
            Upcoming
          </button>
          <button aria-pressed={past} onClick={() => choose(true)} type="button">
            Past
          </button>
        </div>
      </div>
      <Query query={query}>
        {(data) => (
          <>
            {data.assignments.length === 0 ? (
              <EmptyState>{past ? "No past shifts." : "No upcoming shifts."}</EmptyState>
            ) : (
              <ul className="plain-list">
                {data.assignments.map((a) => (
                  <AssignmentCard assignment={a} details={data.details[a.id]} key={a.id} />
                ))}
              </ul>
            )}
            <div className="form-actions centered">
              {cursor && (
                <button className="button-secondary" onClick={() => setCursor("")} type="button">
                  Back to the start
                </button>
              )}
              {data.nextCursor && (
                <button className="button-secondary" onClick={() => setCursor(data.nextCursor as string)} type="button">
                  Next page
                </button>
              )}
            </div>
          </>
        )}
      </Query>
    </>
  );
}

function Crew({ shiftId }: { shiftId: string }) {
  const query = useData<{ crew: CrewMember[] }>(`/api/shifts/${shiftId}/crew`);
  return (
    <Panel title="Crew">
      <Query query={query}>
        {(data) => (
          <ul className="plain-list">
            {data.crew.map((member, i) => (
              <li className="item" key={i}>
                <p>
                  <strong>{member.displayName}</strong>
                  {member.isTeamLead && " · Team Lead"}
                  {member.dutySpecialization && ` · ${specializationLabel(member.dutySpecialization)}`}
                </p>
              </li>
            ))}
            {!data.crew.some((m) => m.isTeamLead) && <li className="muted">No Team Lead yet.</li>}
          </ul>
        )}
      </Query>
    </Panel>
  );
}

/** What an employee may know about the event of their assignment. */
function EventFacts({ event }: { event: OwnEvent }) {
  return (
    <Panel title="Event">
      <Facts
        items={[
          ["Name", event.name],
          ["Type", label(event.type)],
          ["Event status", event.status === "DRAFT" ? "Not confirmed yet" : label(event.status)],
          ["Venue", event.venue],
          event.address ? ["Address", event.address] : null,
          ["Event time", formatRange(event.plannedStartAt, event.plannedEndAt)],
          ["Responsible manager", event.managerName],
          event.description ? ["Description", event.description] : null,
          event.technicalRequirements ? ["Technical requirements", event.technicalRequirements] : null,
        ]}
      />
    </Panel>
  );
}

export function MyAssignment({ assignmentId }: { assignmentId: string }) {
  const query = useData<OwnAssignmentDetail>(`/api/me/assignments/${assignmentId}`);
  const action = useAction();
  return (
    <Query query={query}>
      {(data) => {
        const a = data.assignment;
        const leave = before(a.plannedStartAt, a.travelBeforeMinutes);
        return (
          <>
            <PageTitle
              detail={
                <>
                  {a.status !== "CANCELLED" && <ResponseBadge response={a.responseStatus} />}
                  <ProgressPill status={a.status} />
                </>
              }
              eyebrow="ASSIGNMENT"
              title={a.shift.title}
            >
              <Link className="button-secondary" href="/my/schedule">
                My schedule
              </Link>
            </PageTitle>
            <div className="stack">
              <Notes assignment={a} details={data} />
              {data.acceptanceBlockedBy.length > 0 && (
                <div className="error-box">
                  <p>You cannot accept this yet:</p>
                  <ul>
                    {data.acceptanceBlockedBy.map((block, i) => (
                      <li key={i}>
                        {block.type === "OVERLAP" && block.relatedId ? (
                          <Link className="text-link" href={`/my/assignments/${block.relatedId}`}>
                            It overlaps other work you accepted
                          </Link>
                        ) : block.type === "UNAVAILABLE" ? (
                          <Link className="text-link" href="/my/availability">
                            It overlaps your declared time off
                          </Link>
                        ) : (
                          label(block.type)
                        )}
                      </li>
                    ))}
                  </ul>
                  <p>Change that, decline this, or ask a manager.</p>
                </div>
              )}
              <Buttons action={action} assignment={a} details={data} />
              <Outcome action={action} />
              <EmployeeAttendancePanel attendance={data.attendance} />
              {data.event && <EventFacts event={data.event} />}
              <Panel title="When and where">
                <Facts
                  items={[
                    ["Work", formatRange(a.plannedStartAt, a.plannedEndAt)],
                    a.travelBeforeMinutes ? ["Travel before", `${formatDuration(a.travelBeforeMinutes * 60_000)}, from ${formatTime(leave)}`] : null,
                    a.travelAfterMinutes
                      ? ["Travel after", `${formatDuration(a.travelAfterMinutes * 60_000)}, until ${wallTime(before(a.plannedEndAt, -a.travelAfterMinutes)).slice(11)}`]
                      : null,
                    data.travelCover.before ? ["Transport to the venue", COVER[data.travelCover.before]] : null,
                    data.travelCover.after ? ["Transport back", COVER[data.travelCover.after]] : null,
                    ["Location", a.shift.locationLabel ?? "Not set"],
                    ["Your duty", a.dutySpecialization ? specializationLabel(a.dutySpecialization) : "No specific duty"],
                    a.declineReasonCode ? ["Your reason", `${label(a.declineReasonCode)}${a.declineComment ? `: ${a.declineComment}` : ""}`] : null,
                    a.acknowledgedWarnings.length ? ["Acknowledged by a manager", a.acknowledgedWarnings.map((w) => label(w.warningType)).join(", ")] : null,
                  ]}
                />
              </Panel>
              {a.status !== "CANCELLED" && a.responseStatus !== "DECLINED" && <Crew shiftId={a.shiftId} />}
            </div>
          </>
        );
      }}
    </Query>
  );
}
