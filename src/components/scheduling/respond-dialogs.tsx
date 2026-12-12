"use client";

// Answering an assignment, shared by employees and by managers answering on
// someone's behalf, so both send exactly the same request.

import { useState, type FormEvent } from "react";
import { ActionResult, Dialog, Field } from "@/components/ui";
import type { ActionState } from "@/components/ui/data";
import { api } from "@/lib/client/api";
import { DECLINE_CODES, label } from "@/lib/client/format";

type Target = { id: string; version: number };

export const sendAccept = (action: ActionState, target: Target) =>
  action.run(
    () => api.post<{ lateAcceptance: boolean }>(`/api/assignments/${target.id}/respond`, { response: "ACCEPTED", expectedVersion: target.version }),
    (result) => (result.lateAcceptance ? "Accepted. It is recorded as a late acceptance; there is no penalty." : "Accepted."),
  );

export function DeclineDialog({ target: latest, withdrawal, late, onBehalf, action, onClose }: { target: Target; withdrawal: boolean; late: boolean; onBehalf?: boolean; action: ActionState; onClose: () => void }) {
  const [target] = useState(latest); // what the employee saw when choosing to answer
  const [reasonCode, setCode] = useState("");
  const [comment, setComment] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    const done = await action.run(
      () =>
        api.post(`/api/assignments/${target.id}/respond`, {
          response: "DECLINED",
          expectedVersion: target.version,
          reasonCode,
          ...(comment.trim() ? { comment: comment.trim() } : {}),
        }),
      withdrawal ? "Withdrawn." : "Declined.",
    );
    if (done) onClose();
  }

  return (
    <Dialog onClose={onClose} title={withdrawal ? "Withdraw from this assignment" : "Decline this assignment"}>
      <form className="dialog-form" onSubmit={submit}>
        {late && <p className="note-box">This is less than 12 hours before the start, so it is recorded as a late withdrawal. There is no automatic penalty.</p>}
        <Field label="Reason">
          <select onChange={(e) => setCode(e.target.value)} required value={reasonCode}>
            <option value="">Choose a reason</option>
            {DECLINE_CODES.map((code) => (
              <option key={code} value={code}>
                {label(code)}
              </option>
            ))}
          </select>
        </Field>
        <Field hint={onBehalf ? "Managers and the employee can read this." : "Managers can read this. Do not include medical details."} label={reasonCode === "OTHER" ? "Comment" : "Comment (optional)"}>
          <textarea maxLength={500} onChange={(e) => setComment(e.target.value)} required={reasonCode === "OTHER"} rows={3} value={comment} />
        </Field>
        <ActionResult action={action} />
        <div className="form-actions">
          <button className="button-danger" disabled={action.pending} type="submit">
            {action.pending ? "Saving…" : withdrawal ? "Withdraw" : "Decline"}
          </button>
          <button className="button-secondary" onClick={onClose} type="button">
            Back
          </button>
        </div>
      </form>
    </Dialog>
  );
}
