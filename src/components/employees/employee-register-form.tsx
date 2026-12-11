"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { LIMITS } from "@/lib/employees/validation";

type FieldErrors = Record<string, string>;

/** Registers a WORKER account. Role and status cannot be chosen; the server enforces this. */
export function EmployeeRegisterForm() {
  const router = useRouter();
  const [displayName, setDisplayName] = useState("");
  const [telegramId, setTelegramId] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);
    setFieldErrors({});
    try {
      const response = await fetch("/api/employees", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName, telegramId }),
      });
      const result: { error?: string; fieldErrors?: FieldErrors; employee?: { id: string } } = await response
        .json()
        .catch(() => ({}));
      if (response.ok && result.employee) {
        router.push(`/employees/${result.employee.id}`);
        router.refresh();
        return;
      }
      setError(result.error ?? "The employee could not be registered.");
      setFieldErrors(result.fieldErrors ?? {});
    } catch {
      setError("Unable to reach the server. Please try again.");
    }
    setPending(false);
  }

  return (
    <form className="profile-section edit-form" noValidate onSubmit={onSubmit}>
      <h2>New worker account</h2>
      <p className="section-hint">
        New accounts are created with the Worker role and are active immediately. Professional details can be added
        on the profile afterwards.
      </p>

      <label className="field">
        <span>Working display name</span>
        <input
          autoComplete="off"
          maxLength={LIMITS.displayName}
          onChange={(event) => setDisplayName(event.target.value)}
          required
          value={displayName}
        />
        {fieldErrors.displayName && <small className="field-error">{fieldErrors.displayName}</small>}
      </label>

      <label className="field">
        <span>Numeric Telegram user ID</span>
        <input
          autoComplete="off"
          inputMode="numeric"
          maxLength={20}
          onChange={(event) => setTelegramId(event.target.value)}
          pattern="[1-9][0-9]{0,19}"
          required
          value={telegramId}
        />
        <small className="section-hint">
          The employee can find it with a Telegram ID bot. Usernames are not accepted because they can change.
        </small>
        {fieldErrors.telegramId && <small className="field-error">{fieldErrors.telegramId}</small>}
      </label>

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}

      <div className="form-actions">
        <button className="button-primary" disabled={pending} type="submit">
          {pending ? "Registering…" : "Register employee"}
        </button>
        <button className="button-secondary" disabled={pending} onClick={() => router.push("/employees")} type="button">
          Cancel
        </button>
      </div>
    </form>
  );
}
