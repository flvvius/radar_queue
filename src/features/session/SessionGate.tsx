import { useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import { enterLocalDemo, isRoleRoute, loginWithCode, logoutRoles, type BootResult, type SessionView } from './session-client';
import { DemoTape } from '@/components/DemoTape';

type GatedRoute = 'ops' | 'staff' | null;

function gatedRoute(pathname: string): GatedRoute {
  if (!isRoleRoute(pathname)) return null;
  return pathname.split('/').filter(Boolean)[0] === 'ops' ? 'ops' : 'staff';
}

function allowed(route: GatedRoute, s: SessionView | null): boolean {
  if (!route) return true;
  if (!s) return false;
  if (route === 'ops') return s.ops;
  // operators may staff any bar (server canStaffVenue)
  return s.ops || s.venues.length > 0;
}

/** Every place staff can work at (bars, food, water points, toilets); stages have no counter. */
const BARS = NIBIRU_VENUES.filter((v) => v.kind !== 'stage');

const ERRORS: Record<string, string> = {
  BAD_CODE: 'Cod greșit pentru acest rol sau loc.',
  MISSING_CODE: 'Introdu codul primit de la organizator.',
  RATE_LIMITED: 'Prea multe încercări. Așteaptă un minut.',
  DEMO_OFF: 'Demo-ul fără cod e oprit pe acest server.',
  NETWORK: 'Serverul nu răspunde. Verifică conexiunea.',
};

const page: CSSProperties = {
  minHeight: '100dvh',
  display: 'grid',
  placeItems: 'center',
  padding: 16,
  background: 'var(--bg)',
  color: 'var(--ink)',
  fontFamily: 'var(--sans, system-ui)',
};
const card: CSSProperties = {
  width: '100%',
  maxWidth: 380,
  display: 'grid',
  gap: 14,
  padding: 24,
  borderRadius: 'var(--r-lg, 16px)',
  background: 'var(--raised)',
  border: '1px solid var(--rule)',
  boxShadow: 'var(--panel-shadow, none)',
};
const field: CSSProperties = {
  width: '100%',
  minHeight: 44,
  padding: '10px 12px',
  borderRadius: 'var(--r-md, 10px)',
  border: '1px solid var(--rule)',
  background: 'var(--fill, transparent)',
  color: 'var(--ink)',
  font: 'inherit',
  fontSize: 16,
};
const primary: CSSProperties = {
  minHeight: 44,
  borderRadius: 'var(--r-sm, 10px)',
  border: 0,
  background: 'var(--ink)',
  color: 'var(--bg)',
  padding: '0 16px',
  font: 'inherit',
  fontWeight: 600,
  cursor: 'pointer',
};
const ghost: CSSProperties = { ...primary, background: 'transparent', color: 'var(--ink)', border: '1px solid var(--rule)' };

function LoginPanel({ route, boot }: { route: 'ops' | 'staff'; boot: BootResult }) {
  const [code, setCode] = useState('');
  const [venueId, setVenueId] = useState(BARS[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Realtime connections keep the grants they opened with: reload to reconnect with the new role.
  const done = (r: { ok: boolean; error?: string; session?: SessionView | null }) => {
    // A valid code for another role (a staff code on /ops): reloading would show this same form again.
    if (r.ok && r.session && !allowed(route, r.session)) {
      setBusy(false);
      setError(route === 'ops' ? 'Codul e de personal, nu de operator. Folosește codul de operator.' : 'Codul nu dă acces la niciun loc. Verifică locul ales.');
      return;
    }
    if (r.ok) window.location.reload();
    else {
      setBusy(false);
      setError(ERRORS[r.error ?? ''] ?? 'Autentificare eșuată.');
    }
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    done(await loginWithCode(code, route === 'staff' ? venueId : ''));
  };

  const title = route === 'ops' ? 'Consolă operator' : 'Telefon personal';
  const lead =
    route === 'ops'
      ? 'Introdu codul de operator primit de la organizator.'
      : 'Alege locul și introdu codul de personal. Scannerul acceptă doar vouchere pentru locul tău.';

  return (
    <main style={page}>
      <form style={card} onSubmit={submit} aria-labelledby="session-title">
        <h1 id="session-title" style={{ margin: 0, fontSize: 22, fontWeight: 700 }}>
          {title}
        </h1>
        <p style={{ margin: 0, color: 'var(--body)', fontSize: 15, lineHeight: 1.45 }}>{lead}</p>
        {route === 'staff' && (
          <label style={{ display: 'grid', gap: 6, fontSize: 14, fontWeight: 600 }}>
            Locul tău (bar, stand sau stație)
            <select style={field} value={venueId} onChange={(e) => setVenueId(e.target.value)}>
              {BARS.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
              <option value="refill">Stație de reumplere</option>
              <option value="photo">Cabină foto</option>
            </select>
          </label>
        )}
        <label style={{ display: 'grid', gap: 6, fontSize: 14, fontWeight: 600 }}>
          Cod de acces
          <input
            style={field}
            type="password"
            autoComplete="one-time-code"
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </label>
        {error && (
          <p role="alert" style={{ margin: 0, color: 'var(--jam)', fontSize: 14 }}>
            {error}
          </p>
        )}
        <button type="submit" style={primary} disabled={busy || !code.trim()}>
          {busy ? 'Se verifică…' : 'Intră'}
        </button>
        {boot.demoAvailable && (
          <DemoTape>
          <button
            type="button"
            style={ghost}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              done(await enterLocalDemo());
            }}
          >
            Intră în demo (fără cod)
          </button>
          </DemoTape>
        )}
        <a href="/" style={{ color: 'var(--muted)', fontSize: 14, textAlign: 'center' }}>
          Înapoi la aplicația pentru fani
        </a>
      </form>
    </main>
  );
}

/**
 * Who is signed in, with a way out. On /staff it sits in the page flow at the top, as wide as the
 * staff column, because the bottom of the phone belongs to the pause dock; on /ops (desktop) it is a
 * small pill in the bottom-right corner that fits inside the side panel's bottom padding.
 */
function RoleChip({ session, placement }: { session: SessionView; placement: 'flow' | 'corner' }) {
  const [leaving, setLeaving] = useState(false);
  const [leaveFailed, setLeaveFailed] = useState(false);
  const venues = session.venues.includes('*')
    ? 'toate locurile'
    : session.venues.map((id) => VENUE_BY_ID[id]?.shortName ?? id).join(', ');
  const label = session.ops ? 'Operator' : `Personal · ${venues}`;
  const corner: CSSProperties = {
    position: 'fixed',
    right: 8,
    bottom: 'calc(6px + env(safe-area-inset-bottom, 0px))',
    zIndex: 50,
    maxWidth: 'calc(100vw - 16px)',
    padding: '2px 2px 2px 10px',
    fontSize: 12,
  };
  const flow: CSSProperties = {
    margin: '8px auto 0',
    maxWidth: 568,
    width: 'calc(100% - 32px)',
    justifyContent: 'space-between',
    padding: '4px 4px 4px 12px',
    fontSize: 13,
  };
  return (
    <div
      style={{
        ...(placement === 'corner' ? corner : flow),
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        borderRadius: 'var(--r-sm, 10px)',
        background: 'var(--raised)',
        border: '1px solid var(--rule)',
        color: 'var(--ink)',
        fontFamily: 'var(--sans, system-ui)',
      }}
    >
      <span
        role={leaveFailed ? 'alert' : undefined}
        style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: leaveFailed ? 'var(--jam)' : undefined }}
      >
        {/* no signal: the cookie still holds the role, so say so instead of reloading into it */}
        {leaveFailed ? 'Nu am putut ieși. Reîncearcă cu semnal.' : label}
      </span>
      <button
        type="button"
        style={{ ...ghost, flex: 'none', minHeight: placement === 'corner' ? 26 : 36, padding: '0 12px', fontSize: 'inherit' }}
        disabled={leaving}
        onClick={async () => {
          if (leaving) return;
          setLeaving(true);
          setLeaveFailed(false);
          if (await logoutRoles()) {
            window.location.reload();
            return;
          }
          setLeaving(false);
          setLeaveFailed(true);
        }}
      >
        {leaving ? 'Ies…' : 'Ieși'}
      </button>
    </div>
  );
}

/**
 * /ops and /staff open straight into the demo run (session-client enters it on any host, #63).
 * The code login only shows when the server turned the code-free demo off (RADAR_DEMO_LOGIN=off)
 * or the demo entry failed.
 * Never blocks when the server could not be reached (prepared offline cold load):
 * the server enforces roles on every request anyway.
 */
export function SessionGate({ boot, children }: { boot: BootResult | null; children: ReactNode }) {
  const route = gatedRoute(window.location.pathname);
  if (!boot || !route) return <>{children}</>;
  if (!allowed(route, boot.session)) return <LoginPanel route={route} boot={boot} />;
  const chip = boot.session && !boot.session.demo;
  return (
    <>
      {chip && route === 'staff' && <RoleChip session={boot.session!} placement="flow" />}
      {children}
      {chip && route === 'ops' && <RoleChip session={boot.session!} placement="corner" />}
    </>
  );
}
