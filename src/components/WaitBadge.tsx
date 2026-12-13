import type { QueueSeverity } from '@/engine/types';
import { useFanPrefs, type FanLocale } from '@/lib/fan-prefs';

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

/** Trend under a wait. Empty for a paused or broken queue: its badge already says Pauză / Defect, once. */
export function waitTrend(severity: QueueSeverity, velocity?: number, locale: FanLocale = 'ro'): string {
  const en = locale === 'en';
  if (severity === 'paused' || severity === 'outage') return '';
  if (velocity !== undefined && velocity > 0.35) return en ? '↗ rising' : '↗ crește';
  if (velocity !== undefined && velocity < -0.35) return en ? '↘ falling' : '↘ scade';
  return en ? 'steady' : 'stabil';
}

/**
 * Colour-blind-safe wait indicator: a solid block in the state colour with dark text,
 * always pairing minutes with a shape glyph (● ▲ ◆ ✕), plus an optional trend line.
 * An offline estimate gets a dashed outline.
 */
export function WaitBadge({
  waitMin,
  severity,
  velocity,
  compact = false,
  isOfflineEstimate = false,
}: WaitBadgeProps) {
  const glyph = severityGlyph(severity);
  const t = useFanPrefs();
  const trend = waitTrend(severity, velocity, t.locale);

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
        className="status-block num"
        data-sev={severity}
        style={{
          gap: compact ? 5 : 6,
          height: compact ? 30 : 34,
          padding: compact ? '0 9px' : '0 11px',
          fontSize: compact ? 15 : 17,
          fontWeight: 750,
          letterSpacing: '-0.01em',
          lineHeight: 1,
          whiteSpace: 'nowrap',
          outline: isOfflineEstimate ? '2px dashed var(--muted)' : undefined,
          outlineOffset: 2,
        }}
      >
        <span style={{ fontSize: compact ? 11 : 12, lineHeight: 1 }} aria-hidden="true">
          {glyph}
        </span>
        {severity === 'paused' ? (
          <span>{t.L('Pauză', 'Paused')}</span>
        ) : severity === 'outage' ? (
          <span>{t.L('Defect', 'Down')}</span>
        ) : (
          <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: 3 }}>
            <span>{Number.isFinite(waitMin) ? Math.max(0, Math.round(waitMin)) : '–'}</span>
            <small style={{ fontSize: compact ? 12 : 13, fontWeight: 700 }}>min</small>
          </span>
        )}
      </div>
      {!compact && (isOfflineEstimate || trend) && (
        <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--body)', lineHeight: 1 }}>
          {isOfflineEstimate ? t.L('fără semnal', 'offline') : trend}
        </div>
      )}
    </div>
  );
}
