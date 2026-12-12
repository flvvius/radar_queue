import type { QueueSeverity } from '@/engine/types';

interface WaitBadgeProps {
  waitMin: number;
  severity: QueueSeverity;
  velocity?: number;
  compact?: boolean;
  isOfflineEstimate?: boolean;
}

/** Shape glyph paired with every queue colour, so state never relies on colour alone. */
export function severityGlyph(severity: QueueSeverity): string {
  if (severity === 'paused' || severity === 'outage') return '✕';
  if (severity === 'jam') return '◆';
  if (severity === 'build') return '▲';
  return '●';
}

export function severityColor(severity: QueueSeverity): string {
  if (severity === 'paused' || severity === 'outage') return 'var(--muted)';
  if (severity === 'jam') return 'var(--jam)';
  if (severity === 'build') return 'var(--build)';
  return 'var(--clear)';
}

/** Soft background tint for a state (capsules, halos). */
export function severityTint(severity: QueueSeverity): string {
  if (severity === 'paused' || severity === 'outage') return 'var(--fill-2)';
  if (severity === 'jam') return 'var(--jam-bg)';
  if (severity === 'build') return 'var(--build-bg)';
  return 'var(--clear-bg)';
}

export function waitTrend(severity: QueueSeverity, velocity?: number): string {
  if (severity === 'paused') return 'pauză';
  if (severity === 'outage') return 'POS lent';
  if (velocity !== undefined && velocity > 0.35) return '↗ crește';
  if (velocity !== undefined && velocity < -0.35) return '↘ scade';
  return 'stabil';
}

/**
 * Color-blind-safe wait indicator (solves deutan red/green DeltaE 6):
 * always pairs numeric minutes with a distinct shape glyph (● ▲ ◆ ✕) + an optional trend line.
 * Rendered as a tinted capsule; an offline estimate gets a dashed edge.
 */
export function WaitBadge({
  waitMin,
  severity,
  velocity,
  compact = false,
  isOfflineEstimate = false,
}: WaitBadgeProps) {
  const glyph = severityGlyph(severity);
  const colorVar = severityColor(severity);
  const bgVar = severityTint(severity);
  const trend = waitTrend(severity, velocity);

  return (
    <div
      style={{
        display: 'inline-flex',
        flexDirection: 'column',
        alignItems: 'flex-end',
        gap: 4,
        flexShrink: 0,
      }}
    >
      <div
        className="num"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: compact ? 5 : 6,
          height: compact ? 28 : 32,
          padding: compact ? '0 10px' : '0 12px',
          borderRadius: 'var(--r-pill)',
          background: bgVar,
          color: colorVar,
          fontSize: compact ? 14 : 17,
          fontWeight: 700,
          letterSpacing: '-0.02em',
          lineHeight: 1,
          whiteSpace: 'nowrap',
          outline: isOfflineEstimate ? `1.5px dashed ${colorVar}` : undefined,
          outlineOffset: isOfflineEstimate ? -1.5 : undefined,
        }}
      >
        <span style={{ fontSize: compact ? 9 : 10, lineHeight: 1 }} aria-hidden="true">
          {glyph}
        </span>
        {severity === 'paused' ? (
          <span>Pauză</span>
        ) : severity === 'outage' ? (
          <span>Defect</span>
        ) : (
          <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 3 }}>
            <span>{Math.round(waitMin)}</span>
            <small style={{ fontSize: compact ? 11.5 : 12.5, fontWeight: 600, opacity: 0.78 }}>min</small>
          </span>
        )}
      </div>
      {!compact && (
        <div style={{ fontSize: 12, fontWeight: 500, color: 'var(--muted)', lineHeight: 1, paddingRight: 4 }}>
          {isOfflineEstimate ? 'estimat orar' : trend}
        </div>
      )}
    </div>
  );
}
