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

export function QrSvg({
  value,
  size = 112,
  fg = '#1A1613',
  bg = '#F2EDE1',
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
      style={{ display: 'block', background: bg, borderRadius: 4 }}
    >
      <rect width={viewSize} height={viewSize} fill={bg} />
      <path d={d} fill={fg} />
    </svg>
  );
}
