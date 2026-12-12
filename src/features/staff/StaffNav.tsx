import { STAFF_TASKS, staffPath, type StaffTask, type StaffVenue } from './staff-tasks';

// Staff workspace navigation: the place picker (only with more than one place) and one link
// per task the place supports. Links are real URLs (/staff/<task>?loc=<venue>), so a page can
// be opened directly, bookmarked, refreshed and reached with Back.

const NAV_CSS = `
.sn-wrap { padding: 10px 16px 4px; display: grid; gap: 8px; }
.sn-place { display: flex; align-items: center; gap: 8px; font: 600 13px/1.2 var(--sans); color: var(--muted); }
.sn-place select { flex: 1; min-width: 0; height: 40px; padding: 0 10px; border-radius: var(--r-md); border: 1px solid var(--rule);
  background: var(--raised); color: var(--ink); font: 600 15px/1 var(--sans); }
.sn-tabs { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 4px; padding: 4px; border-radius: var(--r-sm);
  background: var(--fill-2); }
.sn-tab { height: 44px; border-radius: var(--r-xs); display: flex; align-items: center; justify-content: center; gap: 6px;
  font: 600 15px/1 var(--sans); color: var(--body); text-decoration: none; -webkit-tap-highlight-color: transparent; }
.sn-tab[aria-current="page"] { background: var(--raised); color: var(--ink); box-shadow: inset 0 0 0 0.5px var(--rule), var(--card-shadow); }
.sn-tab:focus-visible { outline: 2px solid var(--accent-text); outline-offset: 2px; }
.sn-badge { min-width: 20px; height: 20px; padding: 0 6px; border-radius: var(--r-pill); display: inline-grid; place-items: center;
  font: 700 12px/1 var(--num); background: var(--build-bg); color: var(--build); }
`;

export function StaffNav({
  venues,
  venueId,
  task,
  pending,
  onTask,
  onVenue,
}: {
  venues: readonly StaffVenue[];
  venueId: string;
  task: StaffTask;
  /** Scans waiting to sync, shown on the Scanare link so it stays visible from every page. */
  pending: number;
  onTask: (t: StaffTask) => void;
  onVenue: (id: string) => void;
}) {
  const venue = venues.find((v) => v.id === venueId);
  const tasks = STAFF_TASKS.filter((t) => venue?.tasks.includes(t.id));
  return (
    <div className="sn-wrap">
      <style>{NAV_CSS}</style>
      {venues.length > 1 && (
        <label className="sn-place">
          Locul tău
          <select value={venueId} onChange={(e) => onVenue(e.target.value)}>
            {venues.map((v) => (
              <option key={v.id} value={v.id}>
                {v.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {tasks.length > 1 && (
        <nav aria-label="Sarcini staff" className="sn-tabs">
          {tasks.map((t) => (
            <a
              key={t.id}
              href={staffPath(t.id, venueId)}
              className="sn-tab"
              aria-current={t.id === task ? 'page' : undefined}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                e.preventDefault();
                onTask(t.id);
              }}
            >
              {t.label}
              {t.id === 'scan' && pending > 0 && (
                <span className="sn-badge num" aria-label={`${pending} în coadă de sincronizare`}>
                  {pending}
                </span>
              )}
            </a>
          ))}
        </nav>
      )}
    </div>
  );
}
