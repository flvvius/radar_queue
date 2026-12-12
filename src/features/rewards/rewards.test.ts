import { describe, expect, it } from 'vitest';
import {
  authorizedStations,
  classifyStampResponse,
  formatEurCents,
  normaliseChallengeCode,
  parseFanRewards,
  parseOpsRewards,
} from './Rewards';
import type { SessionView } from '@/features/session/session-client';

const baseSession: SessionView = {
  fanId: 'fan-1',
  ops: false,
  venues: [],
  demo: false,
  demoControls: false,
};

describe('rewards helpers', () => {
  it('authorizes only refill/photo venues or demo/* sessions', () => {
    expect(authorizedStations(null)).toEqual([]);
    expect(authorizedStations({ ...baseSession, venues: ['sunset-bar'] })).toEqual([]);
    expect(authorizedStations({ ...baseSession, ops: true, venues: [] })).toEqual([]);
    expect(authorizedStations({ ...baseSession, venues: ['refill'] })).toEqual(['refill']);
    expect(authorizedStations({ ...baseSession, venues: ['photo'] })).toEqual(['photo']);
    expect(authorizedStations({ ...baseSession, venues: ['sunset-bar', 'refill', 'photo'] })).toEqual([
      'refill',
      'photo',
    ]);
    expect(authorizedStations({ ...baseSession, venues: ['*'] })).toEqual(['refill', 'photo']);
    expect(authorizedStations({ ...baseSession, demo: true, venues: [] })).toEqual(['refill', 'photo']);
  });

  it('classifies stamp responses strictly without false success', () => {
    expect(classifyStampResponse(true, 200, { ok: true }, 'refill', 'ABC123').kind).toBe('stamped');
    expect(classifyStampResponse(true, 200, { ok: true, duplicate: true }, 'photo', 'ABC123').kind).toBe(
      'duplicate',
    );
    expect(classifyStampResponse(true, 200, { ok: false, error: 'NOT_FOUND' }, 'refill', 'ABC123').kind).toBe(
      'error',
    );
    expect(classifyStampResponse(false, 500, { ok: true }, 'refill', 'ABC123').kind).toBe('error');
    expect(classifyStampResponse(true, 200, null, 'photo', 'ABC123').kind).toBe('error');
  });

  it('validates fan and ops rewards payloads strictly', () => {
    expect(
      parseFanRewards({
        ok: true,
        challenge: {
          code: 'CH-7K4M',
          expiresAtMs: 1_760_000_000_000,
          refill: true,
          photo: false,
          completed: false,
        },
        challengeCents: 0,
        bonusCents: 50,
        pendingBonusCents: 50,
      }),
    ).toEqual({
      challenge: {
        code: 'CH-7K4M',
        expiresAtMs: 1_760_000_000_000,
        refill: true,
        photo: false,
        completed: false,
      },
      challengeCents: 0,
      bonusCents: 50,
      pendingBonusCents: 50,
    });

    expect(
      parseFanRewards({
        ok: true,
        challenge: null,
        challengeCents: 100,
        bonusCents: 0,
        pendingBonusCents: 0,
      }),
    ).toEqual({
      challenge: null,
      challengeCents: 100,
      bonusCents: 0,
      pendingBonusCents: 0,
    });

    expect(parseFanRewards({ ok: false, challenge: null, challengeCents: 0, bonusCents: 0, pendingBonusCents: 0 })).toBeNull();
    expect(parseFanRewards({ ok: true, challenge: { code: '' }, challengeCents: 0, bonusCents: 0, pendingBonusCents: 0 })).toBeNull();

    expect(
      parseOpsRewards({
        ok: true,
        capCents: 44_000,
        heldCents: 250,
        challengeCents: 300,
        bonusCents: 150,
        availableCents: 43_300,
      }),
    ).toEqual({
      capCents: 44_000,
      heldCents: 250,
      challengeCents: 300,
      bonusCents: 150,
      availableCents: 43_300,
    });
    expect(parseOpsRewards({ ok: true, capCents: Number.NaN })).toBeNull();
  });

  it('normalises alphanumeric codes and formats euro cents', () => {
    expect(normaliseChallengeCode('  ab-12 c! ')).toBe('AB-12C');
    expect(formatEurCents(100)).toBe('€1,00');
    expect(formatEurCents(50)).toBe('€0,50');
    expect(formatEurCents(0)).toBe('€0,00');
  });
});
