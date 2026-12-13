import { Component, lazy, Suspense, type ErrorInfo, type ReactNode } from 'react';
import { LoaderCircle } from 'lucide-react';
import { RadarProvider } from './lib/radar-client';
import { getFanPrefs } from './lib/fan-prefs';
import AttendeeApp from './features/attendee/AttendeeApp';

// Heavy surfaces load on demand so the fan route stays small:
// three.js only ships with /ops, jsQR only with /staff.
// import.meta.glob (not import()) so a surface that isn't built yet shows a
// placeholder instead of breaking the whole app.
type PageModule = { default: () => ReactNode };
const pages = import.meta.glob<PageModule>([
  './features/ops/OpsDashboard.tsx',
  './features/ops/DecisionReviewPage.tsx',
  './features/ops/analytics/OpsAnalyticsPage.tsx',
  './features/staff/StaffPad.tsx',
  './features/staff/StaffStatsPage.tsx',
  './features/bridge/BridgeInspector.tsx',
  './features/progress/ProgressPage.tsx',
]);

function lazyPage(path: string, label: string) {
  return lazy(async () => {
    const load = pages[path];
    if (!load) return { default: () => <NotBuilt label={label} /> };
    return load();
  });
}

const OpsDashboard = lazyPage('./features/ops/OpsDashboard.tsx', '/ops');
const DecisionReviewPage = lazyPage('./features/ops/DecisionReviewPage.tsx', '/ops/review');
const OpsAnalyticsPage = lazyPage('./features/ops/analytics/OpsAnalyticsPage.tsx', '/ops/analytics');
const StaffPad = lazyPage('./features/staff/StaffPad.tsx', '/staff');
const StaffStatsPage = lazyPage('./features/staff/StaffStatsPage.tsx', '/staff/stats');
const BridgeInspector = lazyPage('./features/bridge/BridgeInspector.tsx', '/bridge');
const ProgressPage = lazyPage('./features/progress/ProgressPage.tsx', '/progress');

function NotBuilt({ label }: { label: string }) {
  return (
    <div
      style={{
        minHeight: '100dvh',
        display: 'grid',
        placeItems: 'center',
        padding: 24,
        background: 'transparent',
        color: 'var(--muted)',
        fontFamily: 'var(--sans)',
        fontSize: 15,
        textAlign: 'center',
      }}
    >
      <span>
        <span className="font-code" style={{ color: 'var(--ink)' }}>
          {label}
        </span>{' '}
        nu e gata încă.
      </span>
    </div>
  );
}

type Route = 'attendee' | 'ops' | 'ops-review' | 'ops-analytics' | 'staff' | 'staff-stats' | 'bridge' | 'progress';

function routeFor(pathname: string): Route {
  const [first = '', second = ''] = pathname.split('/').filter(Boolean);
  if (first === 'ops') return second === 'review' ? 'ops-review' : second === 'analytics' ? 'ops-analytics' : 'ops';
  if (first === 'staff') return second === 'stats' ? 'staff-stats' : 'staff';
  if (first === 'bridge') return 'bridge';
  if (first === 'progress') return 'progress';
  // "/" and "/z/:zoneId" (poster check-ins) both belong to the fan app.
  return 'attendee';
}

/** /progress is English; the fan app follows the fan's language; staff and ops are Romanian. */
function routeIsEn(route: Route): boolean {
  if (route === 'progress') return true;
  return route === 'attendee' && getFanPrefs().locale === 'en';
}

function RouteFallback({ en }: { en: boolean }) {
  return (
    <div
      role="status"
      style={{
        minHeight: '100dvh',
        display: 'grid',
        placeItems: 'center',
        background: 'transparent',
        color: 'var(--muted)',
        fontFamily: 'var(--sans)',
        fontSize: 15,
        fontWeight: 500,
      }}
    >
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
        <LoaderCircle size={18} strokeWidth={2.4} className="animate-spin" aria-hidden="true" />
        {en ? 'Loading…' : 'Se încarcă…'}
      </span>
    </div>
  );
}

class RouteErrorBoundary extends Component<{ children: ReactNode; en: boolean }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Queue Radar route crashed', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    const { en } = this.props;
    return (
      <div
        role="alert"
        style={{
          minHeight: '100dvh',
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          background: 'transparent',
          color: 'var(--ink)',
          fontFamily: 'var(--sans)',
          textAlign: 'center',
        }}
      >
        <div className="card" style={{ width: '100%', maxWidth: 360, padding: '32px 24px 24px' }}>
          <p className="text-title" style={{ margin: '0 0 8px' }}>
            {en ? 'Something went wrong.' : 'Ceva nu a mers.'}
          </p>
          <p style={{ color: 'var(--body)', margin: '0 0 24px', fontSize: 15, lineHeight: 1.45 }}>
            {en ? 'Data saved on your phone is safe. Reload the page.' : 'Datele salvate pe telefon sunt în siguranță. Reîncarcă pagina.'}
          </p>
          <button
            type="button"
            className="qr-btn qr-btn-primary"
            onClick={() => window.location.reload()}
            style={{ width: '100%', height: 50, padding: '0 24px', fontSize: 17 }}
          >
            {en ? 'Reload' : 'Reîncarcă'}
          </button>
        </div>
      </div>
    );
  }
}

export function App() {
  const route = routeFor(window.location.pathname);
  const en = routeIsEn(route);

  // Internal team page: static data, no live connection to the radar server.
  if (route === 'progress') {
    return (
      <RouteErrorBoundary en={en}>
        <Suspense fallback={<RouteFallback en={en} />}>
          <ProgressPage />
        </Suspense>
      </RouteErrorBoundary>
    );
  }

  // The decision review reads its own endpoints only: no live radar socket behind it.
  if (route === 'ops-review') {
    return (
      <RouteErrorBoundary en={en}>
        <Suspense fallback={<RouteFallback en={en} />}>
          <DecisionReviewPage />
        </Suspense>
      </RouteErrorBoundary>
    );
  }

  return (
    <RadarProvider>
      <RouteErrorBoundary en={en}>
        <Suspense fallback={<RouteFallback en={en} />}>
          {route === 'ops' && <OpsDashboard />}
          {route === 'ops-analytics' && <OpsAnalyticsPage />}
          {route === 'staff' && <StaffPad />}
          {route === 'staff-stats' && <StaffStatsPage />}
          {route === 'bridge' && <BridgeInspector />}
          {route === 'attendee' && <AttendeeApp />}
        </Suspense>
      </RouteErrorBoundary>
    </RadarProvider>
  );
}

export default App;
