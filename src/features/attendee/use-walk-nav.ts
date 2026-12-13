import { useCallback, useEffect, useRef, useState } from 'react';
import { useSiteModel } from '@/lib/use-site-model';
import { walkPath } from '@/lib/site-model';
import { applyNavFix, latLngToSite, onSite, retargetNav, startNav, type GeoState, type PathFor, type WalkNav } from './walk-nav';
import { degradeFix } from './sim-signal';

/**
 * Active walk for "Start drum". GPS is asked only after the fan taps Start drum and is
 * watched only while walking; fixes stay on this phone (never sent to the squad or server).
 * Explicit zone changes (host push, poster scan, manual pick) arrive through `userZoneId`.
 */
export function useWalkNav({ routeTargetVenueId, userZoneId }: { routeTargetVenueId: string | null; userZoneId: string | null }) {
  const site = useSiteModel();
  const pathForRef = useRef<PathFor>(() => null);
  pathForRef.current = (a, b) => (site ? walkPath(site, a, b) : null);

  const [nav, setNav] = useState<WalkNav | null>(null);
  const [geo, setGeo] = useState<GeoState>('pending');
  /** Accuracy radius of the last GPS reading in metres (the phone's own figure), null before any. */
  const [accuracyM, setAccuracyM] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const walking = nav?.status === 'walking';

  const start = useCallback(() => {
    if (!routeTargetVenueId) return;
    setGeo('pending');
    setAccuracyM(null);
    setNav(startNav({ fromZoneId: userZoneId, destId: routeTargetVenueId, pathFor: pathForRef.current, nowMs: Date.now() }));
  }, [routeTargetVenueId, userZoneId]);

  /** Stop or dismiss: tracking ends and the route preview comes back. */
  const stop = useCallback(() => setNav(null), []);

  const zoneFix = useCallback((zoneId: string) => {
    setNav((n) => (n ? applyNavFix(n, { kind: 'zone', zoneId, atMs: Date.now() }, pathForRef.current) : n));
  }, []);

  /** "Confirm — I'm here" / "What do you see?" (#53): one explicit fix at a junction, on this phone only. */
  const landmarkFix = useCallback((junctionId: string) => {
    setNav((n) => (n ? applyNavFix(n, { kind: 'landmark', junctionId, atMs: Date.now() }, pathForRef.current) : n));
  }, []);

  // Consented GPS, only while walking. Arrival or stop clears the watch.
  useEffect(() => {
    if (!walking) return;
    const g = typeof navigator !== 'undefined' ? navigator.geolocation : undefined;
    if (!g) {
      setGeo('unavailable');
      return;
    }
    const id = g.watchPosition(
      (p) => {
        // "Semnal slab" (Setări) drops or blurs the fix the way a weak phone signal does.
        const f = degradeFix({ lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: p.coords.accuracy });
        if (!f) return;
        // A phone far from the festival (testing at home) is not a position on the walk.
        if (!onSite(latLngToSite(f.lat, f.lng))) {
          setGeo('offsite');
          return;
        }
        setGeo('ok');
        setAccuracyM(Number.isFinite(f.accuracyM) ? Math.round(f.accuracyM) : null);
        setNav((n) =>
          n ? applyNavFix(n, { kind: 'gps', lat: f.lat, lng: f.lng, accuracyM: f.accuracyM, atMs: Date.now() }, pathForRef.current) : n,
        );
      },
      (err) => setGeo(err.code === 1 ? 'denied' : 'unavailable'),
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 20_000 },
    );
    return () => g.clearWatch(id);
  }, [walking]);

  // Clock only ages the last fix ("stale"); it never moves the fan.
  useEffect(() => {
    if (!walking) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 5_000);
    return () => window.clearInterval(t);
  }, [walking]);

  // An explicit zone change while walking is a fix.
  const prevZone = useRef(userZoneId);
  useEffect(() => {
    const changed = prevZone.current !== userZoneId;
    prevZone.current = userZoneId;
    if (changed && userZoneId) zoneFix(userZoneId);
  }, [userZoneId, zoneFix]);

  // New route target mid-walk switches destination; a cleared target ends the walk.
  useEffect(() => {
    setNav((n) => {
      if (!n || n.destId === routeTargetVenueId) return n;
      if (!routeTargetVenueId || n.status !== 'walking') return null;
      return retargetNav(n, routeTargetVenueId, pathForRef.current, Date.now());
    });
  }, [routeTargetVenueId]);

  return { nav, geo, accuracyM, nowMs: walking ? Math.max(nowMs, nav?.lastFixMs ?? 0) : nowMs, start, stop, zoneFix, landmarkFix };
}
