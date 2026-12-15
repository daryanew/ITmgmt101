// Half-open time intervals [start, end) in epoch milliseconds.
//
// Pure functions only. Inputs are never mutated: functions that sort work on a
// copy. Because intervals are half-open, two intervals where one ends exactly
// when the other starts do NOT overlap.

export type Interval = { start: number; end: number };

/** A valid interval has whole-millisecond bounds and a positive length. */
export function isValidInterval(value: unknown): value is Interval {
  if (typeof value !== "object" || value === null) return false;
  const { start, end } = value as Partial<Interval>;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && (end as number) > (start as number);
}

export function validateInterval(value: unknown): { ok: true; value: Interval } | { ok: false; error: string } {
  if (typeof value !== "object" || value === null) return { ok: false, error: "Interval is required." };
  const { start, end } = value as Partial<Interval>;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return { ok: false, error: "Interval bounds must be whole milliseconds." };
  if ((end as number) <= (start as number)) return { ok: false, error: "End must be after start." };
  return { ok: true, value: { start: start as number, end: end as number } };
}

export function length(interval: Interval): number {
  return interval.end - interval.start;
}

/** True when the intervals share at least one instant (adjacent intervals do not overlap). */
export function overlaps(a: Interval, b: Interval): boolean {
  return a.start < b.end && b.start < a.end;
}

/** The common part of two intervals, or null when they do not overlap. */
export function intersection(a: Interval, b: Interval): Interval | null {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  return end > start ? { start, end } : null;
}

/** Clips an interval to a period; null when nothing is left. */
export function clip(interval: Interval, period: Interval): Interval | null {
  return intersection(interval, period);
}

function sortedCopy(intervals: readonly Interval[]): Interval[] {
  return intervals.map((i) => ({ start: i.start, end: i.end })).sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Union of intervals as sorted, non-overlapping, non-adjacent intervals. */
export function union(intervals: readonly Interval[]): Interval[] {
  const merged: Interval[] = [];
  for (const current of sortedCopy(intervals)) {
    const last = merged[merged.length - 1];
    if (last && current.start <= last.end) {
      if (current.end > last.end) last.end = current.end;
    } else {
      merged.push(current);
    }
  }
  return merged;
}

/** Sum of lengths, counting overlaps more than once. */
export function totalLength(intervals: readonly Interval[]): number {
  return intervals.reduce((sum, i) => sum + length(i), 0);
}

/** Length of the union (overlaps counted once). */
export function measure(intervals: readonly Interval[]): number {
  return totalLength(union(intervals));
}

/** Parts of `interval` not covered by any of `cut`. */
export function subtract(interval: Interval, cut: readonly Interval[]): Interval[] {
  const pieces: Interval[] = [];
  let cursor = interval.start;
  for (const c of union(cut)) {
    if (c.end <= cursor) continue;
    if (c.start >= interval.end) break;
    if (c.start > cursor) pieces.push({ start: cursor, end: c.start });
    cursor = Math.max(cursor, c.end);
    if (cursor >= interval.end) break;
  }
  if (cursor < interval.end) pieces.push({ start: cursor, end: interval.end });
  return pieces;
}

/**
 * Total time covered by at least `k` intervals at once (sweep line).
 * With k = 2 this is the unique clock time during which overlaps exist.
 */
export function coverageAtLeast(intervals: readonly Interval[], k: number): number {
  if (!Number.isSafeInteger(k) || k < 1) throw new RangeError("k must be a positive integer.");
  const events: Array<[number, number]> = [];
  for (const i of intervals) {
    events.push([i.start, 1], [i.end, -1]);
  }
  // At equal times process ends (-1) before starts (+1): intervals are half-open.
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let depth = 0;
  let covered = 0;
  let previous = 0;
  for (const [time, delta] of events) {
    if (depth >= k) covered += time - previous;
    depth += delta;
    previous = time;
  }
  return covered;
}
