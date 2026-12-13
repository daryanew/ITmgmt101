"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { DeactivationImpact } from "@/components/employees/deactivation-impact";

type StatusToggleProps = {
  employeeId: string;
  isActive: boolean;
  isSelf: boolean;
};

/** Activate / deactivate with an inline confirmation step. Rules are enforced on the server. */
export function StatusToggle({ employeeId, isActive, isSelf }: StatusToggleProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (isSelf && isActive) {
    return (
      <section className="profile-section">
        <h2>Account status</h2>
        <p className="muted-text">You cannot deactivate your own account.</p>
      </section>
    );
  }

  async function submit() {
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/employees/${employeeId}/status`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !isActive }),
      });
      if (response.ok) {
        setConfirming(false);
        router.refresh();
      } else {
        const result: { error?: string } = await response.json().catch(() => ({}));
        setError(result.error ?? "The status could not be changed.");
      }
    } catch {
      setError("Unable to reach the server. Please try again.");
    }
    setPending(false);
  }

  const action = isActive ? "Deactivate" : "Activate";

  return (
    <section className="profile-section">
      <h2>Account status</h2>
      <p className="section-hint">
        {isActive
          ? "Deactivating signs the employee out everywhere and blocks new sign-ins."
          : "Activating allows the employee to sign in again. They will need to sign in anew."}
      </p>
      {isActive && (confirming || error) && <DeactivationImpact employeeId={employeeId} />}
      {confirming ? (
        <div className="form-actions">
          <button className={isActive ? "button-danger" : "button-primary"} disabled={pending} onClick={submit} type="button">
            {pending ? "Saving…" : `Confirm: ${action.toLowerCase()}`}
          </button>
          <button className="button-secondary" disabled={pending} onClick={() => setConfirming(false)} type="button">
            Cancel
          </button>
        </div>
      ) : (
        <button className={isActive ? "button-danger" : "button-primary"} onClick={() => setConfirming(true)} type="button">
          {action} employee
        </button>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
