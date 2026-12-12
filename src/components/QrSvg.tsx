import { useMemo } from 'react';
import { buildQrMatrix, buildQrSvgPath } from '@/engine/qr-svg';

interface QrSvgProps {
  value: string;
  size?: number;
  fg?: string;
  bg?: string;
  className?: string;
  label?: string;
}

/**
 * Scannable QR. Defaults use the Wallet-style pass tokens (--paper-ink on --paper), which stay
 * light in every theme: scanners need dark modules on a light field.
 */
export function QrSvg({
  value,
  size = 112,
  fg = 'var(--paper-ink)',
  bg = 'var(--paper)',
  className,
  label = 'QR Code',
}: QrSvgProps) {
  const { viewSize, d } = useMemo(() => {
    const matrix = buildQrMatrix(value || 'https://nibiru.net');
    const path = buildQrSvgPath(matrix);
    return { viewSize: path.size, d: path.d };
  }, [value]);

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${viewSize} ${viewSize}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label={label}
      className={className}
      // The 2-module quiet zone is wider than the corner cut-in, so rounding never clips data.
      style={{ display: 'block', background: bg, borderRadius: Math.min(10, Math.round(size * 0.07)) }}
    >
      <rect width={viewSize} height={viewSize} fill={bg} />
      <path d={d} fill={fg} />
    </svg>
  );
}
