import Link from "next/link";
import { getDevSignInOptions, isDevAuthAvailable } from "@/lib/auth/dev-auth";
import { parseRole } from "@/lib/auth/permissions";
import { getCurrentUser } from "@/lib/auth/session";
import { AppHeader, MANAGER_NAV, WORKER_NAV } from "@/components/app-header";
import { EmployeeHome } from "@/components/my/assignments";
import { MyAssignments } from "@/components/my-assignments";
import { SignIn } from "@/components/sign-in";
import { SignOutButton } from "@/components/sign-out-button";

const managerModules: { title: string; detail: string; status: string; href?: string }[] = [
  { title: "Schedule", detail: "Plan shifts, staff them and follow the answers", status: "Open calendar", href: "/schedule" },
  { title: "Workload", detail: "Compare planned time across the team", status: "Open report", href: "/workload" },
  { title: "Employees", detail: "Directory, profiles and employee registration", status: "Open directory", href: "/employees" },
  { title: "Assignments", detail: "Create, allocate and track assigned work", status: "Open workspace", href: "/team" },
  { title: "Equipment", detail: "Availability and condition tracking", status: "Coming soon" },
  { title: "Events", detail: "Plan events with their shifts, staffing and attendance", status: "Open events", href: "/events" },
];

export default async function HomePage() {
  const user = await getCurrentUser();

  if (!user) {
    const devSignInOptions = (await isDevAuthAvailable("page")) ? await getDevSignInOptions() : undefined;
    return <SignIn devSignInOptions={devSignInOptions} />;
  }

  // Deny by default: only known roles get a workspace. An unknown role must
  // never fall through to the worker workspace.
  switch (parseRole(user.role)) {
    case "MANAGER":
      return <ManagerWorkspace displayName={user.displayName} />;
    case "WORKER":
      return <WorkerWorkspace displayName={user.displayName} />;
    default:
      return <AccessNotConfigured />;
  }
}

function ManagerWorkspace({ displayName }: { displayName: string }) {
  return (
    <main className="page-shell">
      <AppHeader nav={MANAGER_NAV} />
      <section className="welcome">
        <p className="eyebrow">MANAGER WORKSPACE</p>
        <h1>Good to have you here, {displayName}.</h1>
        <p className="subheading">Your operations workspace is ready to grow with your team.</p>
      </section>
      <section className="module-grid" aria-label="Operations modules">
        {managerModules.map((module, index) => {
          const content = (
            <>
              <span className="module-index">0{index + 1}</span>
              <div>
                <h2>{module.title}</h2>
                <p>{module.detail}</p>
              </div>
              <span className={`module-status${module.href ? " module-status-live" : ""}`}>{module.status}</span>
            </>
          );
          return module.href ? (
            <Link className="module-card module-card-link" href={module.href} key={module.title}>
              {content}
            </Link>
          ) : (
            <article className="module-card" key={module.title}>
              {content}
            </article>
          );
        })}
      </section>
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>FOUNDATION PREVIEW</span></footer>
    </main>
  );
}

function WorkerWorkspace({ displayName }: { displayName: string }) {
  return (
    <main className="page-shell">
      <AppHeader nav={WORKER_NAV} />
      <section className="welcome compact">
        <p className="eyebrow">WORKER WORKSPACE</p>
        <h1>Welcome, {displayName}.</h1>
        <p className="subheading">Your shifts, answers and tasks. Times are Tashkent time.</p>
      </section>
      <EmployeeHome />
      <MyAssignments />
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>FOUNDATION PREVIEW</span></footer>
    </main>
  );
}

function AccessNotConfigured() {
  return (
    <main className="page-shell">
      <header className="topbar">
        <Link className="wordmark" href="/">IOSIS<span> / OPERATIONS</span></Link>
        <SignOutButton />
      </header>
      <section className="welcome">
        <p className="eyebrow">ACCESS NOT CONFIGURED</p>
        <h1>Your access is not set up yet.</h1>
        <p className="subheading">Your account does not have a workspace role. Ask a manager to configure your access.</p>
      </section>
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>FOUNDATION PREVIEW</span></footer>
    </main>
  );
}
