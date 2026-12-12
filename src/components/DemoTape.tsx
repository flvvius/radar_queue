import type { ReactNode } from 'react';
import './demo-tape.css';

export type DemoTapeKind = 'demo' | 'debug';

const LABEL: Record<DemoTapeKind, string> = { demo: 'Demo', debug: 'Debug' };

/**
 * Police-tape frame for UI that exists only for the demo or for debugging
 * (simulator controls, test actions, diagnostic tools). The yellow/black stripes
 * sit on the border only, never under text, QR codes or focus rings.
 *
 * Wrap the demo-only region, or put `demo-tape` on an existing element and add
 * <DemoTapeLabel /> inside it. Real operations and actionable warnings never use it.
 */
export function DemoTape({
  kind = 'demo',
  label,
  inline = false,
  className = '',
  children,
}: {
  kind?: DemoTapeKind;
  /** Extra words after Demo/Debug, e.g. "simulator". */
  label?: string;
  inline?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`demo-tape ${inline ? 'is-inline' : ''} ${className}`} data-tape={kind}>
      <DemoTapeLabel kind={kind} label={label} />
      {children}
    </div>
  );
}

export function DemoTapeLabel({ kind = 'demo', label }: { kind?: DemoTapeKind; label?: string }) {
  return (
    <span className="demo-tape-label">
      {LABEL[kind]}
      {label ? ` · ${label}` : ''}
    </span>
  );
}
