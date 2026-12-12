import type { QueueSeverity } from '@/engine/types';

interface WaitBadgeProps {
  waitMin: number;
  severity: QueueSeverity;
  velocity?: number;
  compact?: boolean;
  isOfflineEstimate?: boolean;
}

/**
 * Color-blind-safe wait indicator (solves deutan red/green DeltaE 6):
 * Always pairs numeric minutes with a distinct shape glyph + optional velocity arrow.
 */
export function WaitBadge({
  waitMin,
  severity,
  velocity,
  compact = false,
  isOfflineEstimate = false,
}: WaitBadgeProps) {
  const glyph =
    severity === 'paused' || severity === 'outage'
      ? '✕'
      : severity === 'jam'
        ? '◆'
        : severity === 'build'
          ? '▲'
          : '●';

  const colorVar =
    severity === 'paused' || severity === 'outage'
      ? 'var(--muted)'
      : severity === 'jam'
        ? 'var(--jam)'
        : severity === 'build'
          ? 'var(--build)'
          : 'var(--clear)';

  const trend =
    severity === 'paused'
      ? 'pauză'
      : severity === 'outage'
        ? 'POS lent'
        : velocity !== undefined && velocity > 0.35
          ? '↗ crește'
          : velocity !== undefined && velocity < -0.35
            ? '↘ scade'
            : 'stabil';

  return (
    <div className="text-right">
      <div
        className="font-mono-tabular inline-flex items-baseline gap-1 font-medium leading-none tracking-[-0.02em]"
        style={{
          color: colorVar,
          fontSize: compact ? '16px' : '22px',
          borderBottom: isOfflineEstimate ? '1px dashed var(--rule-strong)' : undefined,
        }}
      >
        <span style={{ fontSize: compact ? '9px' : '11px' }} aria-hidden="true">
          {glyph}
        </span>
        {severity === 'paused' ? (
          <span>PAUZĂ</span>
        ) : severity === 'outage' ? (
          <span>FAULT</span>
        ) : (
          <>
            <span>{Math.round(waitMin)}</span>
            <small
              style={{
                fontSize: compact ? '10.5px' : '12px',
                color: 'var(--muted)',
                fontWeight: 400,
              }}
            >
              min
            </small>
          </>
        )}
      </div>
      {!compact && (
        <div className="mt-0.5 text-[11.5px]" style={{ color: 'var(--muted)' }}>
          {isOfflineEstimate ? 'estimat orar' : trend}
        </div>
      )}
    </div>
  );
}
