import { describe, expect, it } from 'vitest';
import { RadarStore } from '../server/store';
import { runSponsorAuction } from '../src/engine/economics';
import { ORGANIZER_FUNDER, SPONSOR_SEEDS, funderLineRo } from '../src/engine/nibiru-venues';
import { detectLocale, rulesAnswer, venueTable } from '../src/engine/fan-chat-rules';
import { newNearbyFlashes } from '../src/features/attendee/use-flash-alert';

describe('18+ gate on bar vouchers', () => {
  it('refuses a 16-17 fan at an alcohol venue, lets an adult claim', () => {
    const store = new RadarStore({ dbPath: ':memory:', autoTick: false });
    try {
      store.conductor('trigger_surge');
      expect(store.conductor('approve_220').ok).toBe(true);
      expect(store.claim({ deviceId: 'teen', venueId: 'sunset-bar', ageBand: '16-17' }).reason).toBe('AGE_GATE_18');
      expect(store.claim({ deviceId: 'teen', ageBand: '16-17' }).reason).toBe('AGE_GATE_18');
      expect(store.claim({ deviceId: 'adult', venueId: 'sunset-bar', ageBand: '16+' }).ok).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe('sponsor funding model', () => {
  it('the organizer funds when no sponsor has budget left, never a hardcoded brand', () => {
    const spent = Object.fromEntries(SPONSOR_SEEDS.filter((s) => s.funderKind !== 'organizer').map((s) => [s.sponsorName, s.budgetTotalEur]));
    const { winnerByVenue } = runSponsorAuction(['sunset-bar'], spent);
    expect(winnerByVenue['sunset-bar']).toBe(ORGANIZER_FUNDER);
    expect(funderLineRo(ORGANIZER_FUNDER)).toBe('Ofertă de la festival');
    expect(funderLineRo('BT Pay')).toBe('Coadă scurtată de BT Pay');
  });

  it('a brand outside the category (BT Pay) funds once the category sponsors run dry', () => {
    const spent = { Ursus: 4450, 'Red Bull': 3600 };
    expect(runSponsorAuction(['beer-garden'], spent).winnerByVenue['beer-garden']).toBe('BT Pay');
  });
});

describe('fan chat offline + English', () => {
  it('answers in English from cached waits', () => {
    expect(detectLocale('where is the nearest toilet?')).toBe('en');
    expect(detectLocale('unde e toaleta?')).toBe('ro');
    const r = rulesAnswer(venueTable({ venues: {} }, 'bar-nord'), 'nearest toilet', 'bar-nord', 'en');
    expect(r.reply).toMatch(/^Shortest queues for toilets/);
    expect(r.venueIds.length).toBeGreaterThan(0);
  });

  it('sends emergencies to 112 and a steward, and reads „apă” as water', () => {
    const rows = venueTable({ venues: {} }, 'bar-nord');
    const sos = rulesAnswer(rows, 'unde e prim ajutor?', 'bar-nord', 'ro');
    expect(sos.reply).toMatch(/112/);
    expect(sos.venueIds).toEqual([]);
    expect(rulesAnswer(rows, 'my friend fainted', 'bar-nord', detectLocale('my friend fainted')).reply).toMatch(/^For a medical/);
    expect(rulesAnswer(rows, 'apă gratis', 'bar-nord', 'ro').reply).toMatch(/^Cele mai scurte cozi la apă/);
  });
});

describe('flash alert', () => {
  it('alerts once, only near the fan and only while slots are left', () => {
    const a = { id: 'f1', perkRo: 'Apă rece', sponsorName: 'Lidl CSR', spotVenueId: 'water-sud', spotName: 'Apă Sud', walkMin: 2, endsAtMs: 2000, slotsLeft: 5, nearVenueIds: ['bar-nord'] };
    expect(newNearbyFlashes([a], 'bar-nord', new Set(), 1000)).toHaveLength(1);
    expect(newNearbyFlashes([a], 'bar-nord', new Set(['f1']), 1000)).toHaveLength(0);
    expect(newNearbyFlashes([a], 'food-court', new Set(), 1000)).toHaveLength(0);
    expect(newNearbyFlashes([{ ...a, slotsLeft: 0 }], 'bar-nord', new Set(), 1000)).toHaveLength(0);
  });
});
