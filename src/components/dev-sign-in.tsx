"use client";

import { useState } from "react";
import type { DevSignInOption } from "@/lib/auth/dev-auth";

type DevSignInProps = {
  options: DevSignInOption[];
};

export function DevSignIn({ options }: DevSignInProps) {
  const managers = options.filter((option) => option.role === "MANAGER");
  const workers = options.filter((option) => option.role === "WORKER");
  const [managerKey, setManagerKey] = useState(managers[0]?.key ?? "");
  const [workerKey, setWorkerKey] = useState(workers[0]?.key ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signIn(persona: string) {
    setPending(true);
    setError(null);
    try {
      const response = await fetch("/api/auth/dev-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ persona }),
      });
      if (response.ok) {
        window.location.assign("/");
        return;
      }
      const result: { error?: string } = await response.json().catch(() => ({}));
      setError(result.error ?? "Development sign-in is not available.");
    } catch {
      setError("Unable to reach the sign-in service.");
    }
    setPending(false);
  }

  return (
    <section className="dev-sign-in" aria-label="Development sign-in">
      <p className="dev-sign-in-label">DEVELOPMENT ONLY · LOCAL DEMO USERS</p>
      {options.length === 0 ? (
        <p className="dev-sign-in-hint">No demo users found. Run <code>npm run db:seed</code> first.</p>
      ) : (
        <div className="dev-sign-in-rows">
          {managers.length > 0 && (
            <div className="dev-sign-in-row">
              <select
                aria-label="Demo manager"
                className="dev-sign-in-select"
                disabled={pending}
                onChange={(event) => setManagerKey(event.target.value)}
                value={managerKey}
              >
                {managers.map((manager) => (
                  <option key={manager.key} value={manager.key}>
                    {manager.label} — {manager.displayName}
                  </option>
                ))}
              </select>
              <button className="sign-out" disabled={pending || !managerKey} onClick={() => signIn(managerKey)} type="button">
                Sign in as Manager
              </button>
            </div>
          )}
          {workers.length > 0 && (
            <div className="dev-sign-in-row">
              <select
                aria-label="Demo worker"
                className="dev-sign-in-select"
                disabled={pending}
                onChange={(event) => setWorkerKey(event.target.value)}
                value={workerKey}
              >
                {workers.map((worker) => (
                  <option key={worker.key} value={worker.key}>
                    {worker.label} — {worker.displayName}
                  </option>
                ))}
              </select>
              <button className="sign-out" disabled={pending || !workerKey} onClick={() => signIn(workerKey)} type="button">
                Sign in as Worker
              </button>
            </div>
          )}
        </div>
      )}
      {error && (
        <p className="dev-sign-in-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
