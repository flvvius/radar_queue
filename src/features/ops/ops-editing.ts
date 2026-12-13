import { createContext, useContext, useEffect } from 'react';

/**
 * /ops side panel: an editor reports while it is open so the panel goes full screen
 * (and back when it closes). Any tab can host one (Plan AI, Copilot, Interventions)
 * without threading a callback through each panel. Outside /ops it does nothing.
 */
export const OpsEditingContext = createContext<((editing: boolean) => void) | null>(null);

export function useReportEditing(active = true) {
  const report = useContext(OpsEditingContext);
  useEffect(() => {
    if (!active || !report) return;
    report(true);
    return () => report(false);
  }, [active, report]);
}
