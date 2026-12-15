import Link from "next/link";
import { getDevSignInOptions, isDevAuthAvailable } from "@/lib/auth/dev-auth";
import { parseRole } from "@/lib/auth/permissions";
import { getCurrentUser } from "@/lib/auth/session";
import { AppHeader, MANAGER_NAV, WORKER_NAV } from "@/components/app-header";
import { Dashboard } from "@/components/dashboard/dashboard";
import { EmployeeHome } from "@/components/my/assignments";
import { MyAssignments } from "@/components/my-assignments";
import { SignIn } from "@/components/sign-in";
import { SignOutButton } from "@/components/sign-out-button";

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
      return <ManagerWorkspace />;
    case "WORKER":
      return <WorkerWorkspace displayName={user.displayName} />;
    default:
      return <AccessNotConfigured />;
  }
}

function ManagerWorkspace() {
  return (
    <main className="page-shell">
      <AppHeader nav={MANAGER_NAV} />
      <Dashboard />
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>TIMES ARE ASIA/TASHKENT</span></footer>
    </main>
  );
}

function WorkerWorkspace({ displayName }: { displayName: string }) {
  return (
    <main className="page-shell">
      <AppHeader nav={WORKER_NAV} />
      <section className="welcome compact">
        <h1>Welcome, {displayName}.</h1>
      </section>
      <EmployeeHome />
      <MyAssignments />
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>TIMES ARE ASIA/TASHKENT</span></footer>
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
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>TIMES ARE ASIA/TASHKENT</span></footer>
    </main>
  );
}
