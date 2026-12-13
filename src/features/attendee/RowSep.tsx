/** Column gap of a wrapping meta row; the separator dot sits inside it. */
export const ROW_SEP_W = 12;

/** Styles for a wrapping meta row whose items start with <RowSep />: the row clips the dot of an item that wrapped. */
export const rowSepContainer = { columnGap: ROW_SEP_W, overflow: 'hidden' } as const;

/**
 * A "·" drawn in the gap before a row item. When the item wraps to a new line the dot lands
 * left of the row's edge and the row's overflow clips it, so no line starts or ends with "·".
 */
export function RowSep({ weight }: { weight?: number }) {
  return (
    <span
      aria-hidden="true"
      style={{
        display: 'inline-block',
        width: ROW_SEP_W,
        marginLeft: -ROW_SEP_W,
        textAlign: 'center',
        color: 'var(--muted)',
        fontWeight: weight,
      }}
    >
      ·
    </span>
  );
}
