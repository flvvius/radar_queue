import { describe, expect, it } from 'vitest';
import {
  checkinHistoryState,
  checkinOriginOf,
  homePath,
  initialSection,
  isDepartureAction,
  isEmbeddedHost,
  withSimulatorFlag,
} from '@/features/attendee/attendee-navigation';

describe('attendee navigation', () => {
  it('resumes the current section on reload and still honours explicit links', () => {
    const saved = { qrSection: 'vouchers' };
    expect(initialSection('', saved)).toBe('vouchers');
    expect(initialSection('?tab=trip', saved)).toBe('queues');
    expect(initialSection('?tab=map', saved)).toBe('map');
    expect(initialSection('?join=ABC&tab=settings', saved)).toBe('squad');
    expect(initialSection('', checkinHistoryState('queues'))).toBe('queues');
    expect(initialSection('', { qrSection: 'unknown' })).toBe('map');
    expect(initialSection('', null)).toBe('map');
  });

  it('remembers the section a QR scan started from, and nothing for outside links', () => {
    expect(checkinOriginOf(checkinHistoryState('queues'))).toBe('queues');
    expect(checkinOriginOf(null)).toBeNull();
    expect(checkinOriginOf({ qrCheckinFrom: 'lineup' })).toBeNull();
  });

  it('lets the festival app own the bottom bar in the WebView and the simulator only', () => {
    expect(isEmbeddedHost('rn-webview')).toBe(true);
    expect(isEmbeddedHost('iframe-simulator')).toBe(true);
    expect(isEmbeddedHost('standalone-pwa')).toBe(false);
    expect(homePath(true)).toBe('/?hostSim=1');
    expect(homePath(false)).toBe('/');
  });

  it('keeps the /bridge simulator flag on a poster link without touching the signed p and s', () => {
    const signed = '/z/bar-nord?p=P%201&s=abc_DEF-123';
    expect(withSimulatorFlag(signed, false)).toBe(signed); // standalone and the real WebView
    expect(withSimulatorFlag(signed, true)).toBe(`${signed}&hostSim=1`);
    expect(withSimulatorFlag(`${signed}&hostSim=1`, true)).toBe(`${signed}&hostSim=1`); // reload: no duplicate
    expect(new URLSearchParams(withSimulatorFlag(signed, true).split('?')[1]).get('s')).toBe('abc_DEF-123');
  });

  it('previews a route for departures and only opens the place for "Vezi" / "Deschide"', () => {
    expect(isDepartureAction('bar-nord', 'bar-nord', 'leave_now')).toBe(true); // Mergi acum la
    expect(isDepartureAction('sunset-bar', 'bar-nord', 'skip')).toBe(true); // feasible alternative or stage
    expect(isDepartureAction('bar-nord', 'bar-nord', 'stay')).toBe(false); // Vezi
    expect(isDepartureAction('bar-nord', 'bar-nord', 'skip')).toBe(false); // Deschide
  });
});
