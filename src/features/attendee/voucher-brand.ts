import { funderKindOf } from '@/engine/nibiru-venues';

/**
 * Sponsor look for a live voucher pass, like the logo row of a wallet pass. Only the band, a
 * thin stripe under it and the big discount figure take the brand; the pass stays white paper,
 * and a used or expired pass drops the brand for its state colour. Festival-funded and unknown
 * sponsors keep the accent, so the Beach, Please! layer still recolours them.
 */
export interface VoucherBrand {
  /** Band background. */
  band: string;
  /** Text on the band. */
  ink: string;
  /** 4px stripe under the band. */
  stripe: string;
  /** The "−15%" figure on white paper (dark enough for 4.5:1). */
  figure: string;
}

const ACCENT: VoucherBrand = {
  band: 'var(--accent)',
  ink: 'var(--accent-ink)',
  stripe: 'color-mix(in srgb, var(--accent) 55%, var(--paper-ink))',
  figure: 'var(--paper-ink)',
};

/* Hues stay off the status colours: crimson is darker than --jam, gold sits on black. */
const BRANDS: Record<string, VoucherBrand> = {
  'Red Bull': { band: '#0E2350', ink: '#FFFFFF', stripe: '#FFC906', figure: '#0E2350' },
  'BT Pay': { band: '#3E1F7A', ink: '#FFFFFF', stripe: '#F2B705', figure: '#3E1F7A' },
  Ursus: { band: '#141414', ink: '#F4E3B5', stripe: '#C9A44C', figure: '#141414' },
  'KFC / Taco Bell': { band: '#8E1630', ink: '#FFFFFF', stripe: '#5B2A86', figure: '#8E1630' },
  'Lidl CSR': { band: '#0050AA', ink: '#FFFFFF', stripe: '#FFE500', figure: '#0050AA' },
};

export function voucherBrand(sponsorName: string | undefined): VoucherBrand {
  if (!sponsorName || funderKindOf(sponsorName) === 'organizer') return ACCENT;
  return BRANDS[sponsorName] ?? ACCENT;
}
