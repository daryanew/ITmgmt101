
"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  assignmentStatuses,
  isAssignmentStatus,
  type AssignmentRecord,
  type AssignmentStatus,
  type WorkerRecord,
} from "@/lib/operations-types";

const statusLabels: Record<AssignmentStatus, string> = {
  TODO: "To do",
  IN_PROGRESS: "In progress",
  DONE: "Done",
  CANCELLED: "Cancelled",
};

const DISPLAY_NAME_MAX = 80;

async function getError(response: Response, fallback: string) {
  const result: unknown = await response.json().catch(() => null);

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

function formatDateForInput(value: string | null) {
  if (!value) return "";

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) return "";

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");

  return `${year}-${month}-${day}`;
}

type TeamWorkspaceProps = {
  canRegister: boolean;
  initialAssignee: string;
  initialStatus: AssignmentStatus | "";
};

export function TeamWorkspace({
  canRegister,
  initialAssignee,
  initialStatus,
}: TeamWorkspaceProps) {
  const [workers, setWorkers] = useState<WorkerRecord[]>([]);
  const [assignments, setAssignments] = useState<AssignmentRecord[]>([]);

  const [displayName, setDisplayName] = useState("");
  const [telegramId, setTelegramId] = useState("");

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [assigneeId, setAssigneeId] = useState("");
  const [dueAt, setDueAt] = useState("");

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editAssigneeId, setEditAssigneeId] = useState("");
  const [editDueAt, setEditDueAt] = useState("");

  const [filterAssignee, setFilterAssignee] = useState(initialAssignee);
  const [filterStatus, setFilterStatus] =
    useState<AssignmentStatus | "">(initialStatus);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const activeWorkers = workers.filter((worker) => worker.isActive);

  const visibleAssignments = assignments.filter(
    (assignment) =>
      (!filterAssignee || assignment.assignee.id === filterAssignee) &&
      (!filterStatus || assignment.status === filterStatus),
  );

  const reload = useCallback(async () => {
    try {
      const [teamResponse, assignmentsResponse] = await Promise.all([
        fetch("/api/team"),
        fetch("/api/assignments"),
      ]);

      if (!teamResponse.ok) {
        throw new Error(await getError(teamResponse, "Could not load team."));
      }

      if (!assignmentsResponse.ok) {
        throw new Error(
          await getError(assignmentsResponse, "Could not load assignments."),
        );
      }

      const [teamResult, assignmentsResult] = await Promise.all([
        teamResponse.json() as Promise<{ workers: WorkerRecord[] }>,
        assignmentsResponse.json() as Promise<{
          assignments: AssignmentRecord[];
        }>,
      ]);

      setWorkers(teamResult.workers);
      setAssignments(assignmentsResult.assignments);

      setAssigneeId((current) =>
        activeWorkerIdExists(teamResult.workers, current)
          ? current
          : teamResult.workers.find((worker) => worker.isActive)?.id ?? "",
      );
    } catch (loadError) {
      setError(
        loadError instanceof Error
          ? loadError.message
          : "Could not load team workspace.",
      );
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
    setNotice("");

    try {
      const response = await fetch("/api/team", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName, telegramId }),
      });

      if (!response.ok) {
        throw new Error(await getError(response, "Could not add worker."));
      }

      const result = (await response.json()) as {
        worker: {
          displayName: string;
          telegramIdLast4: string;
        };
      };

      setNotice(
        `${result.worker.displayName} was registered (Telegram ID ${result.worker.telegramIdLast4}).`,
      );

      setDisplayName("");
      setTelegramId("");
      await reload();
    } catch (saveError) {
      setError(
        saveError instanceof Error
          ? saveError.message
          : "Could not add worker.",
      );
    } finally {
      setSaving(false);
    }
  }

  async function changeWorkerStatus(worker: WorkerRecord) {
    const action = worker.isActive ? "Deactivate" : "Reactivate";
    const consequence = worker.isActive
      ? "They will be signed out everywhere. Their assignments are kept."
      : "They will need to sign in again.";

    if (!window.confirm(`${action} ${worker.displayName}? ${consequence}`)) {
      return;
    }

    setError("");
    setNotice("");

    try {
      const response = await fetch(`/api/team/${worker.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ isActive: !worker.isActive }),
      });

      if (!response.ok) {
        throw new Error(
          await getError(response, "Could not update worker."),
        );
      }

      await reload();
    } catch (updateError) {
      setError(
        updateError instanceof Error
          ? updateError.message
          : "Could not update worker.",
      );
    }
  }

  async function createAssignment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");

    try {
      const response = await fetch("/api/assignments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, description, assigneeId, dueAt }),
      });

      if (!response.ok) {
        throw new Error(
          await getError(response, "Could not create assignment."),
        );
      }

      setTitle("");
      setDescription("");
      setDueAt("");
      setNotice("Assignment created successfully.");

      await reload();
    } catch (saveError) {
      setError(
        saveError instanceof Error
          ? saveError.message
          : "Could not create assignment.",
      );
    } finally {
      setSaving(false);
    }
  }

  function startEditing(assignment: AssignmentRecord) {
    setEditingId(assignment.id);
    setEditTitle(assignment.title);
    setEditDescription(assignment.description ?? "");
    setEditAssigneeId(assignment.assigneeId);
    setEditDueAt(formatDateForInput(assignment.dueAt));
    setError("");
    setNotice("");
  }

  function cancelEditing() {
    setEditingId(null);
    setEditTitle("");
    setEditDescription("");
    setEditAssigneeId("");
    setEditDueAt("");
  }

  async function saveAssignment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (!editingId) return;

    setSaving(true);
    setError("");
    setNotice("");

    try {
      const response = await fetch(`/api/assignments/${editingId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: editTitle,
          description: editDescription,
          assigneeId: editAssigneeId,
          dueAt: editDueAt,
        }),
      });

      if (!response.ok) {
        throw new Error(
          await getError(response, "Could not update assignment."),
        );
      }

      cancelEditing();
      setNotice("Assignment updated successfully.");
      await reload();
    } catch (saveError) {
      setError(
        saveError instanceof Error
          ? saveError.message
          : "Could not update assignment.",
      );
    } finally {
      setSaving(false);
    }
  }

  async function updateStatus(
    assignment: AssignmentRecord,
    status: AssignmentStatus,
  ) {
    setError("");
    setNotice("");

    try {
      const response = await fetch(`/api/assignments/${assignment.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status,
          expectedStatus: assignment.status,
        }),
      });

      if (!response.ok) {
        throw new Error(
          await getError(response, "Could not update assignment."),
        );
      }

      setNotice("Assignment status updated.");
    } catch (updateError) {
      setError(
        updateError instanceof Error
          ? updateError.message
          : "Could not update assignment.",
      );
    }

    await reload();
  }

  return (
    <>
      {error && (
        <p className="form-error workspace-error" role="alert">
          {error}
        </p>
      )}

      {notice && (
        <p className="notice workspace-error" role="status">
          {notice}
        </p>
      )}

      <div className="workspace-grid">
        <section
          className="workspace-panel"
          aria-labelledby="team-heading"
        >
          <div className="section-heading">
            <div>
              <p className="eyebrow">PEOPLE</p>
              <h2 id="team-heading">Team members</h2>
            </div>
            <span className="count-label">
              {activeWorkers.length} active
            </span>
          </div>

          <p className="form-hint panel-hint">
            Profiles, specializations and account status are managed in the{" "}
            <Link href="/employees">employee directory</Link>.
          </p>

          {canRegister && (
            <form className="workspace-form" onSubmit={addWorker}>
              <h3>Add a team member</h3>

              <label>
                Display name
                <input
                  autoComplete="name"
                  maxLength={DISPLAY_NAME_MAX}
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

              <p className="form-hint">
                A numeric Telegram user ID is required; usernames are not
                unique.
              </p>

              <button
                className="primary-button"
                disabled={saving}
                type="submit"
              >
                Add worker
              </button>
            </form>
          )}

          {loading ? (
            <p className="empty-state">Loading team…</p>
          ) : workers.length === 0 ? (
            <p className="empty-state">
              No workers have been added yet.
            </p>
          ) : (
            <ul className="worker-list">
              {workers.map((worker) => (
                <li className="worker-row" key={worker.id}>
                  <div>
                    <Link
                      className="worker-link"
                      href={`/employees/${worker.id}`}
                    >
                      <strong>{worker.displayName}</strong>
                    </Link>
                    <span>
                      {worker.isActive ? "Active" : "Inactive"}
                    </span>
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

        <section
          className="workspace-panel"
          aria-labelledby="assignments-heading"
        >
          <div className="section-heading">
            <div>
              <p className="eyebrow">WORKFLOW</p>
              <h2 id="assignments-heading">Assignments</h2>
            </div>

            <span className="count-label">
              {visibleAssignments.length === assignments.length
                ? `${assignments.length} total`
                : `${visibleAssignments.length} of ${assignments.length}`}
            </span>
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
                    <option key={worker.id} value={worker.id}>
                      {worker.displayName}
                    </option>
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

            <button
              className="primary-button"
              disabled={saving || activeWorkers.length === 0}
              type="submit"
            >
              Create assignment
            </button>
          </form>

          <div
            className="assignment-filters"
            role="group"
            aria-label="Filter assignments"
          >
            <label className="status-control">
              <span>Assignee</span>
              <select
                onChange={(event) => setFilterAssignee(event.target.value)}
                value={filterAssignee}
              >
                <option value="">All team members</option>
                {workers.map((worker) => (
                  <option key={worker.id} value={worker.id}>
                    {worker.displayName}
                    {worker.isActive ? "" : " (inactive)"}
                  </option>
                ))}
              </select>
            </label>

            <label className="status-control">
              <span>Status</span>
              <select
                onChange={(event) =>
                  setFilterStatus(
                    isAssignmentStatus(event.target.value)
                      ? event.target.value
                      : "",
                  )
                }
                value={filterStatus}
              >
                <option value="">All statuses</option>
                {assignmentStatuses.map((status) => (
                  <option key={status} value={status}>
                    {statusLabels[status]}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {loading ? (
            <p className="empty-state">Loading assignments…</p>
          ) : assignments.length === 0 ? (
            <p className="empty-state">No assignments yet.</p>
          ) : visibleAssignments.length === 0 ? (
            <p className="empty-state">
              No assignments match these filters.
            </p>
          ) : (
            <div className="assignment-list">
              {visibleAssignments.map((assignment) => (
                <article
                  className="assignment-card"
                  key={assignment.id}
                >
                  {editingId === assignment.id ? (
                    <form
                      className="workspace-form"
                      onSubmit={saveAssignment}
                    >
                      <h3>Edit assignment</h3>

                      <label>
                        Title
                        <input
                          maxLength={120}
                          onChange={(event) =>
                            setEditTitle(event.target.value)
                          }
                          required
                          value={editTitle}
                        />
                      </label>

                      <label>
                        Details
                        <textarea
                          maxLength={2000}
                          onChange={(event) =>
                            setEditDescription(event.target.value)
                          }
                          rows={3}
                          value={editDescription}
                        />
                      </label>

                      <div className="form-row">
                        <label>
                          Assign to
                          <select
                            onChange={(event) =>
                              setEditAssigneeId(event.target.value)
                            }
                            required
                            value={editAssigneeId}
                          >
                            <option value="">
                              Select a team member
                            </option>
                            {activeWorkers.map((worker) => (
                              <option key={worker.id} value={worker.id}>
                                {worker.displayName}
                              </option>
                            ))}
                          </select>
                        </label>

                        <label>
                          Due date
                          <input
                            onChange={(event) =>
                              setEditDueAt(event.target.value)
                            }
                            type="date"
                            value={editDueAt}
                          />
                        </label>
                      </div>

                      <div className="form-row">
                        <button
                          className="primary-button"
                          disabled={saving || !editAssigneeId}
                          type="submit"
                        >
                          {saving ? "Saving…" : "Save changes"}
                        </button>

                        <button
                          className="text-button"
                          disabled={saving}
                          onClick={cancelEditing}
                          type="button"
                        >
                          Cancel
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <div className="assignment-copy">
                        <span
                          className={`status-pill status-${assignment.status.toLowerCase()}`}
                        >
                          {statusLabels[assignment.status]}
                        </span>

                        <h3>{assignment.title}</h3>

                        <p className="assignment-assignee">
                          <Link
                            href={`/employees/${assignment.assignee.id}`}
                          >
                            {assignment.assignee.displayName}
                          </Link>
                          {!assignment.assignee.isActive && " (inactive)"}
                        </p>

                        {assignment.description && (
                          <p>{assignment.description}</p>
                        )}

                        {assignment.dueAt && (
                          <p className="assignment-due">
                            Due{" "}
                            {new Date(
                              assignment.dueAt,
                            ).toLocaleDateString()}
                          </p>
                        )}
                      </div>

                      <div className="form-row">
                        <label className="status-control">
                          <span>Status</span>
                          <select
                            aria-label={`Status for ${assignment.title}`}
                            value={assignment.status}
                            onChange={(event) => {
                              if (isAssignmentStatus(event.target.value)) {
                                void updateStatus(
                                  assignment,
                                  event.target.value,
                                );
                              }
                            }}
                          >
                            {assignmentStatuses.map((status) => (
                              <option key={status} value={status}>
                                {statusLabels[status]}
                              </option>
                            ))}
                          </select>
                        </label>

                        <button
                          className="text-button"
                          disabled={saving || editingId !== null}
                          onClick={() => startEditing(assignment)}
                          type="button"
                        >
                          Edit
                        </button>
                      </div>
                    </>
                  )}
                </article>
              ))}
            </div>
          )}
        </section>
      </div>
    </>
  );
}

function activeWorkerIdExists(
  workers: WorkerRecord[],
  id: string,
) {
  return workers.some(
    (worker) => worker.id === id && worker.isActive,
  );
}
