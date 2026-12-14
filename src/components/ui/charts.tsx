"use client";

// Small HTML charts. Every value is also written as text (a label, a legend or a
// table), so colour, length and the hover tooltip are never the only carriers.

import { useState, type PointerEvent, type ReactNode } from "react";

export type Segment = { key: string; name: string; value: number; text: string; color: string };

type Tip = { x: number; y: number; text: string } | null;

/** One floating tooltip for the marks inside it: any element with `data-tip`. */
export function ChartArea({ children, className }: { children: ReactNode; className?: string }) {
  const [tip, setTip] = useState<Tip>(null);
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const mark = (event.target as HTMLElement).closest<HTMLElement>("[data-tip]");
    setTip(mark ? { x: Math.min(Math.max(event.clientX, 90), window.innerWidth - 90), y: event.clientY, text: mark.dataset.tip ?? "" } : null);
  };
  return (
    <div className={className} onPointerDown={move} onPointerLeave={() => setTip(null)} onPointerMove={move}>
      {children}
      {tip && (
        <div aria-hidden="true" className="chart-tip" style={{ left: tip.x, top: tip.y }}>
          {tip.text}
        </div>
      )}
    </div>
  );
}

/** A bar split into parts. `max` puts several bars on one scale. */
export function StackedBar({ segments, max, label }: { segments: Segment[]; max?: number; label?: string }) {
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  const scale = Math.max(max ?? total, 1);
  return (
    <span aria-hidden="true" className="stacked">
      {segments
        .filter((s) => s.value > 0)
        .map((s) => (
          <span data-tip={`${label ? `${label} · ` : ""}${s.name}: ${s.text}`} key={s.key} style={{ width: `${(s.value / scale) * 100}%`, background: s.color }} />
        ))}
    </span>
  );
}

export function Legend({ items }: { items: Array<{ key: string; name: string; color: string; text?: ReactNode }> }) {
  return (
    <ul className="legend">
      {items.map((item) => (
        <li key={item.key}>
          <span aria-hidden="true" className="swatch" style={{ background: item.color }} />
          {item.name}
          {item.text !== undefined && <strong>{item.text}</strong>}
        </li>
      ))}
    </ul>
  );
}

/** A titled part-to-whole chart with its figures written out. */
export function Breakdown({ title, segments, empty }: { title: string; segments: Segment[]; empty: string }) {
  const total = segments.reduce((sum, s) => sum + s.value, 0);
  return (
    <ChartArea className="breakdown">
      <h3 className="chart-title">{title}</h3>
      {total === 0 ? (
        <p className="muted">{empty}</p>
      ) : (
        <>
          <StackedBar segments={segments} />
          <Legend items={segments.map((s) => ({ key: s.key, name: s.name, color: s.color, text: s.text }))} />
        </>
      )}
    </ChartArea>
  );
}
