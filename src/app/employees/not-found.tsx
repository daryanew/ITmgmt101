import Link from "next/link";

export default function EmployeeNotFound() {
  return (
    <main className="page-shell">
      <section className="worker-empty">
        <span className="empty-mark">?</span>
        <h2>Employee not found</h2>
        <p>This page does not exist or you do not have access to it.</p>
        <div className="form-actions centered">
          <Link className="button-secondary" href="/">
            Back to workspace
          </Link>
        </div>
      </section>
    </main>
  );
}
