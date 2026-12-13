import Link from "next/link";
import { NavLinks } from "@/components/nav-links";
import { SignOutButton } from "@/components/sign-out-button";

export type NavItem = { href: string; label: string };

/** The existing IOSIS top bar, with optional navigation links. */
export function AppHeader({ nav = [] }: { nav?: NavItem[] }) {
  return (
    <header className="topbar">
      <Link className="wordmark" href="/">IOSIS<span> / OPERATIONS</span></Link>
      <div className="topbar-actions">
        {nav.length > 0 && <NavLinks className={nav === WORKER_NAV ? "app-nav app-nav-worker" : "app-nav"} items={nav} label="Main" />}
        <SignOutButton />
      </div>
      {/* Employees get bottom tabs on phones; the top links are hidden there. */}
      {nav === WORKER_NAV && <NavLinks className="bottom-tabs" items={WORKER_TABS} label="Sections" />}
    </header>
  );
}

export const MANAGER_NAV: NavItem[] = [
  { href: "/", label: "Workspace" },
  { href: "/schedule", label: "Schedule" },
  { href: "/events", label: "Events" },
  { href: "/employees", label: "Employees" },
  { href: "/availability", label: "Availability" },
  { href: "/attendance", label: "Attendance" },
  { href: "/workload", label: "Workload" },
  { href: "/team", label: "Assignments" },
];

export const WORKER_NAV: NavItem[] = [
  { href: "/", label: "Workspace" },
  { href: "/my/schedule", label: "My schedule" },
  { href: "/my/availability", label: "Availability" },
  { href: "/my/workload", label: "Workload" },
  { href: "/profile", label: "My profile" },
];

const WORKER_TABS: NavItem[] = [
  { href: "/", label: "Home" },
  { href: "/my/schedule", label: "Schedule" },
  { href: "/my/availability", label: "Time off" },
  { href: "/my/workload", label: "Workload" },
  { href: "/profile", label: "Profile" },
];
