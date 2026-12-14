import Link from "next/link";
import { AppNav } from "@/components/app-nav";
import { NavLinks } from "@/components/nav-links";
import { SignOutButton } from "@/components/sign-out-button";
import type { IconName } from "@/components/ui/icons";

export type NavItem = { href: string; label: string; icon: IconName };

/**
 * The application navigation: a sidebar on desktop, an icon rail on tablet and
 * a top bar with a menu (managers) or bottom tabs (employees) on phones.
 */
export function AppHeader({ nav = [] }: { nav?: NavItem[] }) {
  const worker = nav === WORKER_NAV;
  return (
    <header className={worker ? "topbar topbar-worker" : "topbar"}>
      <Link className="wordmark" href="/">IOSIS<span> / OPERATIONS</span></Link>
      {nav.length > 0 && <AppNav collapsible={!worker} items={nav} />}
      <SignOutButton />
      {/* Employees get bottom tabs on phones; the other links are hidden there. */}
      {worker && <NavLinks className="bottom-tabs" items={WORKER_TABS} label="Sections" />}
    </header>
  );
}

export const MANAGER_NAV: NavItem[] = [
  { href: "/", label: "Dashboard", icon: "dashboard" },
  { href: "/schedule", label: "Schedule", icon: "schedule" },
  { href: "/events", label: "Events", icon: "events" },
  { href: "/employees", label: "Employees", icon: "people" },
  { href: "/availability", label: "Availability", icon: "availability" },
  { href: "/attendance", label: "Attendance", icon: "attendance" },
  { href: "/workload", label: "Workload", icon: "workload" },
  { href: "/team", label: "Assignments", icon: "tasks" },
];

export const WORKER_NAV: NavItem[] = [
  { href: "/", label: "Workspace", icon: "dashboard" },
  { href: "/my/schedule", label: "My schedule", icon: "schedule" },
  { href: "/my/availability", label: "Availability", icon: "availability" },
  { href: "/my/workload", label: "Workload", icon: "workload" },
  { href: "/profile", label: "My profile", icon: "profile" },
];

const WORKER_TABS: NavItem[] = [
  { href: "/", label: "Home", icon: "dashboard" },
  { href: "/my/schedule", label: "Schedule", icon: "schedule" },
  { href: "/my/availability", label: "Time off", icon: "availability" },
  { href: "/my/workload", label: "Workload", icon: "workload" },
  { href: "/profile", label: "Profile", icon: "profile" },
];
