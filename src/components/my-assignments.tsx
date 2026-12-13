"use client";

import { useCallback, useEffect, useState } from "react";
import { workerStatusOptions } from "@/lib/assignments/validation";
import {
  isAssignmentStatus,
  type AssignmentDisplayStatus,
  type AssignmentRecord,
  type AssignmentStatus,
} from "@/lib/operations-types";

const statusLabels: Record<AssignmentDisplayStatus, string> = {
  TODO: "To do",
  IN_PROGRESS: "In progress",
  DONE: "Done",
  CANCELLED: "Cancelled",
};

async function getError(response: Response, fallback: string) {
  const result: unknown = await response.json();
  if (
    typeof result === "object" &&
    result !== null &&
    "error" in result &&
    typeof result.error === "string"
  ) {
    return result.error;
  }
  return fallback;
}

export function MyAssignments() {
  const [assignments, setAssignments] = useState<AssignmentRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const reload = useCallback(async () => {
    try {
      const response = await fetch("/api/assignments");
      if (!response.ok) throw new Error(await getError(response, "Could not load assignments."));
      const result = (await response.json()) as { assignments: AssignmentRecord[] };
      setAssignments(result.assignments);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load assignments.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function updateStatus(assignment: AssignmentRecord, expectedStatus: AssignmentStatus, status: AssignmentStatus) {
    setError("");
    try {
      const response = await fetch(`/api/assignments/${assignment.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        // expectedStatus lets the server reject the change if the assignment
        // was updated elsewhere since this list was loaded.
        body: JSON.stringify({ status, expectedStatus }),
      });
      if (!response.ok) throw new Error(await getError(response, "Could not update assignment."));
      await reload();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "Could not update assignment.");
      await reload();
    }
  }

  return (
    <section className="assignment-section" aria-labelledby="my-assignments-heading">
      <div className="section-heading">
        <div>
          <p className="eyebrow">YOUR WORK</p>
          <h2 id="my-assignments-heading">My assignments</h2>
        </div>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {loading ? (
        <p className="empty-state">Loading your assignments...</p>
      ) : assignments.length === 0 ? (
        <p className="empty-state">You don’t have any assignments yet.</p>
      ) : (
        <div className="assignment-list">
          {assignments.map((assignment) => (
            <article className="assignment-card" key={assignment.id}>
              <div className="assignment-copy">
                <span className={`status-pill status-${assignment.status.toLowerCase()}`}>
                  {statusLabels[assignment.status]}
                </span>
                <h3>{assignment.title}</h3>
                {assignment.description && <p>{assignment.description}</p>}
                {assignment.dueAt && (
                  <p className="assignment-due">
                    Due {new Date(assignment.dueAt).toLocaleDateString()}
                  </p>
                )}
              </div>
              {(() => {
                const current = assignment.status;
                // Cancelled assignments are read-only (§23.6).
                if (!isAssignmentStatus(current)) {
                  return <p className="status-control status-final">Cancelled. This assignment can no longer be changed.{assignment.cancelReason ? ` Reason: ${assignment.cancelReason}` : ""}</p>;
                }
                const options = workerStatusOptions(current);
                if (options.length <= 1) {
                  return <p className="status-control status-final">Completed. Ask a manager to reopen it.</p>;
                }
                return (
                  <label className="status-control">
                    <span>Update status</span>
                    <select
                      aria-label={`Update status for ${assignment.title}`}
                      value={current}
                      onChange={(event) => {
                        if (isAssignmentStatus(event.target.value)) {
                          void updateStatus(assignment, current, event.target.value);
                        }
                      }}
                    >
                      {options.map((value) => (
                        <option key={value} value={value}>{statusLabels[value]}</option>
                      ))}
                    </select>
                  </label>
                );
              })()}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
