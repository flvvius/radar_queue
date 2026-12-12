import type { ReactNode } from 'react';
import './demo-tape.css';

export type DemoTapeKind = 'demo' | 'debug';

/**
 * Police-tape frame for UI that exists only for the demo or for debugging
 * (simulator controls, test actions, diagnostic tools). The yellow/black stripes
 * sit on the border only, never under text, QR codes or focus rings. No text label.
 *
 * Wrap the demo-only region, or put `demo-tape` on an existing element.
 * Real operations and actionable warnings never use it.
 */
export function DemoTape({
  kind = 'demo',
  inline = false,
  className = '',
  children,
}: {
  kind?: DemoTapeKind;
  /** Kept for callers; no longer shown. */
  label?: string;
  inline?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`demo-tape ${inline ? 'is-inline' : ''} ${className}`} data-tape={kind}>
      {children}
    </div>
  );
}

/** Kept for callers; the tape no longer carries a text label. */
export function DemoTapeLabel(_props: { kind?: DemoTapeKind; label?: string }) {
  return null;
}
