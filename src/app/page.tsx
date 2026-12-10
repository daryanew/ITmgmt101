import Link from "next/link";
import { getCurrentUser } from "@/lib/auth/session";
import { MyAssignments } from "@/components/my-assignments";
import { SignIn } from "@/components/sign-in";
import { SignOutButton } from "@/components/sign-out-button";

const managerModules = [
  { title: "Team & assignments", detail: "Manage team members and assigned work", status: "Open workspace", href: "/team" },
  { title: "Equipment", detail: "Availability and condition tracking", status: "Coming soon" },
  { title: "Operations", detail: "Events and activity overview", status: "Coming soon" },
];

export default async function HomePage() {
  const user = await getCurrentUser();

  if (!user) {
    return <SignIn />;
  }

  if (user.role === "MANAGER") {
    return (
      <main className="page-shell">
        <header className="topbar">
          <Link className="wordmark" href="/">IOSIS<span> / OPERATIONS</span></Link>
          <SignOutButton />
        </header>
        <section className="welcome">
          <p className="eyebrow">MANAGER WORKSPACE</p>
          <h1>Good to have you here, {user.displayName}.</h1>
          <p className="subheading">Your operations workspace is ready to grow with your team.</p>
        </section>
        <section className="module-grid" aria-label="Operations modules">
          {managerModules.map((module, index) => (
            module.href ? (
              <Link className="module-card module-card-link" href={module.href} key={module.title}>
                <span className="module-index">0{index + 1}</span>
                <div>
                  <h2>{module.title}</h2>
                  <p>{module.detail}</p>
                </div>
                <span className="module-status">{module.status}</span>
              </Link>
            ) : (
              <article className="module-card" key={module.title}>
                <span className="module-index">0{index + 1}</span>
                <div>
                  <h2>{module.title}</h2>
                  <p>{module.detail}</p>
                </div>
                <span className="module-status">{module.status}</span>
              </article>
            )
          ))}
        </section>
        <footer className="page-footer">IOSIS OPERATIONS HUB <span>FOUNDATION PREVIEW</span></footer>
      </main>
    );
  }

  return (
    <main className="page-shell">
      <header className="topbar">
        <Link className="wordmark" href="/">IOSIS<span> / OPERATIONS</span></Link>
        <SignOutButton />
      </header>
      <section className="welcome">
        <p className="eyebrow">WORKER WORKSPACE</p>
        <h1>Welcome, {user.displayName}.</h1>
        <p className="subheading">Your assignments and status updates are here.</p>
      </section>
      <MyAssignments />
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>FOUNDATION PREVIEW</span></footer>
    </main>
  );
}
