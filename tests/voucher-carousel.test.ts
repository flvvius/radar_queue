import { describe, expect, it } from 'vitest';
import { rubberBand, settleDirection } from '../src/features/attendee/use-swipe-carousel';
import { voucherBrand } from '../src/features/attendee/voucher-brand';
import { ORGANIZER_FUNDER, SPONSOR_SEEDS } from '../src/engine/nibiru-venues';
import { FLASH_KIND_IDS, FLASH_KINDS } from '../src/engine/flash-activations';

describe('voucher swipe carousel', () => {
  it('settles on the pass the throw points to, never past the ends', () => {
    expect(settleDirection(-200, 0, 360, 0, 3)).toBe(1); // dragged past half
    expect(settleDirection(-40, -1.2, 360, 0, 3)).toBe(1); // short fast flick
    expect(settleDirection(-40, 0, 360, 0, 3)).toBe(0); // short slow drag springs back
    expect(settleDirection(250, 2, 360, 0, 3)).toBe(0); // no pass before the first
    expect(settleDirection(-250, -2, 360, 2, 3)).toBe(0); // none after the last
    expect(settleDirection(200, 0, 360, 2, 3)).toBe(-1);
  });

  it('resists past the ends and never travels a full width', () => {
    expect(Math.abs(rubberBand(100, 360))).toBeLessThan(100);
    expect(Math.abs(rubberBand(5000, 360))).toBeLessThan(360);
    expect(rubberBand(-100, 360)).toBeLessThan(0);
  });

  it('brands every pass: each seeded funder has its own look, none falls back to a generic one', () => {
    const bands = [...SPONSOR_SEEDS.map((s) => s.sponsorName)].map((n) => voucherBrand(n).band);
    expect(new Set(bands).size).toBe(bands.length);
    expect(bands.every((b) => b.startsWith('#'))).toBe(true);
    expect(voucherBrand(undefined)).toEqual(voucherBrand(ORGANIZER_FUNDER));
    expect(voucherBrand('Unknown Co').band).toMatch(/^#/);
    expect(voucherBrand('Unknown Co')).toEqual(voucherBrand('Unknown Co'));
  });

  it('offers a branded free Coca-Cola pass', () => {
    expect(FLASH_KIND_IDS).toContain('cola');
    expect(FLASH_KINDS.cola.sponsorName).toBe('Coca-Cola');
    expect(SPONSOR_SEEDS.some((s) => s.sponsorName === 'Coca-Cola')).toBe(true);
  });
});
