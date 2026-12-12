import { Component, lazy, Suspense, type ErrorInfo, type ReactNode } from 'react';
import { RadarProvider } from './lib/radar-client';
import AttendeeApp from './features/attendee/AttendeeApp';

// Heavy surfaces load on demand so the fan route stays small:
// three.js only ships with /ops, jsQR only with /staff.
const OpsDashboard = lazy(() => import('./features/ops/OpsDashboard'));
const StaffPad = lazy(() => import('./features/staff/StaffPad'));
const BridgeInspector = lazy(() => import('./features/bridge/BridgeInspector'));

type Route = 'attendee' | 'ops' | 'staff' | 'bridge';

function routeFor(pathname: string): Route {
  const first = pathname.split('/').filter(Boolean)[0] ?? '';
  if (first === 'ops') return 'ops';
  if (first === 'staff') return 'staff';
  if (first === 'bridge') return 'bridge';
  // "/" and "/z/:zoneId" (poster check-ins) both belong to the fan app.
  return 'attendee';
}

function RouteFallback() {
  return (
    <div
      role="status"
      style={{
        minHeight: '100dvh',
        display: 'grid',
        placeItems: 'center',
        background: 'var(--bg)',
        color: 'var(--muted)',
        fontFamily: 'var(--mono)',
        fontSize: 12,
        letterSpacing: '0.14em',
        textTransform: 'uppercase',
      }}
    >
      Se încarcă…
    </div>
  );
}

class RouteErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Queue Radar route crashed', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div
        role="alert"
        style={{
          minHeight: '100dvh',
          display: 'grid',
          placeItems: 'center',
          padding: 24,
          background: 'var(--bg)',
          color: 'var(--ink)',
          fontFamily: 'var(--sans)',
          textAlign: 'center',
        }}
      >
        <div style={{ maxWidth: 360 }}>
          <p style={{ fontFamily: 'var(--serif)', fontSize: 32, margin: '0 0 8px' }}>Ceva nu a mers.</p>
          <p style={{ color: 'var(--body)', margin: '0 0 20px', lineHeight: 1.5 }}>
            Datele salvate pe telefon sunt în siguranță. Reîncarcă pagina.
          </p>
          <button
            type="button"
            className="qr-btn"
            onClick={() => window.location.reload()}
            style={{
              height: 48,
              padding: '0 20px',
              borderRadius: 12,
              border: 0,
              background: 'var(--ink)',
              color: 'var(--bg)',
              font: '600 15px var(--sans)',
            }}
          >
            Reîncarcă
          </button>
        </div>
      </div>
    );
  }
}

export function App() {
  const route = routeFor(window.location.pathname);

  return (
    <RadarProvider>
      <RouteErrorBoundary>
        <Suspense fallback={<RouteFallback />}>
          {route === 'ops' && <OpsDashboard />}
          {route === 'staff' && <StaffPad />}
          {route === 'bridge' && <BridgeInspector />}
          {route === 'attendee' && <AttendeeApp />}
        </Suspense>
      </RouteErrorBoundary>
    </RadarProvider>
  );
}

export default App;
