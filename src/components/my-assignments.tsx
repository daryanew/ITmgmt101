"use client";

import { useCallback, useEffect, useState } from "react";
import {
  isAssignmentStatus,
  type AssignmentRecord,
  type AssignmentStatus,
} from "@/lib/operations-types";

const statusLabels: Record<AssignmentStatus, string> = {
  TODO: "To do",
  IN_PROGRESS: "In progress",
  DONE: "Done",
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
    setError("");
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

  async function updateStatus(id: string, status: AssignmentStatus) {
    setError("");
    try {
      const response = await fetch(`/api/assignments/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      if (!response.ok) throw new Error(await getError(response, "Could not update assignment."));
      await reload();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "Could not update assignment.");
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
              <label className="status-control">
                <span>Update status</span>
                <select
                  aria-label={`Update status for ${assignment.title}`}
                  value={assignment.status}
                  onChange={(event) => {
                    if (isAssignmentStatus(event.target.value)) {
                      void updateStatus(assignment.id, event.target.value);
                    }
                  }}
                >
                  {Object.entries(statusLabels).map(([value, label]) => (
                    <option key={value} value={value}>{label}</option>
                  ))}
                </select>
              </label>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
