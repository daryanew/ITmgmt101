"use client";

import Link from "next/link";

export default function EmployeesError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main className="page-shell">
      <section className="worker-empty">
        <span className="empty-mark">!</span>
        <h2>Something went wrong</h2>
        <p>Employee information could not be loaded. Please try again.</p>
        <div className="form-actions centered">
          <button className="button-primary" onClick={reset} type="button">
            Try again
          </button>
          <Link className="button-secondary" href="/">
            Back to workspace
          </Link>
        </div>
      </section>
    </main>
  );
}
