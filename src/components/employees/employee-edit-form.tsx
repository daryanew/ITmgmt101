"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { EmployeeDto } from "@/lib/employees/dto";
import { SPECIALIZATIONS } from "@/lib/employees/specializations";
import { LIMITS } from "@/lib/employees/validation";

type FieldErrors = Record<string, string>;

export function EmployeeEditForm({ employee }: { employee: EmployeeDto }) {
  const router = useRouter();
  const [displayName, setDisplayName] = useState(employee.displayName);
  const [jobTitle, setJobTitle] = useState(employee.jobTitle ?? "");
  const [phone, setPhone] = useState(employee.phone ?? "");
  const [managerNotes, setManagerNotes] = useState(employee.managerNotes ?? "");
  const [specializations, setSpecializations] = useState<string[]>(employee.specializations);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  function toggleSpecialization(code: string) {
    setSpecializations((current) =>
      current.includes(code) ? current.filter((item) => item !== code) : [...current, code],
    );
  }

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError(null);
    setFieldErrors({});
    try {
      const response = await fetch(`/api/employees/${employee.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName, jobTitle, phone, managerNotes, specializations }),
      });
      if (response.ok) {
        router.push(`/employees/${employee.id}`);
        router.refresh();
        return;
      }
      const result: { error?: string; fieldErrors?: FieldErrors } = await response.json().catch(() => ({}));
      setError(result.error ?? "The profile could not be saved.");
      setFieldErrors(result.fieldErrors ?? {});
    } catch {
      setError("Unable to reach the server. Please try again.");
    }
    setPending(false);
  }

  return (
    <form className="profile-section edit-form" noValidate onSubmit={onSubmit}>
      <h2>Edit profile</h2>
      <p className="section-hint">System role, Telegram account and status cannot be changed here.</p>

      <label className="field">
        <span>Working display name</span>
        <input
          maxLength={LIMITS.displayName}
          onChange={(event) => setDisplayName(event.target.value)}
          required
          value={displayName}
        />
        {fieldErrors.displayName && <small className="field-error">{fieldErrors.displayName}</small>}
      </label>

      <label className="field">
        <span>Job title</span>
        <input maxLength={LIMITS.jobTitle} onChange={(event) => setJobTitle(event.target.value)} value={jobTitle} />
        {fieldErrors.jobTitle && <small className="field-error">{fieldErrors.jobTitle}</small>}
      </label>

      <fieldset className="field specialization-picker">
        <legend>Specializations</legend>
        <div className="checkbox-grid">
          {SPECIALIZATIONS.map((item) => (
            <label className="checkbox" key={item.code}>
              <input
                checked={specializations.includes(item.code)}
                onChange={() => toggleSpecialization(item.code)}
                type="checkbox"
              />
              {item.label}
            </label>
          ))}
        </div>
        {fieldErrors.specializations && <small className="field-error">{fieldErrors.specializations}</small>}
      </fieldset>

      <label className="field">
        <span>Phone (optional)</span>
        <input
          inputMode="tel"
          maxLength={LIMITS.phone}
          onChange={(event) => setPhone(event.target.value)}
          type="tel"
          value={phone}
        />
        {fieldErrors.phone && <small className="field-error">{fieldErrors.phone}</small>}
      </label>

      <label className="field">
        <span>Manager notes (visible to managers only)</span>
        <textarea
          maxLength={LIMITS.managerNotes}
          onChange={(event) => setManagerNotes(event.target.value)}
          rows={5}
          value={managerNotes}
        />
        {fieldErrors.managerNotes && <small className="field-error">{fieldErrors.managerNotes}</small>}
      </label>

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}

      <div className="form-actions">
        <button className="button-primary" disabled={pending} type="submit">
          {pending ? "Saving…" : "Save changes"}
        </button>
        <button className="button-secondary" disabled={pending} onClick={() => router.push(`/employees/${employee.id}`)} type="button">
          Cancel
        </button>
      </div>
    </form>
  );
}
