// Planned and actual working time of one event. Reuses the workload and
// attendance calculations, one person at a time, so that nobody's time is
// counted twice. Pure functions only.
//
//  - Planned: the union of the person's segments (computeEmployeeWorkload), so
//    overlapping assignments and a journey linked to a transport assignment of
//    the event count once.
//  - Actual: the confirmed working minutes, without travel already counted by
//    the person's transport record, and without time two of their records share.

import type { AssignmentFacts } from "../scheduling/assignment-facts";
import { duplicatedTravelMinutes, type RecordFacts } from "../scheduling/attendance";
import { MINUTE_MS } from "../time/business-time";
import { type Interval, measure, subtract, totalLength } from "../time/intervals";
import { computeEmployeeWorkload } from "../workload/calculate";

/** The whole supported scheduling range: an event's hours are not cut by a period. */
export const EVENT_ALWAYS: Interval = { start: Date.UTC(1999, 11, 31), end: Date.UTC(2100, 0, 2) };

/** Working time of an event: per person, then added up. */
export function eventHours(people: Iterable<{ facts: readonly AssignmentFacts[]; records: readonly RecordFacts[] }>) {
  const hours = { plannedMs: 0, confirmedPlannedMs: 0, actualMs: 0, recordedPlannedMs: 0, approximate: false };
  let anyRecord = false;
  for (const { facts, records } of people) {
    hours.plannedMs += plannedEventMs(facts);
    hours.confirmedPlannedMs += plannedEventMs(facts.filter((f) => f.response === "ACCEPTED"));
    if (records.length === 0) continue;
    anyRecord = true;
    const actual = actualEventMs(records);
    hours.actualMs += actual.ms;
    hours.approximate ||= actual.approximate;
    const recorded = new Set(records.map((r) => r.assignmentId));
    hours.recordedPlannedMs += plannedEventMs(facts.filter((f) => recorded.has(f.id)));
  }
  return {
    plannedMs: hours.plannedMs,
    confirmedPlannedMs: hours.confirmedPlannedMs,
    /** null = nothing recorded: unknown, which is not zero. */
    actualMs: anyRecord ? hours.actualMs : null,
    recordedPlannedMs: anyRecord ? hours.recordedPlannedMs : null,
    approximate: hours.approximate,
  };
}

export function plannedEventMs(facts: readonly AssignmentFacts[]): number {
  return facts.length === 0 ? 0 : computeEmployeeWorkload(facts, EVENT_ALWAYS).occupiedMs;
}

/** The parts of the record's time that it counts: the work, and travel no transport record covers. */
function countedSpans(record: RecordFacts, all: readonly RecordFacts[]): Interval[] {
  if (record.actualStartAt === null || record.actualEndAt === null) return [];
  const work = { start: record.actualStartAt, end: record.actualEndAt };
  const legs: Interval[] = [];
  if (record.travelBeforeMinutes > 0) legs.push({ start: work.start - record.travelBeforeMinutes * MINUTE_MS, end: work.start });
  if (record.travelAfterMinutes > 0) legs.push({ start: work.end, end: work.end + record.travelAfterMinutes * MINUTE_MS });
  const driven = record.transport
    ? []
    : all
        .filter((r) => r.transport && r.assignmentId !== record.assignmentId && r.actualStartAt !== null && r.actualEndAt !== null)
        .map((r) => ({ start: r.actualStartAt as number, end: r.actualEndAt as number }));
  return [work, ...legs.flatMap((leg) => subtract(leg, driven))];
}

/**
 * Confirmed actual time of one person. `approximate` is true when records
 * overlap: breaks have no times, so the shared part cannot be split exactly.
 */
export function actualEventMs(records: readonly RecordFacts[]): { ms: number; approximate: boolean } {
  const counted = records.reduce((sum, r) => sum + (r.workingMinutes - duplicatedTravelMinutes(r, records)) * MINUTE_MS, 0);
  const spans = records.flatMap((r) => countedSpans(r, records));
  const shared = totalLength(spans) - measure(spans);
  return { ms: Math.max(0, counted - shared), approximate: shared > 0 };
}
