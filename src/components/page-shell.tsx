import { AppHeader, MANAGER_NAV, WORKER_NAV } from "@/components/app-header";

/** Header, content and footer of a scheduling page. */
export function PageShell({ role, children }: { role: "MANAGER" | "WORKER"; children: React.ReactNode }) {
  return (
    <main className="page-shell">
      <AppHeader nav={role === "MANAGER" ? MANAGER_NAV : WORKER_NAV} />
      {children}
      <footer className="page-footer">
        IOSIS OPERATIONS HUB <span>TIMES ARE ASIA/TASHKENT</span>
      </footer>
    </main>
  );
}
