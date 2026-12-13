import { describe, expect, it } from 'vitest';
import { rubberBand, settleDirection } from '../src/features/attendee/use-swipe-carousel';
import { voucherBrand } from '../src/features/attendee/voucher-brand';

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

  it('brands sponsor passes and keeps festival offers on the accent', () => {
    expect(voucherBrand('Red Bull').band).not.toBe('var(--accent)');
    expect(voucherBrand(undefined).band).toBe('var(--accent)');
    expect(voucherBrand('Unknown Co').band).toBe('var(--accent)');
  });
});
