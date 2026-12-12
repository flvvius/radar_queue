import { useEffect, type RefObject } from 'react';

/** After `deps` change, focus `ref` only when focus fell to <body> (the pressed button was unmounted). */
export function useFocusIfLost(ref: RefObject<HTMLElement | null>, deps: unknown[]): void {
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const a = document.activeElement;
      if (!a || a === document.body) ref.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
