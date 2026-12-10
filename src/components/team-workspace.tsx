"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { AssignmentRecord, WorkerRecord } from "@/lib/operations-types";

const statusLabels = {
  TODO: "To do",
  IN_PROGRESS: "In progress",
  DONE: "Done",
} as const;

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

export function TeamWorkspace() {
  const [workers, setWorkers] = useState<WorkerRecord[]>([]);
  const [assignments, setAssignments] = useState<AssignmentRecord[]>([]);
  const [displayName, setDisplayName] = useState("");
  const [telegramId, setTelegramId] = useState("");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assigneeId, setAssigneeId] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const activeWorkers = workers.filter((worker) => worker.isActive);

  const reload = useCallback(async () => {
    setError("");
    try {
      const [teamResponse, assignmentsResponse] = await Promise.all([
        fetch("/api/team"),
        fetch("/api/assignments"),
      ]);
      if (!teamResponse.ok) throw new Error(await getError(teamResponse, "Could not load team."));
      if (!assignmentsResponse.ok) {
        throw new Error(await getError(assignmentsResponse, "Could not load assignments."));
      }
      const [teamResult, assignmentsResult] = await Promise.all([
        teamResponse.json() as Promise<{ workers: WorkerRecord[] }>,
        assignmentsResponse.json() as Promise<{ assignments: AssignmentRecord[] }>,
      ]);
      setWorkers(teamResult.workers);
      setAssignments(assignmentsResult.assignments);
      setAssigneeId((current) =>
        activeWorkerIdExists(teamResult.workers, current)
          ? current
          : teamResult.workers.find((worker) => worker.isActive)?.id ?? "",
      );
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Could not load team workspace.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function addWorker(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/team", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName, telegramId }),
      });
      if (!response.ok) throw new Error(await getError(response, "Could not add worker."));
      setDisplayName("");
      setTelegramId("");
      await reload();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not add worker.");
    } finally {
      setSaving(false);
    }
  }

  async function changeWorkerStatus(worker: WorkerRecord) {
    setError("");
    try {
      const response = await fetch(`/api/team/${worker.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !worker.isActive }),
      });
      if (!response.ok) throw new Error(await getError(response, "Could not update worker."));
      await reload();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : "Could not update worker.");
    }
  }

  async function createAssignment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/assignments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, description, assigneeId, dueAt }),
      });
      if (!response.ok) {
        throw new Error(await getError(response, "Could not create assignment."));
      }
      setTitle("");
      setDescription("");
      setDueAt("");
      await reload();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Could not create assignment.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      {error && <p className="form-error workspace-error" role="alert">{error}</p>}
      <div className="workspace-grid">
        <section className="workspace-panel" aria-labelledby="team-heading">
          <div className="section-heading">
            <div>
              <p className="eyebrow">PEOPLE</p>
              <h2 id="team-heading">Team members</h2>
            </div>
            <span className="count-label">{activeWorkers.length} active</span>
          </div>
          <form className="workspace-form" onSubmit={addWorker}>
            <h3>Add a team member</h3>
            <label>
              Display name
              <input
                autoComplete="name"
                maxLength={100}
                onChange={(event) => setDisplayName(event.target.value)}
                required
                value={displayName}
              />
            </label>
            <label>
              Numeric Telegram user ID
              <input
                inputMode="numeric"
                onChange={(event) => setTelegramId(event.target.value)}
                pattern="[1-9][0-9]{0,19}"
                required
                value={telegramId}
              />
            </label>
            <p className="form-hint">A numeric Telegram user ID is required; usernames are not unique.</p>
            <button className="primary-button" disabled={saving} type="submit">
              Add worker
            </button>
          </form>
          {loading ? (
            <p className="empty-state">Loading team…</p>
          ) : workers.length === 0 ? (
            <p className="empty-state">No workers have been added yet.</p>
          ) : (
            <ul className="worker-list">
              {workers.map((worker) => (
                <li className="worker-row" key={worker.id}>
                  <div>
                    <strong>{worker.displayName}</strong>
                    <span>Telegram ID {worker.telegramId}</span>
                  </div>
                  <button
                    className="text-button"
                    onClick={() => void changeWorkerStatus(worker)}
                    type="button"
                  >
                    {worker.isActive ? "Deactivate" : "Reactivate"}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="workspace-panel" aria-labelledby="assignments-heading">
          <div className="section-heading">
            <div>
              <p className="eyebrow">WORKFLOW</p>
              <h2 id="assignments-heading">Assignments</h2>
            </div>
            <span className="count-label">{assignments.length} total</span>
          </div>
          <form className="workspace-form" onSubmit={createAssignment}>
            <h3>Create an assignment</h3>
            <label>
              Title
              <input
                maxLength={120}
                onChange={(event) => setTitle(event.target.value)}
                required
                value={title}
              />
            </label>
            <label>
              Details
              <textarea
                maxLength={2000}
                onChange={(event) => setDescription(event.target.value)}
                rows={3}
                value={description}
              />
            </label>
            <div className="form-row">
              <label>
                Assign to
                <select
                  onChange={(event) => setAssigneeId(event.target.value)}
                  required
                  value={assigneeId}
                >
                  <option value="">Select a team member</option>
                  {activeWorkers.map((worker) => (
                    <option key={worker.id} value={worker.id}>{worker.displayName}</option>
                  ))}
                </select>
              </label>
              <label>
                Due date
                <input
                  onChange={(event) => setDueAt(event.target.value)}
                  type="date"
                  value={dueAt}
                />
              </label>
            </div>
            <button className="primary-button" disabled={saving || activeWorkers.length === 0} type="submit">
              Create assignment
            </button>
          </form>
          {loading ? (
            <p className="empty-state">Loading assignments…</p>
          ) : assignments.length === 0 ? (
            <p className="empty-state">No assignments yet.</p>
          ) : (
            <div className="assignment-list">
              {assignments.map((assignment) => (
                <article className="assignment-card" key={assignment.id}>
                  <div className="assignment-copy">
                    <span className={`status-pill status-${assignment.status.toLowerCase()}`}>
                      {statusLabels[assignment.status]}
                    </span>
                    <h3>{assignment.title}</h3>
                    <p className="assignment-assignee">{assignment.assignee.displayName}</p>
                    {assignment.description && <p>{assignment.description}</p>}
                    {assignment.dueAt && (
                      <p className="assignment-due">
                        Due {new Date(assignment.dueAt).toLocaleDateString()}
                      </p>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    </>
  );
}

function activeWorkerIdExists(workers: WorkerRecord[], id: string) {
  return workers.some((worker) => worker.id === id && worker.isActive);
}
