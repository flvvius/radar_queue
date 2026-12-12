import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
});

async function freshModule() {
  vi.resetModules();
  return import('../src/lib/fan-prefs');
}

describe('fan prefs (#24)', () => {
  beforeEach(() => store.clear());

  it('formats miles, feet and metres for display', async () => {
    const { formatDistance } = await freshModule();
    expect(formatDistance(1609.344, 'imperial', 'en')).toBe('1 mi');
    expect(formatDistance(0, 'imperial')).toBe('0 ft');
    expect(formatDistance(0, 'metric')).toBe('0 m');
    // a short walk ahead never reads "0 mi"
    expect(formatDistance(2, 'imperial')).toBe('10 ft');
    expect(formatDistance(120, 'imperial')).toBe('390 ft');
    expect(formatDistance(500, 'imperial', 'en')).toBe('0.3 mi');
    expect(formatDistance(500, 'imperial', 'ro')).toBe('0,3 mi');
    expect(formatDistance(140, 'metric')).toBe('140 m');
    expect(formatDistance(1250, 'metric', 'ro')).toBe('1,3 km');
  });

  it('defaults to Romanian + metric and ignores invalid saved values', async () => {
    store.set('qr_chat_locale', 'de');
    store.set('qr_distance_units', 'parsecs');
    const { getFanPrefs } = await freshModule();
    expect(getFanPrefs()).toEqual({ locale: 'ro', units: 'metric' });
  });

  it('persists changes, notifies, and restores them on the next launch', async () => {
    const m = await freshModule();
    const seen = vi.fn();
    m.subscribeFanPrefs(seen);
    m.setFanLocale('en');
    m.setDistanceUnit('imperial');
    expect(seen).toHaveBeenCalledTimes(2);
    const relaunched = await freshModule();
    expect(relaunched.getFanPrefs()).toEqual({ locale: 'en', units: 'imperial' });
    const t = relaunched.fanText(relaunched.getFanPrefs());
    expect(t.L('Închide', 'Close')).toBe('Close');
    expect(t.L('Doar română')).toBe('Doar română');
    expect(t.count(20, ['loc', 'locuri'], ['place', 'places'])).toBe('20 places');
    expect(relaunched.fanText({ locale: 'ro', units: 'metric' }).count(20, ['loc', 'locuri'], ['place', 'places'])).toBe('20 de locuri');
  });
});
