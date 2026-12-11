export default function EmployeesLoading() {
  return (
    <main className="page-shell" aria-busy="true">
      <section className="welcome compact">
        <p className="eyebrow">EMPLOYEES</p>
        <h1>Loading…</h1>
      </section>
      <div className="loading-panel" role="status">
        <span className="notice-dot" />
        Loading employee information…
      </div>
    </main>
  );
}
