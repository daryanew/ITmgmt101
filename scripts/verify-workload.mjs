// Automated checks for the Stage 1 scheduling core: business time, intervals,
// travel, conflicts and overrides, lifecycle policy and workload calculation.
//
// Run with: npm run verify:workload   (PowerShell: npm.cmd run verify:workload)
// Requires Node.js 22.18+ (imports TypeScript files directly).
//
// Pure checks only: no server, no database, no network, no file writes. The
// script re-runs itself in child processes with different machine time zones
// (TZ=UTC, America/New_York, Asia/Tokyo) and verifies identical results.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";

// Allow extensionless relative imports between the TypeScript source files.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !path.extname(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const bt = await import("../src/lib/time/business-time.ts");
const iv = await import("../src/lib/time/intervals.ts");
const et = await import("../src/lib/scheduling/effective-time.ts");
const cf = await import("../src/lib/scheduling/conflicts.ts");
const lc = await import("../src/lib/assignments/lifecycle.ts");
const wl = await import("../src/lib/workload/calculate.ts");
const ty = await import("../src/lib/scheduling/types.ts");
const af = await import("../src/lib/scheduling/assignment-facts.ts");
const { isAllowedTransition } = await import("../src/lib/assignments/validation.ts");

const IS_CHILD = process.argv.includes("--child");
const results = [];
const digestParts = [];

/** rule = business-rule id used for the coverage matrix. */
function check(rule, name, condition, detail = "") {
  results.push({ rule, name, ok: Boolean(condition), detail });
}
/** Records a computed value into the time-zone-independence digest. */
function rec(label, value) {
  digestParts.push([label, value]);
  return value;
}
function throws(fn) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

const M = 60_000;
const H = 60 * M;
const D = 24 * H;

/** Business wall time (Asia/Tashkent) -> epoch ms; throws on a bad fixture. */
function T(s) {
  const r = bt.parseBusinessDateTime(s);
  if (!r.ok) throw new Error(`Bad fixture ${s}: ${r.error}`);
  return r.value;
}
function DATE(s) {
  const r = bt.parseBusinessDate(s);
  if (!r.ok) throw new Error(`Bad fixture ${s}: ${r.error}`);
  return r.value;
}
const sched = (start, end, tb = 0, ta = 0) => ({ plannedStart: T(start), plannedEnd: T(end), travelBeforeMinutes: tb, travelAfterMinutes: ta });
const fact = (id, schedule, o = {}) => ({
  id,
  assigneeId: "u1",
  kind: "SCHEDULED",
  status: "TODO",
  response: "ACCEPTED",
  shiftKind: "OPERATION",
  complexity: "MEDIUM",
  schedule,
  ...o,
});
const legacy = (id, status) => ({ id, assigneeId: "u1", kind: "LEGACY", status, response: "NOT_REQUIRED", shiftKind: null, complexity: null, schedule: null });
const dayOf = (s) => bt.businessDayPeriod(DATE(s));
const S = (status, response, kind = "SCHEDULED") => ({ kind, status, response });

// =============================================================================
// 1. Business time (D2) and supported range
// =============================================================================

check("D2-TZ", "Tashkent wall time converts to UTC with +05:00", T("2026-12-20T09:00") === Date.UTC(2026, 11, 20, 4, 0));
check("D2-TZ", "datetime-local with seconds accepted", T("2026-12-20T09:00:30") === Date.UTC(2026, 11, 20, 4, 0, 30));
check("D2-TZ", "parseInstant with Z equals the wall-time value", bt.parseInstant("2026-12-20T04:00:00.000Z").value === T("2026-12-20T09:00"));
check("D2-TZ", "parseInstant with +05:00 offset", bt.parseInstant("2026-12-20T09:00+05:00").value === T("2026-12-20T09:00"));
check("D2-TZ", "parseInstant without an offset is rejected (ambiguous)", !bt.parseInstant("2026-12-20T09:00").ok);
check("D2-TZ", "wall-time parser rejects Z / offsets (ambiguous)", !bt.parseBusinessDateTime("2026-12-20T09:00Z").ok && !bt.parseBusinessDateTime("2026-12-20T09:00+05:00").ok);
for (const bad of ["2026-02-30T10:00", "2026-13-01T00:00", "2026-12-20T24:00", "2026-12-20T10:60", "2026-12-20 10:00", "2026-12-20", "20-12-2026T10:00", "", "1999-12-31T23:59", "2100-01-01T00:00"]) {
  check("D2-INPUT", `invalid date/time rejected: "${bad}"`, !bt.parseBusinessDateTime(bad).ok);
}
for (const bad of [12345, null, undefined, new Date(), {}]) {
  check("D2-INPUT", `non-string date/time rejected: ${Object.prototype.toString.call(bad)}`, !bt.parseBusinessDateTime(bad).ok);
}
check("D2-INPUT", "toInstant rejects NaN dates", !bt.toInstant(new Date("invalid")).ok);
check("D2-INPUT", "toInstant rejects fractional milliseconds", !bt.toInstant(1.5).ok);
check("D2-INPUT", "toInstant rejects instants outside the supported range", !bt.toInstant(Date.UTC(1990, 0, 1)).ok && !bt.toInstant(Date.UTC(2101, 0, 1)).ok);
check("D2-INPUT", "toInstant accepts a valid Date", bt.toInstant(new Date(T("2026-12-20T09:00"))).value === T("2026-12-20T09:00"));
check("D2-INPUT", "leap day 2028-02-29 valid", bt.parseBusinessDate("2028-02-29").ok && bt.parseBusinessDateTime("2028-02-29T10:00").ok);
check("D2-INPUT", "non-leap 2026-02-29 rejected", !bt.parseBusinessDate("2026-02-29").ok);
check("D2-INPUT", "2100 is not a leap-year special case (2100-02-29 out of range anyway)", !bt.parseBusinessDate("2100-02-29").ok);
check("D2-RANGE", "first supported instant is 2000-01-01 00:00 Tashkent", rec("rangeStart", bt.SUPPORTED_START_MS) === Date.UTC(1999, 11, 31, 19, 0));
check("D2-RANGE", "range end boundary is 2100-01-01 00:00 Tashkent", rec("rangeEnd", bt.SUPPORTED_END_MS) === Date.UTC(2099, 11, 31, 19, 0));
check("D2-RANGE", "businessDateOf rejects the end boundary and out-of-range instants", throws(() => bt.businessDateOf(bt.SUPPORTED_END_MS)) && throws(() => bt.businessDateOf(bt.SUPPORTED_START_MS - 1)));
check("D2-TZ", "an instant at 19:00Z belongs to the next Tashkent day",
  bt.formatBusinessDate(bt.businessDateOf(Date.UTC(2026, 11, 20, 19, 0))) === "2026-12-21");
check("D2-TZ", "formatBusinessDateTime round-trips", bt.formatBusinessDateTime(T("2026-12-20T23:45")) === "2026-12-20T23:45" && bt.formatBusinessDateTime(T("2026-12-20T23:45:07")) === "2026-12-20T23:45:07");

// Cross-check the fixed UTC+5 offset against IANA tzdata across the supported range.
{
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: bt.BUSINESS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const viaIntl = (ms) => {
    const p = Object.fromEntries(formatter.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  };
  let mismatches = 0;
  let samples = 0;
  for (let year = 2000; year <= 2099; year += 1) {
    for (const month of [0, 2, 3, 5, 8, 9, 10, 11]) {
      for (const utcHour of [0, 18, 19, 23]) {
        const ms = Date.UTC(year, month, 15, utcHour, 30);
        samples += 1;
        if (viaIntl(ms) !== bt.formatBusinessDateTime(ms)) mismatches += 1;
      }
    }
  }
  // Last whole minute of the range (the comparison is at minute precision).
  for (const ms of [bt.SUPPORTED_START_MS, bt.SUPPORTED_END_MS - M]) {
    samples += 1;
    if (viaIntl(ms) !== bt.formatBusinessDateTime(ms)) mismatches += 1;
  }
  check("D2-IANA", `fixed UTC+5 agrees with IANA Asia/Tashkent at ${samples} sampled instants 2000-2099`, mismatches === 0, `${mismatches} mismatches`);
  // Informational: show that history differs (not a pass/fail rule).
  if (!IS_CHILD) {
    const historic = viaIntl(Date.UTC(1990, 6, 1, 0, 0));
    console.log(`(info) IANA Asia/Tashkent at 1990-07-01T00:00Z = ${historic}; fixed UTC+5 would give 1990-07-01T05:00. Dates before 2000 are rejected.`);
  }
}

// =============================================================================
// 2. Reporting periods (day, Monday week, month, year, leap year, N7 window)
// =============================================================================

{
  const day = rec("day", dayOf("2026-12-20"));
  check("D2-PERIOD", "day boundary [00:00, next 00:00)", day.start === T("2026-12-20T00:00") && day.end === T("2026-12-21T00:00"));
  check("D2-PERIOD", "periodContaining(day) at 23:59:59 stays in the same day", bt.periodContaining("day", T("2026-12-20T23:59:59")).start === day.start);
  check("D2-PERIOD", "periodContaining(day) at 00:00 starts the next day", bt.periodContaining("day", T("2026-12-21T00:00")).start === day.end);
  check("D2-PERIOD", "2026-12-20 is a Sunday (ISO day 7)", bt.businessDayOfWeek(DATE("2026-12-20")) === 7);
  const week = rec("week", bt.businessWeekPeriod(DATE("2026-12-20")));
  check("D2-PERIOD", "Monday-start week of Sunday 2026-12-20 is 12-14..12-20", week.start === T("2026-12-14T00:00") && week.end === T("2026-12-21T00:00") && week.firstDate === "2026-12-14" && week.lastDate === "2026-12-20");
  check("D2-PERIOD", "Monday 2026-12-21 starts a new week", bt.businessWeekPeriod(DATE("2026-12-21")).start === T("2026-12-21T00:00"));
  const yearWeek = rec("yearWeek", bt.businessWeekPeriod(DATE("2026-12-31")));
  check("D2-PERIOD", "week crossing the year boundary 2026-12-28..2027-01-03", yearWeek.firstDate === "2026-12-28" && yearWeek.lastDate === "2027-01-03" && yearWeek.end - yearWeek.start === 7 * D);
  const dec = rec("dec", bt.businessMonthPeriod(DATE("2026-12-20")));
  check("D2-PERIOD", "month boundary and year boundary (December -> January)", dec.start === T("2026-12-01T00:00") && dec.end === T("2027-01-01T00:00"));
  const feb28 = bt.businessMonthPeriod(DATE("2026-02-10"));
  const feb29 = bt.businessMonthPeriod(DATE("2028-02-10"));
  check("D2-PERIOD", "February 2026 has 28 days", feb28.end - feb28.start === 28 * D && feb28.lastDate === "2026-02-28");
  check("D2-PERIOD", "leap February 2028 has 29 days", feb29.end - feb29.start === 29 * D && feb29.lastDate === "2028-02-29");
  const last = bt.businessMonthPeriod(DATE("2099-12-31"));
  check("D2-RANGE", "December 2099 period ends exactly at the range end", last.end === bt.SUPPORTED_END_MS);
  check("D2-RANGE", "week starting before 2000-01-01 is rejected", throws(() => bt.businessWeekPeriod(DATE("2000-01-01"))));
  const window = rec("window", bt.recommendationWindow(DATE("2026-12-20")));
  check("N7-WINDOW", "default window is exactly 14 business days D-7..D+6", window.start === T("2026-12-13T00:00") && window.end === T("2026-12-27T00:00") && window.end - window.start === 14 * D && window.firstDate === "2026-12-13" && window.lastDate === "2026-12-26");
  check("N7-WINDOW", "window is configurable", bt.recommendationWindow(DATE("2026-12-20"), 3, 4).end - bt.recommendationWindow(DATE("2026-12-20"), 3, 4).start === 7 * D);
  // R3: every public business-date helper validates its input before arithmetic.
  const helpers = {
    formatBusinessDate: (d) => bt.formatBusinessDate(d),
    startOfBusinessDate: (d) => bt.startOfBusinessDate(d),
    addBusinessDays: (d) => bt.addBusinessDays(d, 1),
    businessDayOfWeek: (d) => bt.businessDayOfWeek(d),
    businessDayPeriod: (d) => bt.businessDayPeriod(d),
    businessWeekPeriod: (d) => bt.businessWeekPeriod(d),
    businessMonthPeriod: (d) => bt.businessMonthPeriod(d),
    recommendationWindow: (d) => bt.recommendationWindow(d),
  };
  const invalidDates = [
    ["2026-02-30", { year: 2026, month: 2, day: 30 }],
    ["2026-04-31", { year: 2026, month: 4, day: 31 }],
    ["2026-13-01", { year: 2026, month: 13, day: 1 }],
    ["2025-02-29", { year: 2025, month: 2, day: 29 }],
    ["2026-00-10", { year: 2026, month: 0, day: 10 }],
    ["2026-01-00", { year: 2026, month: 1, day: 0 }],
    ["1999-12-31", { year: 1999, month: 12, day: 31 }],
    ["2100-01-01", { year: 2100, month: 1, day: 1 }],
    ["fractional", { year: 2026, month: 1.5, day: 1 }],
    ["string parts", { year: "2026", month: "01", day: "01" }],
    ["null", null],
  ];
  for (const [label, value] of invalidDates) {
    const accepted = Object.entries(helpers).filter(([, fn]) => !throws(() => fn(value))).map(([name]) => name);
    check("R3-DATES", `invalid business date ${label} rejected by all ${Object.keys(helpers).length} helpers`, accepted.length === 0, accepted.join());
    if (typeof label === "string" && /^\d{4}-\d{2}-\d{2}$/.test(label)) {
      check("R3-DATES", `parseBusinessDate("${label}") rejected`, !bt.parseBusinessDate(label).ok);
    }
  }
  check("R3-DATES", "valid leap day 2028-02-29 accepted by all helpers",
    Object.values(helpers).every((fn) => !throws(() => fn({ year: 2028, month: 2, day: 29 }))));
  check("R3-DATES", "addBusinessDays crosses month/leap boundaries correctly",
    bt.formatBusinessDate(bt.addBusinessDays(DATE("2028-02-28"), 1)) === "2028-02-29" && bt.formatBusinessDate(bt.addBusinessDays(DATE("2028-02-29"), 1)) === "2028-03-01");
  check("R3-DATES", "addBusinessDays rejects non-integer days", throws(() => bt.addBusinessDays(DATE("2026-12-20"), 0.5)));
  check("R3-DATES", "daysInMonth rejects month 13 and month 0 instead of normalising",
    throws(() => bt.daysInMonth(2026, 13)) && throws(() => bt.daysInMonth(2026, 0)) && bt.daysInMonth(2028, 2) === 29);
  check("R3-DATES", "periodContaining rejects an unknown period kind", throws(() => bt.periodContaining("year", T("2026-12-20T10:00"))));
  // Range boundaries: periods that would extend outside 2000-01-01 .. 2099-12-31 are rejected, never clipped.
  check("R3-RANGE", "first day 2000-01-01 and last day 2099-12-31 are valid day periods",
    bt.businessDayPeriod(DATE("2000-01-01")).start === bt.SUPPORTED_START_MS && bt.businessDayPeriod(DATE("2099-12-31")).end === bt.SUPPORTED_END_MS);
  check("R3-RANGE", "January 2000 and December 2099 are valid month periods",
    bt.businessMonthPeriod(DATE("2000-01-15")).start === bt.SUPPORTED_START_MS && bt.businessMonthPeriod(DATE("2099-12-15")).end === bt.SUPPORTED_END_MS);
  check("R3-RANGE", "week of 2099-12-31 (would end 2100-01-04) is rejected", throws(() => bt.businessWeekPeriod(DATE("2099-12-31"))));
  check("R3-RANGE", "week of 2000-01-03 (first full Monday week) is valid", bt.businessWeekPeriod(DATE("2000-01-03")).firstDate === "2000-01-03");
  check("R3-RANGE", "recommendation windows reaching outside the range are rejected",
    throws(() => bt.recommendationWindow(DATE("2000-01-05"))) && throws(() => bt.recommendationWindow(DATE("2099-12-28"))));
  check("R3-RANGE", "addBusinessDays past either end of the range is rejected",
    throws(() => bt.addBusinessDays(DATE("2099-12-31"), 1)) && throws(() => bt.addBusinessDays(DATE("2000-01-01"), -1)));
  check("R3-RANGE", "periodContaining(week) at the first supported instant is rejected (week starts in 1999)",
    throws(() => bt.periodContaining("week", bt.SUPPORTED_START_MS)) && !throws(() => bt.periodContaining("day", bt.SUPPORTED_START_MS)));
  check("N7-WINDOW", "invalid window sizes rejected", throws(() => bt.recommendationWindow(DATE("2026-12-20"), -1, 7)) && throws(() => bt.recommendationWindow(DATE("2026-12-20"), 7, 0)) && throws(() => bt.recommendationWindow(DATE("2026-12-20"), 1.5, 7)));
}

// =============================================================================
// 3. Intervals
// =============================================================================

{
  const a = { start: 0, end: 10 };
  const b = { start: 10, end: 20 };
  check("INTERVAL", "adjacent intervals do not overlap (half-open)", !iv.overlaps(a, b) && !iv.overlaps(b, a));
  check("INTERVAL", "two overlapping intervals", iv.overlaps({ start: 0, end: 10 }, { start: 5, end: 15 }));
  check("INTERVAL", "fully contained interval overlaps", iv.overlaps({ start: 0, end: 10 }, { start: 2, end: 3 }));
  check("INTERVAL", "zero-length interval is invalid", !iv.isValidInterval({ start: 5, end: 5 }));
  check("INTERVAL", "end before start is invalid", !iv.validateInterval({ start: 6, end: 5 }).ok);
  check("INTERVAL", "non-integer bounds are invalid", !iv.isValidInterval({ start: 0.5, end: 5 }) && !iv.isValidInterval({ start: 0, end: NaN }));
  check("INTERVAL", "clip partially inside", JSON.stringify(iv.clip({ start: 5, end: 15 }, { start: 10, end: 20 })) === JSON.stringify({ start: 10, end: 15 }));
  check("INTERVAL", "clip completely outside -> null", iv.clip({ start: 0, end: 5 }, { start: 10, end: 20 }) === null);
  check("INTERVAL", "clip touching boundary -> null", iv.clip({ start: 0, end: 10 }, { start: 10, end: 20 }) === null);
  const unsorted = [{ start: 30, end: 40 }, { start: 0, end: 10 }, { start: 5, end: 12 }, { start: 12, end: 15 }];
  const snapshot = JSON.stringify(unsorted);
  const u = iv.union(unsorted);
  check("INTERVAL", "union of unsorted, overlapping and adjacent intervals", JSON.stringify(u) === JSON.stringify([{ start: 0, end: 15 }, { start: 30, end: 40 }]));
  check("INTERVAL", "union does not mutate its input", JSON.stringify(unsorted) === snapshot);
  check("INTERVAL", "duplicates counted once in measure", iv.measure([{ start: 0, end: 10 }, { start: 0, end: 10 }]) === 10);
  check("INTERVAL", "three simultaneous intervals: measure 10, coverage>=2 is 10, coverage>=3 is 10",
    iv.measure([a, a, a]) === 10 && iv.coverageAtLeast([a, a, a], 2) === 10 && iv.coverageAtLeast([a, a, a], 3) === 10);
  check("INTERVAL", "adjacent intervals have zero overlapping clock time", iv.coverageAtLeast([a, b], 2) === 0);
  check("INTERVAL", "empty list: union [], measure 0, coverage 0", iv.union([]).length === 0 && iv.measure([]) === 0 && iv.coverageAtLeast([], 2) === 0);
  check("INTERVAL", "subtract splits around a cut", JSON.stringify(iv.subtract({ start: 0, end: 20 }, [{ start: 5, end: 10 }])) === JSON.stringify([{ start: 0, end: 5 }, { start: 10, end: 20 }]));
  check("INTERVAL", "subtract fully covered -> []", iv.subtract({ start: 0, end: 20 }, [{ start: -5, end: 25 }]).length === 0);
}

// =============================================================================
// 4. Planned, effective and travel time (D8, D13, N1, N2)
// =============================================================================

{
  const same = et.validateSchedule(sched("2026-12-20T09:00", "2026-12-20T17:00"));
  check("D13-TIME", "valid same-day assignment (8 h)", same.ok && same.value.planned.end - same.value.planned.start === 8 * H);
  const overnight = et.validateSchedule(sched("2026-12-20T22:00", "2026-12-21T04:00"));
  check("D13-TIME", "overnight assignment 22:00-04:00 is valid (6 h)", overnight.ok && overnight.value.planned.end - overnight.value.planned.start === 6 * H);
  const multi = et.validateSchedule(sched("2026-12-20T08:00", "2026-12-22T20:00"));
  check("D13-TIME", "multi-day assignment is valid (60 h)", multi.ok && multi.value.planned.end - multi.value.planned.start === 60 * H);
  check("D8-LONG", "assignment > 24 h is valid but flagged as long duration", multi.ok && et.isLongDuration(multi.value.planned));
  check("D8-LONG", "exactly 24 h is not long; 24 h + 1 ms is", !et.isLongDuration({ start: 0, end: 24 * H }) && et.isLongDuration({ start: 0, end: 24 * H + 1 }));
  check("D13-TIME", "zero-length planned interval rejected", !et.validateSchedule(sched("2026-12-20T09:00", "2026-12-20T09:00")).ok);
  check("D13-TIME", "end before start rejected", !et.validateSchedule(sched("2026-12-20T17:00", "2026-12-20T09:00")).ok);
  check("D13-TIME", "invalid instants rejected", !et.validateSchedule({ plannedStart: NaN, plannedEnd: T("2026-12-20T09:00"), travelBeforeMinutes: 0, travelAfterMinutes: 0 }).ok);
  for (const bad of [-1, 1.5, "30", NaN, Infinity, null]) {
    check("D13-TRAVEL", `invalid travel minutes rejected: ${String(bad)}`, !et.validateTravelMinutes(bad).ok);
  }
  check("D13-TRAVEL", "zero travel accepted", et.validateTravelMinutes(0).ok);
  check("N2-TRAVEL", "travel above the technical limit rejected", !et.validateTravelMinutes(et.TECHNICAL_MAX_TRAVEL_MINUTES + 1).ok);
  check("N2-TRAVEL", "travel of 1441 min accepted but warned; 1440 not warned",
    et.validateTravelMinutes(1441).ok && et.isLongTravel({ travelBeforeMinutes: 1441, travelAfterMinutes: 0 }) && !et.isLongTravel({ travelBeforeMinutes: 1440, travelAfterMinutes: 1440 }));
  const withTravel = sched("2026-12-20T10:00", "2026-12-20T14:00", 60, 30);
  const eff = et.effectiveInterval(withTravel);
  check("D13-TRAVEL", "travel before moves the effective start earlier", eff.start === T("2026-12-20T09:00"));
  check("D13-TRAVEL", "travel after moves the effective end later", eff.end === T("2026-12-20T14:30"));
  const seg = et.assignmentSegments(withTravel);
  check("D13-TRAVEL", "segments: operational, travel before and after are separate and adjacent",
    seg.travelBefore.end === seg.operational.start && seg.operational.end === seg.travelAfter.start && seg.operational.end - seg.operational.start === 4 * H);
  check("D13-TRAVEL", "zero travel gives no travel segments", et.assignmentSegments(sched("2026-12-20T10:00", "2026-12-20T14:00")).travelBefore === null);
  const midnight = et.effectiveInterval(sched("2026-12-21T00:30", "2026-12-21T08:00", 90, 0));
  check("D13-TRAVEL", "travel crossing midnight starts on the previous business day", bt.formatBusinessDateTime(midnight.start) === "2026-12-20T23:00");
  check("D13-TIME", "travel pushing outside the supported range rejected", !et.validateSchedule(sched("2000-01-01T01:00", "2000-01-01T05:00", 120, 0)).ok);

  // N1 relative offsets
  const shift = { start: T("2026-12-20T10:00"), end: T("2026-12-20T18:00") };
  check("N1-TIMING", "INHERIT uses the shift interval", JSON.stringify(et.plannedFromShift(shift, { mode: "INHERIT", startOffsetMinutes: 0, endOffsetMinutes: 0 }).value) === JSON.stringify(shift));
  check("N1-TIMING", "INHERIT with offsets rejected", !et.plannedFromShift(shift, { mode: "INHERIT", startOffsetMinutes: -60, endOffsetMinutes: 0 }).ok);
  const off = et.plannedFromShift(shift, { mode: "OFFSET", startOffsetMinutes: -60, endOffsetMinutes: 30 });
  check("N1-TIMING", "OFFSET: arrive 60 min early, leave 30 min late", off.ok && off.value.start === T("2026-12-20T09:00") && off.value.end === T("2026-12-20T18:30"));
  check("N1-TIMING", "offsets leaving no working time rejected", !et.plannedFromShift(shift, { mode: "OFFSET", startOffsetMinutes: 480, endOffsetMinutes: 0 }).ok);
  check("N1-TIMING", "non-integer offsets rejected", !et.plannedFromShift(shift, { mode: "OFFSET", startOffsetMinutes: 1.5, endOffsetMinutes: 0 }).ok);
}

// =============================================================================
// 5. Late withdrawal (D11) and late acceptance (N10)
// =============================================================================

{
  const effStart = T("2026-12-20T10:00");
  check("D11-LATE", "withdrawal more than 12 h before start is on time", et.classifyWithdrawal(effStart - 13 * H, effStart) === "ON_TIME");
  check("D11-LATE", "withdrawal exactly 12 h before start is NOT late", et.classifyWithdrawal(effStart - 12 * H, effStart) === "ON_TIME");
  check("D11-LATE", "withdrawal less than 12 h before start is late", et.classifyWithdrawal(effStart - 12 * H + 1, effStart) === "LATE");
  check("D11-LATE", "withdrawal at the effective start is not allowed", et.classifyWithdrawal(effStart, effStart) === "NOT_ALLOWED_STARTED");
  check("D11-LATE", "withdrawal after the effective start is not allowed", et.classifyWithdrawal(effStart + H, effStart) === "NOT_ALLOWED_STARTED");
  const effective = { start: T("2026-12-20T10:00"), end: T("2026-12-20T18:00") };
  check("N10-LATE-ACCEPT", "acceptance before start is normal", et.classifyAcceptance(effective.start - 1, effective) === "NORMAL");
  check("N10-LATE-ACCEPT", "acceptance at start is late", et.classifyAcceptance(effective.start, effective) === "LATE");
  check("N10-LATE-ACCEPT", "acceptance at end is not possible", et.classifyAcceptance(effective.end, effective) === "ENDED");
}

// =============================================================================
// 6. Workload (approved §4)
// =============================================================================

const sumOk = (w) =>
  w.assignedMs === w.confirmedMs + w.tentativeMs &&
  w.occupiedMs <= w.assignedMs &&
  w.conflictMs >= 0 &&
  w.conflictMs === w.assignedMs - w.occupiedMs &&
  w.overlappingClockMs <= w.occupiedMs &&
  w.overlappingClockMs <= w.conflictMs &&
  w.assigned.totalMs === w.assigned.operationalMs + w.assigned.travelBeforeMs + w.assigned.travelAfterMs;

{
  const day20 = dayOf("2026-12-20");
  const week = bt.businessWeekPeriod(DATE("2026-12-20"));
  const w = (assignments, period = day20) => rec(`wl${digestParts.length}`, wl.computeEmployeeWorkload(assignments, period));

  const accepted = w([fact("a", sched("2026-12-20T09:00", "2026-12-20T17:00"))]);
  check("WL-BUCKETS", "accepted assignment counts as confirmed", accepted.confirmedMs === 8 * H && accepted.tentativeMs === 0 && accepted.assignedMs === 8 * H);
  const pending = w([fact("p", sched("2026-12-20T09:00", "2026-12-20T13:00"), { response: "PENDING" })]);
  check("WL-BUCKETS", "pending assignment counts as tentative", pending.tentativeMs === 4 * H && pending.confirmedMs === 0);
  const declined = w([fact("d", sched("2026-12-20T09:00", "2026-12-20T13:00"), { response: "DECLINED" })]);
  check("WL-BUCKETS", "declined assignment counts nothing", declined.assignedMs === 0 && declined.eligibleAssignmentCount === 0);
  const cancelled = w([
    fact("c1", sched("2026-12-20T09:00", "2026-12-20T13:00"), { status: "CANCELLED" }),
    fact("c2", sched("2026-12-20T09:00", "2026-12-20T13:00"), { status: "CANCELLED", response: "PENDING" }),
  ]);
  check("WL-BUCKETS", "cancelled assignments (accepted or pending before) count nothing", cancelled.assignedMs === 0);
  const done = w([fact("x", sched("2026-12-20T09:00", "2026-12-20T12:00"), { status: "DONE" })]);
  check("WL-BUCKETS", "completed scheduled assignment counts by its planned interval", done.confirmedMs === 3 * H);
  const legacyOnly = w([legacy("l1", "TODO"), legacy("l2", "IN_PROGRESS"), legacy("l3", "DONE"), legacy("l4", "CANCELLED")]);
  check("WL-LEGACY", "legacy tasks contribute no hours", legacyOnly.assignedMs === 0 && legacyOnly.occupiedMs === 0);
  check("WL-LEGACY", "outstanding legacy backlog counts TODO and IN_PROGRESS only", legacyOnly.unscheduledBacklogCount === 2);
  check("WL-LEGACY", "backlog is not period-specific (same in any period)", wl.computeEmployeeWorkload([legacy("l1", "TODO")], week).unscheduledBacklogCount === 1);

  const mix = w([
    fact("a", sched("2026-12-20T09:00", "2026-12-20T17:00")),
    fact("b", sched("2026-12-20T13:00", "2026-12-20T19:00"), { response: "PENDING" }),
  ]);
  check("WL-OVERLAP", "confirmed and tentative overlapping: assigned 14 h, occupied 10 h, conflict 4 h, clock overlap 4 h",
    mix.assignedMs === 14 * H && mix.confirmedMs === 8 * H && mix.tentativeMs === 6 * H && mix.occupiedMs === 10 * H && mix.conflictMs === 4 * H && mix.overlappingClockMs === 4 * H);
  const triple = w(["a", "b", "c"].map((id) => fact(id, sched("2026-12-20T10:00", "2026-12-20T12:00"))));
  check("WL-OVERLAP", "three simultaneous assignments: conflict 4 h differs from overlapping clock time 2 h",
    triple.assignedMs === 6 * H && triple.occupiedMs === 2 * H && triple.conflictMs === 4 * H && triple.overlappingClockMs === 2 * H);
  const adjacent = w([fact("a", sched("2026-12-20T08:00", "2026-12-20T12:00")), fact("b", sched("2026-12-20T12:00", "2026-12-20T16:00"))]);
  check("WL-OVERLAP", "adjacent assignments do not conflict", adjacent.conflictMs === 0 && adjacent.occupiedMs === 8 * H);

  const travel = w([fact("t", sched("2026-12-20T10:00", "2026-12-20T14:00", 60, 30))]);
  check("WL-TRAVEL", "transportation included: 4 h operational + 1 h before + 0.5 h after",
    travel.assignedMs === 5.5 * H && travel.assigned.operationalMs === 4 * H && travel.assigned.travelBeforeMs === H && travel.assigned.travelAfterMs === 0.5 * H);
  const crossing = w([fact("m", sched("2026-12-21T01:00", "2026-12-21T05:00", 120, 0))]);
  check("WL-TRAVEL", "partial-period travel clipping: only the travel before 00:00 counts on the previous day",
    crossing.assignedMs === H && crossing.assigned.travelBeforeMs === H && crossing.assigned.operationalMs === 0);
  const crossingNext = wl.computeEmployeeWorkload([fact("m", sched("2026-12-21T01:00", "2026-12-21T05:00", 120, 0))], dayOf("2026-12-21"));
  check("WL-TRAVEL", "...and the rest counts on the next day", crossingNext.assigned.travelBeforeMs === H && crossingNext.assigned.operationalMs === 4 * H);

  // Transport duplication: independent journeys vs. explicitly confirmed duplicate.
  const job = (o = {}) => fact("job", sched("2026-12-20T10:00", "2026-12-20T14:00", 120, 0), o);
  const van = (o = {}) => fact("van", sched("2026-12-20T08:30", "2026-12-20T09:30"), { shiftKind: "TRANSPORT", ...o });
  const independent = w([job(), van()]);
  check("WL-TRAVEL-DUP", "overlapping travel and TRANSPORT assignment are NOT merged automatically (counted twice, conflict shown)",
    independent.assignedMs === 7 * H && independent.occupiedMs === 6 * H && independent.conflictMs === H);
  // R1: a valid link removes ONLY the intersection of the travel leg and the
  // TRANSPORT assignment. Job: 4 h operational 10:00-14:00 + 2 h travel 08:00-10:00.
  const codes = (r) => r.coverageIssues.map((i) => i.code).join();
  const linked = (vanOverrides = {}, jobOverrides = {}) => [job({ travelBeforeCoveredById: "van", ...jobOverrides }), van(vanOverrides)];
  const partial = w(linked());
  check("R1-COVERAGE", "documented example: 4 h operational + 2 h travel, 1 h of it covered by a 1 h TRANSPORT -> 6 h (was wrongly 5 h)",
    partial.assignedMs === 6 * H && partial.occupiedMs === 6 * H && partial.conflictMs === 0 && partial.assigned.travelBeforeMs === H && partial.coverageIssues.length === 0);
  const full = w(linked({ schedule: sched("2026-12-20T08:00", "2026-12-20T10:00") }));
  check("R1-COVERAGE", "full coverage: the whole travel leg is counted once (as the TRANSPORT assignment)",
    full.assignedMs === 6 * H && full.occupiedMs === 6 * H && full.assigned.travelBeforeMs === 0 && full.assigned.operationalMs === 6 * H);
  const wider = w(linked({ schedule: sched("2026-12-20T07:00", "2026-12-20T09:00") }));
  check("R1-COVERAGE", "TRANSPORT longer than the leg: only the overlap (08:00-09:00) is removed, the rest of the leg counts",
    wider.assignedMs === 7 * H && wider.occupiedMs === 7 * H && wider.assigned.travelBeforeMs === H);
  const noOverlap = w(linked({ schedule: sched("2026-12-20T06:00", "2026-12-20T07:00") }));
  check("R1-COVERAGE", "non-overlapping link removes nothing and is reported as NO_OVERLAP",
    noOverlap.assignedMs === 7 * H && noOverlap.assigned.travelBeforeMs === 2 * H && codes(noOverlap) === "NO_OVERLAP");
  const otherDay = w(linked({ schedule: sched("2026-12-19T08:00", "2026-12-19T10:00") }));
  check("R1-COVERAGE", "covering assignment on another day removes nothing (NO_OVERLAP)", otherDay.assignedMs === 6 * H && codes(otherDay) === "NO_OVERLAP");
  const notFound = w([job({ travelBeforeCoveredById: "van" })]);
  check("R1-COVERAGE", "link to an assignment that is not in the employee's data removes nothing (TARGET_NOT_FOUND)",
    notFound.assignedMs === 6 * H && codes(notFound) === "TARGET_NOT_FOUND");
  const crossIssues = af.validateCoverageLinks(linked({ assigneeId: "u2" }));
  check("R1-COVERAGE", "validateCoverageLinks over several employees reports CROSS_EMPLOYEE", crossIssues.map((i) => i.code).join() === "CROSS_EMPLOYEE" && crossIssues[0].structural);
  check("R1-COVERAGE", "workload refuses mixed employees instead of silently using another employee's transport",
    throws(() => wl.computeEmployeeWorkload(linked({ assigneeId: "u2" }), day20)));
  const notTransport = w(linked({ shiftKind: "SETUP" }));
  check("R1-COVERAGE", "link to a non-TRANSPORT assignment removes nothing (TARGET_NOT_TRANSPORT); overlap stays a conflict",
    notTransport.assignedMs === 7 * H && notTransport.conflictMs === H && codes(notTransport) === "TARGET_NOT_TRANSPORT");
  const declinedCover = w(linked({ response: "DECLINED" }));
  check("R1-COVERAGE", "declined covering assignment removes nothing; the travel counts again (TARGET_INELIGIBLE)",
    declinedCover.assignedMs === 6 * H && declinedCover.assigned.travelBeforeMs === 2 * H && codes(declinedCover) === "TARGET_INELIGIBLE");
  const cancelledCover = w(linked({ status: "CANCELLED" }));
  check("R1-COVERAGE", "cancelled covering assignment removes nothing; the travel counts again",
    cancelledCover.assignedMs === 6 * H && cancelledCover.assigned.travelBeforeMs === 2 * H && codes(cancelledCover) === "TARGET_INELIGIBLE");
  const doneCover = w(linked({ status: "DONE" }));
  check("R1-COVERAGE", "completed (DONE) covering assignment still covers (historical planned interval)", doneCover.assignedMs === 6 * H);

  // Crossing midnight, which is also the Sunday -> Monday week boundary.
  const nightJob = fact("job", sched("2026-12-21T01:00", "2026-12-21T05:00", 120, 0), { travelBeforeCoveredById: "van" }); // leg 23:00-01:00
  const nightVan = fact("van", sched("2026-12-20T23:30", "2026-12-21T00:30"), { shiftKind: "TRANSPORT" });
  const nDay1 = w([nightJob, nightVan]);
  const nDay2 = w([nightJob, nightVan], dayOf("2026-12-21"));
  check("R1-COVERAGE", "coverage crossing midnight: day 1 gets 0.5 h own travel + 0.5 h transport", nDay1.assignedMs === H && nDay1.assigned.travelBeforeMs === 0.5 * H);
  check("R1-COVERAGE", "coverage crossing midnight: day 2 gets 0.5 h travel + 4 h work + 0.5 h transport; both days sum to 6 h",
    nDay2.assignedMs === 5 * H && nDay1.assignedMs + nDay2.assignedMs === 6 * H);
  const wk1 = w([nightJob, nightVan], week);
  const wk2 = w([nightJob, nightVan], bt.businessWeekPeriod(DATE("2026-12-21")));
  check("R1-COVERAGE", "coverage crossing a reporting-period (week) boundary is split exactly", wk1.assignedMs === H && wk2.assignedMs === 5 * H);

  const afterJob = fact("job", sched("2026-12-20T10:00", "2026-12-20T14:00", 0, 120), { travelAfterCoveredById: "van" }); // leg 14:00-16:00
  const afterVan = fact("van", sched("2026-12-20T14:00", "2026-12-20T15:00"), { shiftKind: "TRANSPORT" });
  const after = w([afterJob, afterVan]);
  check("R1-COVERAGE", "coverage of post-assignment travel (travel after)", after.assignedMs === 6 * H && after.assigned.travelAfterMs === H && after.occupiedMs === 6 * H);
  check("R1-COVERAGE", "a before-link never removes travel-after time", w([{ ...afterJob, travelAfterCoveredById: null, travelBeforeCoveredById: "van" }, afterVan]).coverageIssues[0]?.code === "NO_TRAVEL_LEG");

  // Two travel legs (of two assignments) covered by one shuttle 12:00-14:00.
  const shared = w([
    fact("j1", sched("2026-12-20T10:00", "2026-12-20T12:00", 0, 60), { travelAfterCoveredById: "van" }),
    fact("j2", sched("2026-12-20T14:00", "2026-12-20T16:00", 60, 0), { travelBeforeCoveredById: "van" }),
    fact("van", sched("2026-12-20T12:00", "2026-12-20T14:00"), { shiftKind: "TRANSPORT" }),
  ]);
  check("R1-COVERAGE", "multiple travel legs referencing the same TRANSPORT assignment: each removes its own overlap, transport counted once",
    shared.assignedMs === 6 * H && shared.occupiedMs === 6 * H && shared.conflictMs === 0 && shared.coverageIssues.length === 0);

  // Response allocation: covered time belongs to the TRANSPORT assignment's bucket.
  const pendingVan = w(linked({ response: "PENDING" }));
  check("R1-ALLOCATION", "accepted job + PENDING transport: the covered hour is tentative, never confirmed",
    pendingVan.confirmedMs === 5 * H && pendingVan.tentativeMs === H && pendingVan.assignedMs === 6 * H);
  const pendingJob = w(linked({}, { response: "PENDING" }));
  check("R1-ALLOCATION", "PENDING job + accepted transport: job 5 h tentative, transport 1 h confirmed",
    pendingJob.confirmedMs === H && pendingJob.tentativeMs === 5 * H);
  check("R1-ALLOCATION", "PENDING transport still covers (eligible), so the hour is not counted twice", pendingVan.occupiedMs === 6 * H && pendingVan.conflictMs === 0);

  // R2: invalid references are detected, never silently accepted, and remove nothing.
  const self = w([job({ travelBeforeCoveredById: "job" })]);
  check("R2-LINKS", "self-reference rejected (SELF_REFERENCE), nothing removed", self.assignedMs === 6 * H && codes(self) === "SELF_REFERENCE" && self.coverageIssues[0].structural);
  const vanA = fact("A", sched("2026-12-20T09:00", "2026-12-20T10:00", 60, 0), { shiftKind: "TRANSPORT", travelBeforeCoveredById: "B" });
  const vanB = fact("B", sched("2026-12-20T08:00", "2026-12-20T09:00", 60, 0), { shiftKind: "TRANSPORT", travelBeforeCoveredById: "A" });
  const circular = w([vanA, vanB]);
  check("R2-LINKS", "circular TRANSPORT <-> TRANSPORT links rejected (SOURCE_IS_TRANSPORT), nothing removed",
    circular.assignedMs === 4 * H && codes(circular) === "SOURCE_IS_TRANSPORT,SOURCE_IS_TRANSPORT");
  const jobA = fact("A", sched("2026-12-20T10:00", "2026-12-20T12:00", 60, 0), { travelBeforeCoveredById: "B" });
  const jobB = fact("B", sched("2026-12-20T13:00", "2026-12-20T15:00", 60, 0), { travelBeforeCoveredById: "A" });
  const circularJobs = w([jobA, jobB]);
  check("R2-LINKS", "circular links between ordinary assignments rejected (TARGET_NOT_TRANSPORT)",
    circularJobs.assignedMs === 6 * H && codes(circularJobs) === "TARGET_NOT_TRANSPORT,TARGET_NOT_TRANSPORT");
  const noLeg = w([fact("job", sched("2026-12-20T10:00", "2026-12-20T14:00"), { travelBeforeCoveredById: "van" }), van()]);
  check("R2-LINKS", "link on a side without travel rejected (NO_TRAVEL_LEG)", codes(noLeg) === "NO_TRAVEL_LEG");
  const legacyLink = w([{ ...legacy("l", "TODO"), travelBeforeCoveredById: "van" }, van()]);
  check("R2-LINKS", "link on a legacy task rejected (SOURCE_NOT_SCHEDULED)", codes(legacyLink) === "SOURCE_NOT_SCHEDULED");
  check("R2-LINKS", "state issues are distinguished from structural ones",
    noOverlap.coverageIssues[0].structural === false && declinedCover.coverageIssues[0].structural === false && notTransport.coverageIssues[0].structural === true);

  const all = [independent, partial, full, wider, noOverlap, otherDay, notFound, notTransport, declinedCover, cancelledCover, doneCover, nDay1, nDay2, wk1, wk2, after, shared, pendingVan, pendingJob, self, circular, circularJobs, noLeg, legacyLink];
  check("R1-INVARIANT", `invariants hold in all ${all.length} coverage cases (Assigned = Confirmed + Tentative, Occupied <= Assigned, Conflict >= 0)`, all.every(sumOk));

  const zero = w([]);
  check("WL-ZERO", "zero workload", zero.assignedMs === 0 && zero.occupiedMs === 0 && zero.conflictMs === 0 && zero.eligibleAssignmentCount === 0);
  const outside = w([fact("o", sched("2026-12-22T09:00", "2026-12-22T17:00"))]);
  check("WL-ZERO", "assignment outside the period contributes nothing", outside.assignedMs === 0 && outside.eligibleAssignmentCount === 0);

  const overnightDay = w([fact("n", sched("2026-12-20T22:00", "2026-12-21T04:00"))]);
  check("WL-PERIOD", "overnight assignment split by business day (2 h on the first day)", overnightDay.assignedMs === 2 * H);
  const multiWeek = w([fact("mw", sched("2026-12-19T08:00", "2026-12-22T20:00"))], week);
  check("WL-PERIOD", "multi-day assignment clipped to the Monday week (ends Sunday 24:00)", multiWeek.assignedMs === T("2026-12-21T00:00") - T("2026-12-19T08:00"));
  const leap = wl.computeEmployeeWorkload([fact("lp", sched("2028-02-28T20:00", "2028-03-01T04:00"))], bt.businessDayPeriod(DATE("2028-02-29")));
  check("WL-PERIOD", "leap day 2028-02-29 receives a full 24 h", leap.assignedMs === 24 * H);
  const monthYear = wl.computeEmployeeWorkload([fact("ny", sched("2026-12-31T20:00", "2027-01-01T02:00"))], bt.businessMonthPeriod(DATE("2026-12-01")));
  check("WL-PERIOD", "year-end overnight shift: December gets 4 h", monthYear.assignedMs === 4 * H);

  const cx = w([
    fact("h1", sched("2026-12-20T08:00", "2026-12-20T10:00"), { complexity: "HIGH" }),
    fact("h2", sched("2026-12-20T11:00", "2026-12-20T13:00"), { complexity: "HIGH" }),
    fact("l1", sched("2026-12-20T14:00", "2026-12-20T16:00"), { complexity: "LOW", response: "PENDING" }),
  ]);
  check("D7-COMPLEXITY", "complexity distribution counted separately (confirmed / tentative)",
    cx.complexity.HIGH.confirmed === 2 && cx.complexity.LOW.tentative === 1 && cx.complexity.MEDIUM.confirmed === 0);
  const asLow = w([fact("h1", sched("2026-12-20T08:00", "2026-12-20T10:00"), { complexity: "LOW" })]);
  const asHigh = w([fact("h1", sched("2026-12-20T08:00", "2026-12-20T10:00"), { complexity: "HIGH" })]);
  check("D7-COMPLEXITY", "complexity never weights hours", asLow.assignedMs === asHigh.assignedMs);

  // R5: complexity values are validated explicitly.
  const errorCode = (fn) => {
    try {
      fn();
      return null;
    } catch (error) {
      return error instanceof af.AssignmentFactsError ? error.code : `OTHER:${error?.name}`;
    }
  };
  for (const bad of ["EXTREME", "low", "", 2, {}]) {
    check("R5-COMPLEXITY", `unknown complexity ${JSON.stringify(bad)} -> AssignmentFactsError INVALID_COMPLEXITY`,
      errorCode(() => wl.computeEmployeeWorkload([fact("c", sched("2026-12-20T08:00", "2026-12-20T10:00"), { complexity: bad })], day20)) === "INVALID_COMPLEXITY");
  }
  const unspecified = w([fact("c", sched("2026-12-20T08:00", "2026-12-20T10:00"), { complexity: null })]);
  check("R5-COMPLEXITY", "absent complexity (null) is counted as UNSPECIFIED and the hours still count",
    unspecified.complexity.UNSPECIFIED.confirmed === 1 && unspecified.assignedMs === 2 * H);
  check("R5-COMPLEXITY", "legacy tasks without complexity remain valid", errorCode(() => wl.computeEmployeeWorkload([legacy("l", "TODO")], day20)) === null);
  check("R5-COMPLEXITY", "conflict analysis rejects unknown complexity with a clear error (no exception)",
    cf.detectConflicts({ subject: { ...fact("c", sched("2026-12-20T08:00", "2026-12-20T10:00"), { complexity: "EXTREME" }), dutySpecialization: null }, others: [], unavailability: [], profileSpecializations: [] }).ok === false);
  check("R5-COMPLEXITY", "other unknown enum values are rejected the same way",
    errorCode(() => wl.computeEmployeeWorkload([fact("c", null, { status: "PAUSED" })], day20)) === "INVALID_STATUS" &&
    errorCode(() => wl.computeEmployeeWorkload([fact("c", null, { shiftKind: "PARTY" })], day20)) === "INVALID_SHIFT_KIND");
  check("R5-COMPLEXITY", "duplicate ids and missing assignee are rejected",
    errorCode(() => wl.computeEmployeeWorkload([legacy("l", "TODO"), legacy("l", "DONE")], day20)) === "DUPLICATE_ID" &&
    errorCode(() => wl.computeEmployeeWorkload([{ ...legacy("l", "TODO"), assigneeId: "" }], day20)) === "INVALID_ASSIGNEE");

  const broken = w([fact("bad", { plannedStart: T("2026-12-20T10:00"), plannedEnd: T("2026-12-20T09:00"), travelBeforeMinutes: 0, travelAfterMinutes: 0 })]);
  check("WL-BUCKETS", "invalid scheduled rows are reported, not counted", broken.assignedMs === 0 && broken.invalidAssignmentIds.join() === "bad");
  check("WL-BUCKETS", "invalid reporting period rejected", throws(() => wl.computeEmployeeWorkload([], { start: 5, end: 5 })));

  // Property test with a deterministic pseudo-random generator.
  let seed = 20261212;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  let violations = 0;
  for (let run = 0; run < 300; run += 1) {
    const rows = [];
    const count = rnd(8);
    for (let i = 0; i < count; i += 1) {
      const start = T("2026-12-14T00:00") + rnd(9 * 24) * H + rnd(4) * 15 * M;
      const end = start + (1 + rnd(30)) * 30 * M;
      rows.push({
        id: `r${i}`,
        assigneeId: "u1",
        kind: "SCHEDULED",
        status: ["TODO", "IN_PROGRESS", "DONE", "CANCELLED"][rnd(4)],
        response: ["PENDING", "ACCEPTED", "ACCEPTED", "DECLINED"][rnd(4)],
        shiftKind: rnd(4) === 0 ? "TRANSPORT" : "OPERATION",
        complexity: ["LOW", "MEDIUM", "HIGH"][rnd(3)],
        schedule: { plannedStart: start, plannedEnd: end, travelBeforeMinutes: rnd(3) * 30, travelAfterMinutes: rnd(3) * 30 },
        travelBeforeCoveredById: rnd(5) === 0 ? `r${rnd(8)}` : null,
        travelAfterCoveredById: rnd(5) === 0 ? `r${rnd(8)}` : null,
      });
    }
    const result = wl.computeEmployeeWorkload(rows, week);
    if (!sumOk(result)) violations += 1;
    if (run < 5) rec(`prop${run}`, result);
  }
  check("WL-INVARIANT", "300 random datasets: Assigned = Confirmed + Tentative, Occupied <= Assigned, Conflict >= 0, clock overlap <= Conflict", violations === 0, `${violations} violations`);

  // Team comparison (D14)
  const empty = wl.compareTeam([]);
  check("D14-COMPARE", "empty team: no median, no ranking", empty.median === null && empty.ranked.length === 0 && empty.size === 0);
  const one = wl.compareTeam([{ id: "u1", value: 5 * H }]);
  check("D14-COMPARE", "one employee: median = own value, rank 1, difference 0", one.median === 5 * H && one.ranked[0].rank === 1 && one.ranked[0].differenceFromMedian === 0);
  check("D14-COMPARE", "odd team size median", wl.median([3, 1, 2]) === 2);
  check("D14-COMPARE", "even team size median = mean of middle values", wl.median([10, 1, 3, 2]) === 2.5);
  const ties = rec("ties", wl.compareTeam([{ id: "c", value: 5 }, { id: "a", value: 5 }, { id: "b", value: 0 }, { id: "d", value: 9 }]));
  check("D14-COMPARE", "equal values share a rank (competition ranking 1-2-2-4)", ties.ranked.map((r) => r.rank).join() === "1,2,2,4");
  check("D14-COMPARE", "deterministic tie order by id", ties.ranked.map((r) => r.id).join() === "b,a,c,d");
  check("D14-COMPARE", "zero hours ranked first and compared with the median", ties.ranked[0].value === 0 && ties.ranked[0].differenceFromMedian === -5);
  check("D14-COMPARE", "input order does not change the result",
    JSON.stringify(wl.compareTeam([{ id: "d", value: 9 }, { id: "b", value: 0 }, { id: "a", value: 5 }, { id: "c", value: 5 }])) === JSON.stringify(ties));
  check("D14-COMPARE", "duplicate employee ids rejected", throws(() => wl.compareTeam([{ id: "a", value: 1 }, { id: "a", value: 2 }])));
  check("D14-COMPARE", "non-finite values rejected", throws(() => wl.median([1, NaN])));
  check("WL-PRECISION", "exact ms internally; rounding only for presentation", wl.msToHours(5.5 * H) === 5.5 && wl.formatHours(H / 3) === "0.3" && wl.formatHours(H / 3, 2) === "0.33");
}

// =============================================================================
// 7. Lifecycle: combinations and transitions
// =============================================================================

const STATUSES = ty.SCHEDULING_PROGRESS_STATUSES;
const RESPONSES = ty.RESPONSE_STATUSES;

{
  // Expected combination table (§5), written independently of the implementation.
  const expected = {
    LEGACY: { NOT_REQUIRED: ["TODO", "IN_PROGRESS", "DONE", "CANCELLED"], PENDING: [], ACCEPTED: [], DECLINED: [] },
    SCHEDULED: { NOT_REQUIRED: [], PENDING: ["TODO", "CANCELLED"], ACCEPTED: ["TODO", "IN_PROGRESS", "DONE", "CANCELLED", "NOT_PERFORMED"], DECLINED: ["TODO"] },
  };
  for (const kind of ["LEGACY", "SCHEDULED"]) {
    for (const response of RESPONSES) {
      for (const status of STATUSES) {
        const shouldBeValid = expected[kind][response].includes(status);
        check("LC-COMBINATION", `${kind}/${response}/${status} is ${shouldBeValid ? "valid" : "invalid"}`,
          lc.isValidCombination({ kind, status, response }) === shouldBeValid);
      }
    }
  }
}

{
  // Response transitions
  const schedule = sched("2026-12-20T10:00", "2026-12-20T18:00", 60, 0); // effective start 09:00
  const now = T("2026-12-18T09:00"); // two days before
  const respond = (state, target, o = {}) =>
    lc.canTransitionResponse({ state, actor: "ASSIGNEE", target, now, schedule, shiftStatus: "PLANNED", assigneeActive: true, warnings: [], overrides: [], decline: { reasonCode: "PERSONAL", comment: null }, ...o });

  const allowed = [
    ["PENDING", "ACCEPTED"],
    ["PENDING", "DECLINED"],
    ["ACCEPTED", "DECLINED"],
  ];
  for (const from of RESPONSES) {
    for (const target of ["ACCEPTED", "DECLINED"]) {
      const result = respond(S("TODO", from), target);
      const should = allowed.some(([a, b]) => a === from && b === target);
      check("LC-RESPONSE", `response ${from} -> ${target} is ${should ? "allowed" : "prohibited"}`, result.ok === should, result.ok ? "" : result.code);
    }
  }
  check("LC-RESPONSE", "PENDING -> PENDING / ACCEPTED -> PENDING are not user transitions (target type)", !respond(S("TODO", "ACCEPTED"), "PENDING").ok);
  check("LC-RESPONSE", "legacy assignment has no response", respond(S("TODO", "NOT_REQUIRED", "LEGACY"), "ACCEPTED").code === "NOT_SCHEDULED");
  check("LC-RESPONSE", "cancelled assignment cannot be accepted or declined",
    respond(S("CANCELLED", "PENDING"), "ACCEPTED").code === "CANCELLED" && respond(S("CANCELLED", "ACCEPTED"), "DECLINED").code === "CANCELLED");
  check("LC-RESPONSE", "DECLINED is final", respond(S("TODO", "DECLINED"), "ACCEPTED").code === "RESPONSE_FINAL");
  check("LC-RESPONSE", "cancelled shift blocks responses", respond(S("TODO", "PENDING"), "ACCEPTED", { shiftStatus: "CANCELLED" }).code === "SHIFT_CANCELLED");
  check("LC-RESPONSE", "started work cannot be declined", respond(S("IN_PROGRESS", "ACCEPTED"), "DECLINED").code === "WORK_STARTED");
  check("LC-RESPONSE", "acceptance requires the conflict check to have run", respond(S("TODO", "PENDING"), "ACCEPTED", { warnings: undefined }).code === "CONFLICTS_NOT_CHECKED");

  const employee = respond(S("TODO", "PENDING"), "ACCEPTED");
  const managerAccept = respond(S("TODO", "PENDING"), "ACCEPTED", { actor: "MANAGER" });
  check("D5-ON-BEHALF", "employee acceptance is recorded as EMPLOYEE", employee.ok && employee.source === "EMPLOYEE" && employee.audit === "assignment.respond");
  check("D5-ON-BEHALF", "manager-recorded acceptance is MANAGER_ON_BEHALF", managerAccept.ok && managerAccept.source === "MANAGER_ON_BEHALF");
  const managerDecline = respond(S("TODO", "PENDING"), "DECLINED", { actor: "MANAGER", decline: { reasonCode: "ILLNESS", comment: "" } });
  check("D5-ON-BEHALF", "manager-recorded decline is MANAGER_ON_BEHALF and needs a reason code",
    managerDecline.ok && managerDecline.source === "MANAGER_ON_BEHALF" && managerDecline.decline.reasonCode === "ILLNESS" &&
    !respond(S("TODO", "PENDING"), "DECLINED", { actor: "MANAGER", decline: {} }).ok);

  // R4: assignee activity (ASSIGNEE_INACTIVE)
  const inactive = { assigneeActive: false };
  check("R4-INACTIVE", "active employee may accept", respond(S("TODO", "PENDING"), "ACCEPTED").ok);
  check("R4-INACTIVE", "inactive employee acceptance -> ASSIGNEE_INACTIVE", respond(S("TODO", "PENDING"), "ACCEPTED", inactive).code === "ASSIGNEE_INACTIVE");
  check("R4-INACTIVE", "manager-recorded acceptance for an active employee allowed", respond(S("TODO", "PENDING"), "ACCEPTED", { actor: "MANAGER" }).ok);
  check("R4-INACTIVE", "manager-recorded acceptance for an inactive employee -> ASSIGNEE_INACTIVE",
    respond(S("TODO", "PENDING"), "ACCEPTED", { actor: "MANAGER", ...inactive }).code === "ASSIGNEE_INACTIVE");
  check("R4-INACTIVE", "late acceptance (after effective start) by an inactive employee -> ASSIGNEE_INACTIVE",
    respond(S("TODO", "PENDING"), "ACCEPTED", { now: T("2026-12-20T09:30"), ...inactive }).code === "ASSIGNEE_INACTIVE" &&
    respond(S("TODO", "PENDING"), "ACCEPTED", { now: T("2026-12-20T09:30"), actor: "MANAGER", ...inactive }).code === "ASSIGNEE_INACTIVE");
  check("R4-INACTIVE", "inactive employee cannot decline or withdraw themselves",
    respond(S("TODO", "PENDING"), "DECLINED", inactive).code === "ASSIGNEE_INACTIVE" && respond(S("TODO", "ACCEPTED"), "DECLINED", inactive).code === "ASSIGNEE_INACTIVE");
  const adminDecline = respond(S("TODO", "PENDING"), "DECLINED", { actor: "MANAGER", decline: { reasonCode: "OTHER", comment: "Employee left the company" }, ...inactive });
  check("R4-INACTIVE", "manager can still record a decline on behalf of an inactive employee (administrative resolution)",
    adminDecline.ok && adminDecline.source === "MANAGER_ON_BEHALF");
  const adminWithdraw = respond(S("TODO", "ACCEPTED"), "DECLINED", { actor: "MANAGER", decline: { reasonCode: "OTHER", comment: "Employee left the company" }, ...inactive });
  check("R4-INACTIVE", "manager can record a withdrawal on behalf of an inactive employee", adminWithdraw.ok && adminWithdraw.withdrawal === true);
  check("R4-INACTIVE", "missing assignee activity is rejected, never assumed active",
    respond(S("TODO", "PENDING"), "ACCEPTED", { assigneeActive: undefined }).code === "ASSIGNEE_STATE_UNKNOWN");
  check("R4-INACTIVE", "terminal-state errors take precedence (declined stays RESPONSE_FINAL)",
    respond(S("TODO", "DECLINED"), "ACCEPTED", inactive).code === "RESPONSE_FINAL");

  // Decline input (D4)
  for (const blank of [null, undefined, "", "   ", "\n\t "]) {
    check("D4-DECLINE", `OTHER with blank comment (${JSON.stringify(blank)}) rejected`, lc.validateDeclineInput("OTHER", blank).code === "DECLINE_COMMENT_REQUIRED");
  }
  check("D4-DECLINE", "OTHER with a comment accepted (trimmed)", lc.validateDeclineInput("OTHER", "  Family event ").value?.comment === "Family event");
  for (const code of ["SCHEDULE_CONFLICT", "ILLNESS", "PERSONAL", "LACKS_SKILL", "TRAVEL"]) {
    const r = lc.validateDeclineInput(code, "   ");
    check("D4-DECLINE", `${code} allows an empty comment (stored as null)`, r.ok && r.value.comment === null);
  }
  check("D4-DECLINE", "missing or unknown reason code rejected",
    lc.validateDeclineInput(undefined, "x").code === "DECLINE_REASON_REQUIRED" && lc.validateDeclineInput("sick", "x").code === "DECLINE_REASON_REQUIRED");
  check("D4-DECLINE", "over-long or non-text comment rejected",
    lc.validateDeclineInput("OTHER", "x".repeat(lc.REASON_MAX_LENGTH + 1)).code === "DECLINE_COMMENT_INVALID" && lc.validateDeclineInput("PERSONAL", 5).code === "DECLINE_COMMENT_INVALID");
  check("D4-DECLINE", "decline without a reason is denied by the transition policy",
    respond(S("TODO", "PENDING"), "DECLINED", { decline: { reasonCode: "OTHER", comment: " " } }).code === "DECLINE_COMMENT_REQUIRED");

  // Withdrawal timing uses the effective start (09:00 incl. 60 min travel).
  const effStart = T("2026-12-20T09:00");
  const withdraw = (at) => respond(S("TODO", "ACCEPTED"), "DECLINED", { now: at });
  check("D11-LATE", "withdrawal > 12 h before effective start: not late", withdraw(effStart - 13 * H).lateWithdrawal === false && withdraw(effStart - 13 * H).withdrawal === true);
  check("D11-LATE", "withdrawal exactly 12 h before effective start: not late", withdraw(effStart - 12 * H).ok && withdraw(effStart - 12 * H).lateWithdrawal === false);
  check("D11-LATE", "withdrawal < 12 h before effective start: late (informational)", withdraw(effStart - 12 * H + 1).lateWithdrawal === true);
  check("D11-LATE", "lateness measured from the effective start, not the planned start",
    withdraw(T("2026-12-20T10:00") - 12 * H).lateWithdrawal === true);
  check("D11-LATE", "withdrawal at or after the effective start is denied",
    withdraw(effStart).code === "WITHDRAWAL_AFTER_START" && withdraw(effStart + H).code === "WITHDRAWAL_AFTER_START");
  const initial = respond(S("TODO", "PENDING"), "DECLINED", { now: effStart - H });
  check("D11-LATE", "an initial decline is distinguished from a withdrawal and never late", initial.ok && initial.withdrawal === false && initial.lateWithdrawal === false);

  // Late acceptance (N10)
  const lateAcc = respond(S("TODO", "PENDING"), "ACCEPTED", { now: T("2026-12-20T09:30") });
  check("N10-LATE-ACCEPT", "acceptance after the effective start is allowed and marked late", lateAcc.ok && lateAcc.lateAcceptance === true);
  check("N10-LATE-ACCEPT", "acceptance before the effective start is not late", employee.lateAcceptance === false);
  check("N10-LATE-ACCEPT", "acceptance at/after the effective end is denied", respond(S("TODO", "PENDING"), "ACCEPTED", { now: T("2026-12-20T18:00") }).code === "ASSIGNMENT_ENDED");
}

// =============================================================================
// 8. Conflicts and structured overrides
// =============================================================================

{
  const now = T("2026-12-18T09:00");
  const subjectSchedule = sched("2026-12-20T10:00", "2026-12-20T18:00");
  const subject = { ...fact("s", subjectSchedule, { response: "PENDING" }), dutySpecialization: "SOUND_ENGINEERING" };
  const otherAccepted = fact("o1", sched("2026-12-20T16:00", "2026-12-20T20:00"));
  const otherPending = fact("o2", sched("2026-12-20T08:00", "2026-12-20T11:00"), { response: "PENDING" });
  const profile = ["SOUND_ENGINEERING"];
  const detect = (o = {}) => {
    const r = cf.detectConflicts({ subject, others: [otherAccepted, otherPending], unavailability: [], profileSpecializations: profile, ...o });
    if (!r.ok) throw new Error(r.error);
    return r.warnings;
  };
  const warnings = rec("warnings", detect());
  const overlapA = warnings.find((x) => x.type === "OVERLAP" && x.relatedId === "o1");
  const overlapP = warnings.find((x) => x.type === "OVERLAP" && x.relatedId === "o2");
  check("OVR-DETECT", "overlap with an ACCEPTED assignment is acceptance-gating", overlapA?.acceptanceGating === true);
  check("OVR-DETECT", "overlap with a PENDING assignment is visible but not gating", overlapP?.acceptanceGating === false);
  check("OVR-DETECT", "declined/cancelled assignments create no conflicts",
    detect({ others: [{ ...otherAccepted, response: "DECLINED" }, { ...otherPending, status: "CANCELLED" }] }).length === 0);
  check("OVR-DETECT", "adjacent assignments create no overlap",
    detect({ others: [fact("adj", sched("2026-12-20T18:00", "2026-12-20T20:00"))] }).length === 0);

  const accept = (ws, overrides) =>
    lc.canTransitionResponse({ state: S("TODO", "PENDING"), actor: "ASSIGNEE", target: "ACCEPTED", now, schedule: subjectSchedule, shiftStatus: "PLANNED", assigneeActive: true, warnings: ws, overrides });
  const asOverride = (w, id = "ovr1") => ({ id, warningType: w.type, subjectId: w.subjectId, relatedId: w.relatedId, facts: w.facts });

  check("OVR-ACCEPT", "conflicting acceptance without an override is denied", accept(warnings, []).code === "CONFLICT_REQUIRES_OVERRIDE");
  const withOverride = accept(warnings, [asOverride(overlapA)]);
  check("OVR-ACCEPT", "conflicting acceptance with a valid manager override is allowed", withOverride.ok && withOverride.coveredOverrideIds.join() === "ovr1");
  check("OVR-ACCEPT", "the employee may still decline a conflicting assignment",
    lc.canTransitionResponse({ state: S("TODO", "PENDING"), actor: "ASSIGNEE", target: "DECLINED", now, schedule: subjectSchedule, shiftStatus: "PLANNED", assigneeActive: true, decline: { reasonCode: "SCHEDULE_CONFLICT" } }).ok);

  // Stale: the related assignment moved after the override was recorded.
  const moved = detect({ others: [{ ...otherAccepted, schedule: sched("2026-12-20T15:00", "2026-12-20T20:00") }, otherPending] });
  check("OVR-STALE", "override becomes stale when the related interval changes", accept(moved, [asOverride(overlapA)]).code === "OVERRIDE_STALE");
  // Stale: the subject's own travel changes.
  const travelChanged = cf.detectConflicts({ subject: { ...subject, schedule: sched("2026-12-20T10:00", "2026-12-20T18:00", 0, 30) }, others: [otherAccepted], unavailability: [], profileSpecializations: profile });
  check("OVR-STALE", "override becomes stale when the subject's effective interval changes",
    cf.evaluateOverrides(travelChanged.warnings, [asOverride(overlapA)]).uncovered[0]?.staleOverrideIds.join() === "ovr1");
  // Stale: the related assignment's response changes from PENDING to ACCEPTED.
  const pendingOverride = asOverride(overlapP, "ovr2");
  const nowAccepted = detect({ others: [otherAccepted, { ...otherPending, response: "ACCEPTED" }] });
  check("OVR-STALE", "a non-gating overlap that becomes gating needs a new decision", accept(nowAccepted, [asOverride(overlapA), pendingOverride]).code === "OVERRIDE_STALE");
  // A new conflict after the override.
  const newConflict = detect({ others: [otherAccepted, otherPending, fact("o3", sched("2026-12-20T12:00", "2026-12-20T13:00"))] });
  check("OVR-NEW", "a new conflict after the override requires a new manager decision", accept(newConflict, [asOverride(overlapA)]).code === "CONFLICT_REQUIRES_OVERRIDE");
  check("OVR-NEW", "an override for another subject never applies", accept(warnings, [{ ...asOverride(overlapA), subjectId: "other" }]).code === "CONFLICT_REQUIRES_OVERRIDE");

  // Unavailability (D12)
  const unav = detect({ others: [], unavailability: [{ id: "u1", start: T("2026-12-20T17:00"), end: T("2026-12-21T09:00") }] });
  check("OVR-UNAVAILABLE", "declared unavailability is a gating warning", unav.some((x) => x.type === "UNAVAILABLE" && x.acceptanceGating));
  check("OVR-UNAVAILABLE", "acceptance over unavailability needs an override", accept(unav, []).code === "CONFLICT_REQUIRES_OVERRIDE");
  const unavMoved = detect({ others: [], unavailability: [{ id: "u1", start: T("2026-12-20T16:00"), end: T("2026-12-21T09:00") }] });
  check("OVR-UNAVAILABLE", "override is stale when the unavailability interval changes",
    accept(unavMoved, [asOverride(unav.find((x) => x.type === "UNAVAILABLE"))]).code === "OVERRIDE_STALE");

  // Specialization mismatch: validity depends on duty and profile, not only time.
  const mismatch = detect({ others: [], profileSpecializations: ["LIGHTING_ENGINEERING"] });
  const mm = mismatch.find((x) => x.type === "SPECIALIZATION_MISMATCH");
  check("OVR-SPECIALIZATION", "duty not in the profile produces a non-gating SPECIALIZATION_MISMATCH", mm && !mm.acceptanceGating);
  const profileChanged = detect({ others: [], profileSpecializations: ["LIGHTING_ENGINEERING", "VIDEO_PRODUCTION"] });
  check("OVR-SPECIALIZATION", "override becomes stale when the profile changes (same times)",
    cf.evaluateOverrides(profileChanged, [asOverride(mm)]).uncovered.find((u) => u.warning.type === "SPECIALIZATION_MISMATCH")?.staleOverrideIds.join() === "ovr1");
  const dutyChanged = cf.detectConflicts({ subject: { ...subject, dutySpecialization: "STAGE_SETUP" }, others: [], unavailability: [], profileSpecializations: ["LIGHTING_ENGINEERING"] });
  check("OVR-SPECIALIZATION", "override becomes stale when the duty changes", cf.evaluateOverrides(dutyChanged.warnings, [asOverride(mm)]).covered.length === 0);
  const resolved = detect({ others: [], profileSpecializations: ["SOUND_ENGINEERING", "LIGHTING_ENGINEERING"] });
  check("OVR-SPECIALIZATION", "when the profile gains the duty the warning disappears and the override is unmatched",
    !resolved.some((x) => x.type === "SPECIALIZATION_MISMATCH") && cf.evaluateOverrides(resolved, [asOverride(mm)]).unmatchedOverrideIds.join() === "ovr1");

  // Long duration / long travel warnings
  const long = cf.detectConflicts({ subject: { ...subject, schedule: sched("2026-12-20T08:00", "2026-12-21T09:00", 1500, 0) }, others: [], unavailability: [], profileSpecializations: profile });
  check("D8-LONG", "assignment > 24 h produces LONG_DURATION (overridable warning, not an error)", long.ok && long.warnings.some((x) => x.type === "LONG_DURATION" && !x.acceptanceGating));
  check("N2-TRAVEL", "travel > 1440 min produces LONG_TRAVEL", long.ok && long.warnings.some((x) => x.type === "LONG_TRAVEL"));

  // Transport duplication warnings
  const job = { ...fact("job", sched("2026-12-20T10:00", "2026-12-20T14:00", 120, 0), { response: "PENDING" }), dutySpecialization: null };
  const van = fact("van", sched("2026-12-20T08:30", "2026-12-20T09:30"), { shiftKind: "TRANSPORT" });
  const dup = cf.detectConflicts({ subject: job, others: [van], unavailability: [], profileSpecializations: [] });
  check("OVR-TRAVEL-DUP", "overlapping travel and TRANSPORT produce TRAVEL_DUPLICATES_TRANSPORT and OVERLAP (no automatic merge)",
    dup.ok && dup.warnings.some((x) => x.type === "TRAVEL_DUPLICATES_TRANSPORT") && dup.warnings.some((x) => x.type === "OVERLAP"));
  const confirmed = cf.detectConflicts({ subject: { ...job, travelBeforeCoveredById: "van" }, others: [van], unavailability: [], profileSpecializations: [] });
  check("OVR-TRAVEL-DUP", "explicitly confirmed duplicate removes both warnings", confirmed.ok && confirmed.warnings.length === 0);
  const fromTransport = cf.detectConflicts({ subject: { ...van, response: "PENDING", dutySpecialization: null }, others: [fact("job", sched("2026-12-20T10:00", "2026-12-20T14:00", 120, 0))], unavailability: [], profileSpecializations: [] });
  check("OVR-TRAVEL-DUP", "the warning is also raised from the TRANSPORT assignment's side", fromTransport.ok && fromTransport.warnings.some((x) => x.type === "TRAVEL_DUPLICATES_TRANSPORT"));
  // R1/R2 in conflict analysis: same coverage rules, applied pairwise.
  const linkedJob = { ...job, travelBeforeCoveredById: "van" };
  const run = (subj, others, o = {}) => cf.detectConflicts({ subject: subj, others, unavailability: [], profileSpecializations: [], ...o });
  const types = (r) => r.warnings.map((x) => `${x.type}:${x.relatedId}`).join();
  const unrelated = fact("other", sched("2026-12-20T08:45", "2026-12-20T09:15"));
  const withUnrelated = run(linkedJob, [van, unrelated]);
  check("R1-CONFLICTS", "a covered leg still conflicts with an unrelated assignment (not suppressed), but not with its own transport",
    withUnrelated.ok && types(withUnrelated) === "OVERLAP:other" && withUnrelated.warnings[0].acceptanceGating === true);
  const vanIntoWork = fact("van", sched("2026-12-20T09:30", "2026-12-20T10:30"), { shiftKind: "TRANSPORT" });
  const partialConflict = run(linkedJob, [vanIntoWork]);
  check("R1-CONFLICTS", "partial coverage: transport overlapping the operational time is still an OVERLAP",
    partialConflict.ok && partialConflict.warnings.some((x) => x.type === "OVERLAP" && x.relatedId === "van"));
  const farVan = fact("van", sched("2026-12-20T06:00", "2026-12-20T07:00"), { shiftKind: "TRANSPORT" });
  const farLink = run(linkedJob, [farVan]);
  check("R1-CONFLICTS", "non-overlapping link raises a non-gating TRAVEL_COVER_INVALID (NO_OVERLAP)",
    farLink.ok && types(farLink) === "TRAVEL_COVER_INVALID:BEFORE:van" && farLink.warnings[0].facts.endsWith("code=NO_OVERLAP") && !farLink.warnings[0].acceptanceGating);
  const declinedVanLink = run(linkedJob, [{ ...van, response: "DECLINED" }]);
  check("R1-CONFLICTS", "declined covering assignment: TRAVEL_COVER_INVALID (TARGET_INELIGIBLE), no overlap with a declined record",
    declinedVanLink.ok && types(declinedVanLink) === "TRAVEL_COVER_INVALID:BEFORE:van" && declinedVanLink.warnings[0].facts.endsWith("code=TARGET_INELIGIBLE"));
  const selfLink = run({ ...job, travelBeforeCoveredById: "job" }, []);
  check("R2-LINKS", "self-reference raises TRAVEL_COVER_INVALID in conflict analysis", selfLink.ok && selfLink.warnings[0]?.facts.endsWith("code=SELF_REFERENCE"));
  const unavCovered = run(linkedJob, [van], { unavailability: [{ id: "u9", start: T("2026-12-20T08:45"), end: T("2026-12-20T09:00") }] });
  check("R1-CONFLICTS", "unavailability is checked against the full effective interval, including covered travel",
    unavCovered.ok && unavCovered.warnings.some((x) => x.type === "UNAVAILABLE"));
  check("R1-CONFLICTS", "assignments of another employee are rejected in conflict analysis",
    !run(linkedJob, [{ ...van, assigneeId: "u2" }]).ok);
  check("R1-CONFLICTS", "workload and conflicts agree: covered journey gives no warnings and no conflict hours",
    run(linkedJob, [van]).warnings.length === 0 && wl.computeEmployeeWorkload([{ ...linkedJob, response: "ACCEPTED" }, van], dayOf("2026-12-20")).conflictMs === 0);

  check("OVR-DETECT", "legacy subject has no scheduling conflicts", !cf.detectConflicts({ subject: { ...legacy("l", "TODO"), dutySpecialization: null }, others: [], unavailability: [], profileSpecializations: [] }).ok);
}

// =============================================================================
// 9. Progress transitions (N4, N9, N11) and consistency with legacy rules
// =============================================================================

{
  const progress = (state, to, actor = "ASSIGNEE", o = {}) => lc.canTransitionProgress({ state, actor, to, assigneeActive: true, ...o });
  // Legacy: identical to the existing isAllowedTransition for TODO/IN_PROGRESS/DONE.
  let legacyMismatch = 0;
  for (const from of ["TODO", "IN_PROGRESS", "DONE"]) {
    for (const to of ["TODO", "IN_PROGRESS", "DONE"]) {
      for (const actor of ["ASSIGNEE", "MANAGER"]) {
        const r = progress(S(from, "NOT_REQUIRED", "LEGACY"), to, actor);
        if (r.ok !== isAllowedTransition(from, to, { isManager: actor === "MANAGER" })) legacyMismatch += 1;
      }
    }
  }
  check("LC-LEGACY", "legacy transitions match the existing production rules exactly (18 cases)", legacyMismatch === 0, `${legacyMismatch} mismatches`);
  const reopen = progress(S("DONE", "NOT_REQUIRED", "LEGACY"), "TODO", "MANAGER");
  check("LC-LEGACY", "legacy manager reopen preserved (DONE -> TODO) and flagged for the assignee lock", reopen.ok && reopen.reopen === true);
  check("N4-REOPEN", "legacy reopen rejected when the assignee is inactive",
    progress(S("DONE", "NOT_REQUIRED", "LEGACY"), "IN_PROGRESS", "MANAGER", { assigneeActive: false }).code === "ASSIGNEE_INACTIVE");
  check("N4-REOPEN", "other legacy changes for an inactive assignee unchanged",
    progress(S("TODO", "NOT_REQUIRED", "LEGACY"), "IN_PROGRESS", "MANAGER", { assigneeActive: false }).ok);
  // R4 on the progress axis: inactive assignee.
  const off = { assigneeActive: false };
  check("R4-INACTIVE", "inactive employee cannot change progress (scheduled or legacy)",
    progress(S("TODO", "ACCEPTED"), "IN_PROGRESS", "ASSIGNEE", off).code === "ASSIGNEE_INACTIVE" &&
    progress(S("TODO", "NOT_REQUIRED", "LEGACY"), "IN_PROGRESS", "ASSIGNEE", off).code === "ASSIGNEE_INACTIVE");
  check("R4-INACTIVE", "manager cannot start or reset scheduled work of an inactive employee",
    progress(S("TODO", "ACCEPTED"), "IN_PROGRESS", "MANAGER", off).code === "ASSIGNEE_INACTIVE" &&
    progress(S("IN_PROGRESS", "ACCEPTED"), "TODO", "MANAGER", { reason: "x", ...off }).code === "ASSIGNEE_INACTIVE");
  check("R4-INACTIVE", "administrative resolution: manager can cancel pending/accepted work of an inactive employee",
    progress(S("TODO", "PENDING"), "CANCELLED", "MANAGER", { reason: "Employee deactivated", ...off }).ok &&
    progress(S("IN_PROGRESS", "ACCEPTED"), "CANCELLED", "MANAGER", { reason: "Employee deactivated", ...off }).ok);
  check("R4-INACTIVE", "administrative resolution: manager can complete accepted work of an inactive employee (with reason when never started)",
    progress(S("TODO", "ACCEPTED"), "DONE", "MANAGER", { reason: "Work was done before deactivation", ...off }).audit === "assignment.manager_complete" &&
    progress(S("IN_PROGRESS", "ACCEPTED"), "DONE", "MANAGER", off).ok);
  check("R4-INACTIVE", "legacy compatibility: manager can still cancel or move open legacy tasks of an inactive employee",
    progress(S("TODO", "NOT_REQUIRED", "LEGACY"), "CANCELLED", "MANAGER", { reason: "Employee deactivated", ...off }).ok &&
    progress(S("IN_PROGRESS", "NOT_REQUIRED", "LEGACY"), "DONE", "MANAGER", off).ok);
  check("R4-INACTIVE", "missing activity input is rejected", progress(S("TODO", "ACCEPTED"), "IN_PROGRESS", "ASSIGNEE", { assigneeActive: undefined }).code === "ASSIGNEE_STATE_UNKNOWN");
  check("LC-LEGACY", "legacy IN_PROGRESS -> TODO needs no reason", progress(S("IN_PROGRESS", "NOT_REQUIRED", "LEGACY"), "TODO").ok);
  check("LC-LEGACY", "same status is a no-op", progress(S("TODO", "NOT_REQUIRED", "LEGACY"), "TODO").changed === false);

  // Scheduled
  check("LC-PROGRESS", "PENDING cannot enter IN_PROGRESS (worker or manager)",
    progress(S("TODO", "PENDING"), "IN_PROGRESS").code === "NOT_ACCEPTED" && progress(S("TODO", "PENDING"), "IN_PROGRESS", "MANAGER").code === "NOT_ACCEPTED");
  check("LC-PROGRESS", "PENDING cannot enter DONE", !progress(S("TODO", "PENDING"), "DONE", "MANAGER", { reason: "x" }).ok);
  check("LC-PROGRESS", "DECLINED cannot enter DONE or IN_PROGRESS",
    !progress(S("TODO", "DECLINED"), "DONE", "MANAGER", { reason: "x" }).ok && !progress(S("TODO", "DECLINED"), "IN_PROGRESS").ok);
  check("LC-PROGRESS", "ACCEPTED TODO -> IN_PROGRESS by the employee", progress(S("TODO", "ACCEPTED"), "IN_PROGRESS").ok);
  check("LC-PROGRESS", "ACCEPTED IN_PROGRESS -> DONE", progress(S("IN_PROGRESS", "ACCEPTED"), "DONE").ok);
  check("N11-CORRECTION", "scheduled IN_PROGRESS -> TODO requires a reason", progress(S("IN_PROGRESS", "ACCEPTED"), "TODO").code === "REASON_REQUIRED");
  const correction = progress(S("IN_PROGRESS", "ACCEPTED"), "TODO", "ASSIGNEE", { reason: "Started by mistake" });
  check("N11-CORRECTION", "with a reason it is an audited correction (acceptance kept)", correction.ok && correction.audit === "assignment.progress_correction" && correction.reason === "Started by mistake");
  check("N9-MANAGER-COMPLETE", "employee cannot complete never-started work", progress(S("TODO", "ACCEPTED"), "DONE").code === "MANAGER_ONLY");
  check("N9-MANAGER-COMPLETE", "manager completion requires a reason", progress(S("TODO", "ACCEPTED"), "DONE", "MANAGER").code === "REASON_REQUIRED");
  const mgrDone = progress(S("TODO", "ACCEPTED"), "DONE", "MANAGER", { reason: "Confirmed by the team lead by phone" });
  check("N9-MANAGER-COMPLETE", "manager completion with a reason is a dedicated audit action", mgrDone.ok && mgrDone.audit === "assignment.manager_complete");
  check("LC-PROGRESS", "scheduled DONE cannot be reopened (silently or by a manager)",
    progress(S("DONE", "ACCEPTED"), "TODO", "MANAGER", { reason: "x" }).code === "COMPLETED_LOCKED" && progress(S("DONE", "ACCEPTED"), "IN_PROGRESS", "MANAGER").code === "COMPLETED_LOCKED");
  for (const kind of ["LEGACY", "SCHEDULED"]) {
    const resp = kind === "LEGACY" ? "NOT_REQUIRED" : "ACCEPTED";
    check("LC-CANCEL", `${kind}: CANCELLED cannot be reopened`, ["TODO", "IN_PROGRESS", "DONE"].every((to) => progress(S("CANCELLED", resp, kind), to, "MANAGER", { reason: "x" }).code === "CANCELLED"));
    check("LC-CANCEL", `${kind}: only a manager can cancel`, progress(S("TODO", resp, kind), "CANCELLED", "ASSIGNEE", { reason: "x" }).code === "MANAGER_ONLY");
    check("LC-CANCEL", `${kind}: cancellation requires a reason`, progress(S("TODO", resp, kind), "CANCELLED", "MANAGER").code === "REASON_REQUIRED");
    check("LC-CANCEL", `${kind}: completed work cannot be cancelled`, progress(S("DONE", resp, kind), "CANCELLED", "MANAGER", { reason: "x" }).code === "COMPLETED_LOCKED");
    const c = progress(S("IN_PROGRESS", resp, kind), "CANCELLED", "MANAGER", { reason: "Event stopped" });
    check("LC-CANCEL", `${kind}: manager cancels ongoing work with a reason`, c.ok && c.audit === "assignment.cancel");
  }
  check("LC-CANCEL", "pending scheduled assignment can be cancelled (history keeps PENDING)", progress(S("TODO", "PENDING"), "CANCELLED", "MANAGER", { reason: "Shift reduced" }).ok);
  check("LC-CANCEL", "declined assignment cannot be cancelled (already inactive)", progress(S("TODO", "DECLINED"), "CANCELLED", "MANAGER", { reason: "x" }).code === "DECLINED_INACTIVE");
  check("LC-PROGRESS", "invalid stored combination is rejected", progress(S("IN_PROGRESS", "PENDING"), "DONE", "MANAGER").code === "INVALID_STATE");

  // Property: every allowed transition leads to a valid combination.
  let invalidResults = 0;
  let allowedCount = 0;
  for (const kind of ["LEGACY", "SCHEDULED"]) {
    for (const response of RESPONSES) {
      for (const from of STATUSES) {
        const state = { kind, status: from, response };
        if (!lc.isValidCombination(state)) continue;
        for (const to of STATUSES) {
          for (const actor of ["ASSIGNEE", "MANAGER"]) {
            const r = progress(state, to, actor, { reason: "Reason" });
            if (r.ok) {
              allowedCount += 1;
              if (!lc.isValidCombination({ ...state, status: to })) invalidResults += 1;
            }
          }
        }
      }
    }
  }
  check("LC-PROGRESS", `every allowed progress transition (${allowedCount}) ends in a valid combination`, invalidResults === 0 && allowedCount > 0);
}

// =============================================================================
// 10. Schedule changes, reconfirmation and shift reschedule preview (D10, N1)
// =============================================================================

{
  const now = T("2026-12-18T09:00");
  const base = sched("2026-12-20T10:00", "2026-12-20T18:00", 60, 0);
  const change = (state, next, o = {}) => lc.classifyScheduleChange({ state, previous: base, next, now, ...o });

  const material = change(S("TODO", "ACCEPTED"), sched("2026-12-20T11:00", "2026-12-20T18:00", 60, 0));
  check("D10-RECONFIRM", "material time change of a future accepted assignment requires reconfirmation",
    material.ok && material.effect === "RECONFIRM" && material.responseAfter === "PENDING" && material.recheckConflicts);
  const nonMaterial = change(S("TODO", "ACCEPTED"), sched("2026-12-20T10:30", "2026-12-20T18:00", 90, 0));
  check("D10-RECONFIRM", "change that keeps the effective interval is not material (no reset)",
    nonMaterial.ok && nonMaterial.effect === "APPLY" && nonMaterial.material === false && nonMaterial.responseAfter === "ACCEPTED");
  check("D10-RECONFIRM", "no time change at all (e.g. only the title changed) -> UNCHANGED", change(S("TODO", "ACCEPTED"), base).effect === "UNCHANGED");
  const travelChange = change(S("TODO", "ACCEPTED"), sched("2026-12-20T10:00", "2026-12-20T18:00", 120, 0));
  check("D13-RECONFIRM", "travel change that moves the effective start requires reconfirmation", travelChange.effect === "RECONFIRM");
  check("D10-RECONFIRM", "material change of a PENDING assignment keeps it pending and rechecks conflicts",
    change(S("TODO", "PENDING"), sched("2026-12-20T12:00", "2026-12-20T18:00", 60, 0)).effect === "KEEP_PENDING");
  check("D10-ONGOING", "in-progress work is protected from silent rescheduling",
    change(S("IN_PROGRESS", "ACCEPTED"), sched("2026-12-20T10:00", "2026-12-20T20:00", 60, 0)).effect === "BLOCKED_ONGOING");
  check("D10-ONGOING", "accepted work whose effective start has passed counts as ongoing",
    lc.classifyScheduleChange({ state: S("TODO", "ACCEPTED"), previous: base, next: sched("2026-12-20T12:00", "2026-12-20T18:00", 60, 0), now: T("2026-12-20T09:30") }).effect === "BLOCKED_ONGOING");
  check("D10-ONGOING", "controlled end-only adjustment of ongoing work (no reset)",
    change(S("IN_PROGRESS", "ACCEPTED"), sched("2026-12-20T10:00", "2026-12-20T20:00", 60, 0), { allowOngoingEndAdjustment: true }).effect === "ONGOING_END_ADJUST");
  check("D10-ONGOING", "the controlled adjustment can never move the start",
    change(S("IN_PROGRESS", "ACCEPTED"), sched("2026-12-20T09:00", "2026-12-20T20:00", 60, 0), { allowOngoingEndAdjustment: true }).effect === "BLOCKED_ONGOING");
  check("D10-COMPLETED", "completed assignment history cannot be rescheduled",
    change(S("DONE", "ACCEPTED"), sched("2026-12-20T11:00", "2026-12-20T18:00", 60, 0)).effect === "BLOCKED_COMPLETED");
  check("D10-COMPLETED", "completed assignment with no change is unchanged", change(S("DONE", "ACCEPTED"), base).effect === "UNCHANGED");
  check("D10-TERMINAL", "cancelled and declined assignments are skipped (history unchanged)",
    change(S("CANCELLED", "ACCEPTED"), sched("2026-12-20T11:00", "2026-12-20T18:00")).effect === "SKIP_TERMINAL" &&
    change(S("TODO", "DECLINED"), sched("2026-12-20T11:00", "2026-12-20T18:00")).effect === "SKIP_TERMINAL");
  check("D10-RECONFIRM", "invalid new schedule rejected", change(S("TODO", "ACCEPTED"), sched("2026-12-20T18:00", "2026-12-20T10:00")).code === "INVALID_SCHEDULE");
  check("D10-RECONFIRM", "legacy assignments have no schedule", change(S("TODO", "NOT_REQUIRED", "LEGACY"), base).code === "NOT_SCHEDULED");

  // Shift reschedule preview: shift 10:00-18:00 moved to 12:00-20:00.
  const oldShift = { start: T("2026-12-20T10:00"), end: T("2026-12-20T18:00") };
  const newShift = { start: T("2026-12-20T12:00"), end: T("2026-12-20T20:00") };
  const item = (id, state, timing, travel = [0, 0]) => {
    const planned = et.plannedFromShift(oldShift, timing).value;
    return { assignmentId: id, state, timing, current: { plannedStart: planned.start, plannedEnd: planned.end, travelBeforeMinutes: travel[0], travelAfterMinutes: travel[1] } };
  };
  const inherit = { mode: "INHERIT", startOffsetMinutes: 0, endOffsetMinutes: 0 };
  const early = { mode: "OFFSET", startOffsetMinutes: -60, endOffsetMinutes: 0 };
  const preview = rec("preview", lc.planShiftReschedule({
    newShift,
    now,
    items: [
      item("a-inherit", S("TODO", "ACCEPTED"), inherit, [30, 0]),
      item("b-offset", S("TODO", "ACCEPTED"), early),
      item("c-pending", S("TODO", "PENDING"), inherit),
      item("d-declined", S("TODO", "DECLINED"), inherit),
    ],
  }));
  const byId = Object.fromEntries(preview.items.map((i) => [i.assignmentId, i]));
  check("N1-TIMING", "inherited timing recalculated from the new shift", byId["a-inherit"].next.plannedStart === newShift.start && byId["a-inherit"].next.plannedEnd === newShift.end);
  check("N1-TIMING", "relative offset preserved (still 60 min before the shift)", byId["b-offset"].next.plannedStart === newShift.start - 60 * M);
  check("D13-TRAVEL", "travel minutes preserved through a reschedule", byId["a-inherit"].next.travelBeforeMinutes === 30);
  check("D10-RECONFIRM", "preview: accepted rows need reconfirmation, pending rows stay pending, declined rows untouched",
    byId["a-inherit"].decision.effect === "RECONFIRM" && byId["b-offset"].decision.effect === "RECONFIRM" &&
    byId["c-pending"].decision.effect === "KEEP_PENDING" && byId["d-declined"].decision.effect === "SKIP_TERMINAL" &&
    byId["d-declined"].next.plannedStart === oldShift.start);
  check("D10-RECONFIRM", "preview not blocked when no item is ongoing or completed", preview.blocked === false);
  const blockedPreview = lc.planShiftReschedule({ newShift, now, items: [item("done", S("DONE", "ACCEPTED"), inherit), item("ok", S("TODO", "PENDING"), inherit)] });
  check("D10-COMPLETED", "preview with completed work is blocked as a whole", blockedPreview.ok && blockedPreview.blocked === true);
  check("N1-TIMING", "offsets that leave no working time after the move are rejected",
    lc.planShiftReschedule({ newShift: { start: newShift.start, end: newShift.start + 30 * M }, now, items: [item("o", S("TODO", "PENDING"), { mode: "OFFSET", startOffsetMinutes: 60, endOffsetMinutes: 0 })] }).code === "INVALID_TIMING");
}

// =============================================================================
// 11. Deactivation blockers (D9, N5)
// =============================================================================

{
  const now = T("2026-12-20T12:00");
  const future = sched("2026-12-22T09:00", "2026-12-22T17:00");
  const ongoing = sched("2026-12-20T09:00", "2026-12-20T17:00");
  const past = sched("2026-12-10T09:00", "2026-12-10T17:00");
  const cases = [
    ["legacy TODO", S("TODO", "NOT_REQUIRED", "LEGACY"), null, "UNSCHEDULED_LEGACY"],
    ["legacy IN_PROGRESS", S("IN_PROGRESS", "NOT_REQUIRED", "LEGACY"), null, "UNSCHEDULED_LEGACY"],
    ["legacy DONE", S("DONE", "NOT_REQUIRED", "LEGACY"), null, null],
    ["legacy CANCELLED", S("CANCELLED", "NOT_REQUIRED", "LEGACY"), null, null],
    ["scheduled PENDING future", S("TODO", "PENDING"), future, "FUTURE"],
    ["scheduled ACCEPTED future", S("TODO", "ACCEPTED"), future, "FUTURE"],
    ["scheduled ACCEPTED ongoing (TODO)", S("TODO", "ACCEPTED"), ongoing, "ONGOING"],
    ["scheduled ACCEPTED IN_PROGRESS", S("IN_PROGRESS", "ACCEPTED"), ongoing, "ONGOING"],
    ["scheduled ACCEPTED overdue TODO", S("TODO", "ACCEPTED"), past, "OVERDUE"],
    ["scheduled PENDING overdue", S("TODO", "PENDING"), past, "OVERDUE"],
    ["scheduled IN_PROGRESS overdue", S("IN_PROGRESS", "ACCEPTED"), past, "OVERDUE"],
    ["scheduled DECLINED", S("TODO", "DECLINED"), future, null],
    ["scheduled CANCELLED", S("CANCELLED", "ACCEPTED"), future, null],
    ["scheduled DONE", S("DONE", "ACCEPTED"), past, null],
  ];
  for (const [label, state, schedule, expected] of cases) {
    const category = lc.classifyBlocker(state, schedule, now);
    check("D9-DEACTIVATION", `${label}: ${expected ? `blocks (${expected})` : "does not block"}`, category === expected && lc.isDeactivationBlocker(state) === (expected !== null));
  }
  const impact = rec("impact", lc.deactivationImpact([
    { id: "z", state: S("TODO", "ACCEPTED"), schedule: past },
    { id: "a", state: S("DONE", "ACCEPTED"), schedule: past },
    { id: "m", state: S("TODO", "NOT_REQUIRED", "LEGACY"), schedule: null },
  ], now));
  check("D9-DEACTIVATION", "impact lists blockers in a deterministic order and blocks", impact.blocked && impact.blockers.map((b) => b.id).join() === "m,z");
  check("D9-DEACTIVATION", "no unresolved work -> not blocked", lc.deactivationImpact([], now).blocked === false);
}

// =============================================================================
// Output, coverage matrix and time-zone independence
// =============================================================================

const failed = results.filter((r) => !r.ok);
const digest = createHash("sha256").update(JSON.stringify(digestParts)).digest("hex");

if (IS_CHILD) {
  console.log(JSON.stringify({
    tz: process.env.TZ ?? null,
    resolvedTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    localOffsetMinutes: new Date(Date.UTC(2026, 6, 1)).getTimezoneOffset(),
    passed: results.length - failed.length,
    failed: failed.length,
    digest,
  }));
  process.exit(failed.length === 0 ? 0 : 1);
}

// Re-run in child processes with different machine time zones.
const scriptPath = fileURLToPath(import.meta.url);
const zones = ["UTC", "America/New_York", "Asia/Tokyo"];
const children = zones.map((tz) => {
  const run = spawnSync(process.execPath, [...process.execArgv, scriptPath, "--child"], { env: { ...process.env, TZ: tz }, encoding: "utf8" });
  try {
    return { tz, ...JSON.parse(run.stdout.trim().split("\n").pop()) };
  } catch {
    return { tz, error: (run.stderr || run.stdout || "no output").slice(0, 500) };
  }
});
for (const child of children) {
  check("D2-TZ-INDEPENDENCE", `machine TZ=${child.tz}: all checks pass with identical results`,
    !child.error && child.failed === 0 && child.digest === digest, child.error ?? `failed=${child.failed} digest=${child.digest?.slice(0, 12)}`);
}
const offsets = new Set(children.filter((c) => !c.error).map((c) => c.localOffsetMinutes));
check("D2-TZ-INDEPENDENCE", "the machine time zone really differed between the runs", offsets.size === zones.length,
  JSON.stringify(children.map((c) => [c.tz, c.resolvedTimeZone, c.localOffsetMinutes])));

const finalFailed = results.filter((r) => !r.ok);
for (const r of results) {
  if (!r.ok) console.log(`FAIL  [${r.rule}] ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
}

// Coverage matrix: business rule -> number of checks.
const matrix = new Map();
for (const r of results) {
  const entry = matrix.get(r.rule) ?? { total: 0, passed: 0 };
  entry.total += 1;
  if (r.ok) entry.passed += 1;
  matrix.set(r.rule, entry);
}
console.log("\nCoverage matrix (business rule -> checks passed / total):");
for (const [rule, { total, passed }] of [...matrix.entries()].sort()) {
  console.log(`  ${rule.padEnd(22)} ${String(passed).padStart(3)} / ${total}`);
}
for (const child of children) {
  console.log(`(info) child TZ=${child.tz}: resolved=${child.resolvedTimeZone ?? "?"}, offset=${child.localOffsetMinutes ?? "?"} min, digest=${child.digest?.slice(0, 16) ?? "-"}`);
}
console.log(`\nResult digest: ${digest.slice(0, 16)}`);
console.log(`${results.length - finalFailed.length} passed, ${finalFailed.length} failed (${results.length} checks).`);
process.exit(finalFailed.length === 0 ? 0 : 1);
