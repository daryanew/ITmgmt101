import Link from "next/link";
import { redirect } from "next/navigation";
import { SignIn } from "@/components/sign-in";
import { SignOutButton } from "@/components/sign-out-button";
import { TeamWorkspace } from "@/components/team-workspace";
import { getCurrentUser } from "@/lib/auth/session";

export default async function TeamPage() {
  const user = await getCurrentUser();

  if (!user) return <SignIn />;
  if (user.role !== "MANAGER") redirect("/");

  return (
    <main className="page-shell">
      <header className="topbar">
        <Link className="wordmark" href="/">IOSIS<span> / OPERATIONS</span></Link>
        <div className="topbar-actions">
          <Link className="text-button" href="/">Workspace</Link>
          <SignOutButton />
        </div>
      </header>
      <section className="welcome compact-welcome">
        <p className="eyebrow">MANAGER WORKSPACE</p>
        <h1>Team &amp; assignments</h1>
        <p className="subheading">Manage access and keep work moving across your team.</p>
      </section>
      <TeamWorkspace />
      <footer className="page-footer">IOSIS OPERATIONS HUB <span>TEAM WORKSPACE</span></footer>
    </main>
  );
}
