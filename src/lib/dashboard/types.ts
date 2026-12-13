// Management Dashboard lists (docs/MANAGEMENT_DASHBOARD_PLAN.md §4). Pure and
// safe to import in the browser.

/** Every drill-down list, with the heading it is shown under. */
export const DASHBOARD_LISTS = {
  upcoming: "Upcoming events",
  active: "Active events",
  inactiveManagers: "Events with an inactive responsible manager",
  notReady: "Shifts that are not ready",
  shortages: "Staffing shortages",
  missingLeads: "Shifts without a confirmed Team Lead",
  pending: "Answers awaited",
  conflicts: "Unresolved scheduling conflicts",
  reports: "Work reports awaiting review",
  attendance: "Missing attendance",
  done: "Work done",
  openWork: "Ended work still open",
  notPerformed: "Work not performed",
  lateAcceptances: "Late acceptances",
  lateWithdrawals: "Late withdrawals",
  unavailable: "Employees with declared time off",
} as const;
export type DashboardList = keyof typeof DASHBOARD_LISTS;

/** One record behind a count, with the page that shows it. */
export type DashboardItem = {
  id: string;
  title: string;
  subtitle: string | null;
  note: string | null;
  startsAt: string | null;
  endsAt: string | null;
  href: string;
};

export const DASHBOARD_PAGE_SIZE = 50;
export const DASHBOARD_EVENT_PAGE_SIZE = 20;
/** Above these the dashboard refuses instead of showing partial totals. */
export const DASHBOARD_LIMITS = { events: 500, shifts: 2000, assignments: 6000 } as const;
