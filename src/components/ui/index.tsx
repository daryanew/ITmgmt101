"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { label } from "@/lib/client/format";
import type { ActionState } from "./data";

// ---- loading, empty, error, success, stale ----

export function Loading({ what = "Loading…" }: { what?: string }) {
  return (
    <p className="loading-panel" role="status">
      {what}
    </p>
  );
}

export function EmptyState({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty-box">
      <p>{children}</p>
      {action}
    </div>
  );
}

type QueryLike<T> = { data: T | undefined; error: Error | null; isError: boolean; refetch: () => unknown; dataUpdatedAt: number };

/** Shows a query: loading, failed, or its data, with a warning when a reload failed. */
export function Query<T>({ query, children }: { query: QueryLike<T>; children: (data: T) => ReactNode }) {
  if (query.data === undefined) {
    if (!query.isError) return <Loading />;
    return (
      <div className="error-box" role="alert">
        <p>{query.error?.message}</p>
        <button className="button-secondary" onClick={() => void query.refetch()} type="button">
          Try again
        </button>
      </div>
    );
  }
  return (
    <>
      {query.isError && (
        <div className="stale-box" role="alert">
          <span>Could not refresh. What you see may be out of date.</span>
          <button className="button-secondary" onClick={() => void query.refetch()} type="button">
            Try again
          </button>
        </div>
      )}
      {children(query.data)}
    </>
  );
}

type PagedQuery = { hasNextPage: boolean; isFetchingNextPage: boolean; isFetchNextPageError: boolean; fetchNextPage: () => unknown };

/** Says when a paged list is not complete, and reads more of it. `auto`: pages load by themselves. */
export function MorePages({ query, auto }: { query: PagedQuery; auto?: boolean }) {
  const more = (text: string) => (
    <button className="button-secondary" disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()} type="button">
      {text}
    </button>
  );
  if (query.isFetchNextPageError) {
    return (
      <div className="stale-box" role="alert">
        <span>Not everything is shown: the rest could not be loaded.</span>
        {more("Load the rest")}
      </div>
    );
  }
  if (!query.hasNextPage) return null;
  if (auto) {
    return (
      <p className="muted" role="status">
        Loading the rest. What you see is not complete yet.
      </p>
    );
  }
  return <div className="form-actions centered">{more("Show more")}</div>;
}

/** Result of a write, next to the controls that made it. */
export function ActionResult({ action }: { action: ActionState }) {
  if (action.error) {
    return (
      <div className="error-box" role="alert">
        <p>{action.error.message}</p>
        {action.error.uncertain && <p>We could not confirm whether the change was saved. The latest data has been loaded: check it before trying again.</p>}
        {(action.error.code === "STALE_VERSION" || action.error.code === "CONCURRENT_CHANGE") && <p>The latest data has been loaded.</p>}
      </div>
    );
  }
  return action.notice ? (
    <p className="success-box" role="status">
      {action.notice}
    </p>
  ) : null;
}

// ---- status ----

const RESPONSES: Record<string, [string, string]> = {
  PENDING: ["?", "Awaiting answer"],
  ACCEPTED: ["✓", "Accepted"],
  DECLINED: ["✕", "Declined"],
  NOT_REQUIRED: ["–", "No answer needed"],
};
const PROGRESS: Record<string, string> = { TODO: "Not started", IN_PROGRESS: "In progress", DONE: "Done", CANCELLED: "Cancelled", NOT_PERFORMED: "Not performed" };

/** The employee's answer: outlined, with a symbol and a word. */
export function ResponseBadge({ response }: { response: string }) {
  const [icon, text] = RESPONSES[response] ?? ["?", label(response)];
  return (
    <span className={`response response-${response.toLowerCase()}`}>
      <span aria-hidden="true">{icon}</span> {text}
    </span>
  );
}

/** Work progress: a filled pill. */
export function ProgressPill({ status }: { status: string }) {
  return <span className={`status-pill status-${status.toLowerCase()}`}>{PROGRESS[status] ?? label(status)}</span>;
}

export function Flag({ tone = "warn", children }: { tone?: "warn" | "bad" | "good" | "info" | "idle"; children: ReactNode }) {
  return <span className={`flag flag-${tone}`}>{children}</span>;
}

// ---- forms ----

export function Field({ label: text, hint, children, wide }: { label: string; hint?: string; children: ReactNode; wide?: boolean }) {
  return (
    <label className={wide ? "field field-wide" : "field"}>
      <span>{text}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

/** A date and time typed in Tashkent time (see lib/client/format). */
export function DateTimeField({ label: text, value, onChange, required = true, hint }: { label: string; value: string; onChange: (value: string) => void; required?: boolean; hint?: string }) {
  return (
    <Field hint={hint ?? "Tashkent time"} label={text}>
      <input onChange={(e) => onChange(e.target.value)} required={required} type="datetime-local" value={value} />
    </Field>
  );
}

// ---- dialogs ----

/** A native modal dialog: focus stays inside and Escape closes it. */
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      aria-labelledby={id}
      className="dialog"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      ref={ref}
    >
      <h2 id={id}>{title}</h2>
      {children}
    </dialog>
  );
}

type ConfirmProps = {
  title: string;
  children?: ReactNode;
  confirm: string;
  danger?: boolean;
  pending: boolean;
  /** Asks for a text first; the value is passed to onConfirm. */
  reason?: { label: string; hint: string; required: boolean; maxLength?: number };
  onConfirm: (reason: string) => unknown;
  onClose: () => void;
};

export function ConfirmDialog({ title, children, confirm, danger, pending, reason, onConfirm, onClose }: ConfirmProps) {
  const [text, setText] = useState("");
  function submit(event: FormEvent) {
    event.preventDefault();
    void onConfirm(text.trim());
  }
  return (
    <Dialog onClose={onClose} title={title}>
      <form className="dialog-form" onSubmit={submit}>
        {children}
        {reason && (
          <Field hint={reason.hint} label={reason.label}>
            <textarea maxLength={reason.maxLength ?? 500} onChange={(e) => setText(e.target.value)} required={reason.required} rows={3} value={text} />
          </Field>
        )}
        <div className="form-actions">
          <button className={danger ? "button-danger" : "button-primary"} disabled={pending || (reason?.required === true && !text.trim())} type="submit">
            {pending ? "Saving…" : confirm}
          </button>
          <button className="button-secondary" disabled={pending} onClick={onClose} type="button">
            Back
          </button>
        </div>
      </form>
    </Dialog>
  );
}

// ---- compact views ----

/** A short explanation behind an "i" button: opened by click or keyboard, closed by Escape or leaving it. */
export function InfoTip({ about, children }: { about: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <span className="info-tip">
      <button
        aria-controls={id}
        aria-expanded={open}
        aria-label={`About ${about}`}
        onBlur={() => setOpen(false)}
        onClick={(e) => {
          e.currentTarget.focus();
          setOpen(!open);
        }}
        onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
        type="button"
      >
        i
      </button>
      <span className="info-text" hidden={!open} id={id} role="note">
        {children}
      </span>
    </span>
  );
}

/** Headline figures. An unknown value is passed in as words, never as zero. */
export function Kpis({ items }: { items: Array<{ title: string; value: ReactNode; detail?: ReactNode; info?: string; alert?: boolean }> }) {
  return (
    <ul className="kpi-grid">
      {items.map((item) => (
        <li key={item.title}>
          <div className={item.alert ? "kpi kpi-alert" : "kpi"}>
            <span className="kpi-title">
              {item.title}
              {item.info && <InfoTip about={item.title}>{item.info}</InfoTip>}
            </span>
            <span className={typeof item.value === "string" && /^[A-Z][a-z]/.test(item.value) ? "kpi-value kpi-words" : "kpi-value"}>{item.value}</span>
            {item.detail && <span className="kpi-detail">{item.detail}</span>}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Secondary figures, collapsed until asked for. */
export function More({ summary = "Detailed statistics", open, children }: { summary?: string; open?: boolean; children: ReactNode }) {
  return (
    <details className="more" open={open}>
      <summary>{summary}</summary>
      <div className="stack">{children}</div>
    </details>
  );
}

// ---- layout ----

export function PageTitle({ eyebrow, title, detail, info, children }: { eyebrow?: string; title: string; detail?: ReactNode; info?: string; children?: ReactNode }) {
  return (
    <section className="page-title">
      <div>
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <div className="title-line">
          <h1>{title}</h1>
          {info && <InfoTip about={title}>{info}</InfoTip>}
        </div>
        {detail && <div className="page-detail">{detail}</div>}
      </div>
      {children && <div className="head-actions">{children}</div>}
    </section>
  );
}

export function Panel({ title, hint, actions, children }: { title: string; hint?: string; actions?: ReactNode; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="profile-section">
      <div className="section-title-row">
        <span className="title-line">
          <h2 id={id}>{title}</h2>
          {hint && <InfoTip about={title}>{hint}</InfoTip>}
        </span>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function Facts({ items }: { items: Array<[string, ReactNode] | false | null | undefined> }) {
  return (
    <dl className="facts">
      {items.filter(Boolean).map((item) => {
        const [term, value] = item as [string, ReactNode];
        return (
          <div key={term}>
            <dt>{term}</dt>
            <dd>{value}</dd>
          </div>
        );
      })}
    </dl>
  );
}
