import Link from "next/link";
import { SignOutButton } from "@/components/sign-out-button";

export type NavItem = { href: string; label: string };

/** The existing IOSIS top bar, with optional navigation links. */
export function AppHeader({ nav = [] }: { nav?: NavItem[] }) {
  return (
    <header className="topbar">
      <Link className="wordmark" href="/">IOSIS<span> / OPERATIONS</span></Link>
      <div className="topbar-actions">
        {nav.length > 0 && (
          <nav className="app-nav" aria-label="Main">
            {nav.map((item) => (
              <Link href={item.href} key={item.href}>
                {item.label}
              </Link>
            ))}
          </nav>
        )}
        <SignOutButton />
      </div>
    </header>
  );
}

export const MANAGER_NAV: NavItem[] = [
  { href: "/", label: "Workspace" },
  { href: "/employees", label: "Employees" },
  { href: "/team", label: "Team & assignments" },
];

export const WORKER_NAV: NavItem[] = [
  { href: "/", label: "Workspace" },
  { href: "/profile", label: "My profile" },
];
