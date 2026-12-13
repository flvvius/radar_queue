import { ORGANIZER_FUNDER } from '@/engine/nibiru-venues';

/**
 * Funder look for a live voucher pass, like the logo row of a wallet pass. Only the band, a
 * thin stripe under it and the big discount figure take the brand; the pass stays white paper,
 * and a used or expired pass drops the brand for its state colour. Every funder has a look:
 * the festival's own offers too, and a sponsor typed in by ops gets a fixed look from its name.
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

/* Hues stay off the status colours: crimson is darker than --jam, gold sits on black. */
const BRANDS: Record<string, VoucherBrand> = {
  'Red Bull': { band: '#0E2350', ink: '#FFFFFF', stripe: '#FFC906', figure: '#0E2350' },
  'BT Pay': { band: '#3E1F7A', ink: '#FFFFFF', stripe: '#F2B705', figure: '#3E1F7A' },
  Ursus: { band: '#141414', ink: '#F4E3B5', stripe: '#C9A44C', figure: '#141414' },
  'KFC / Taco Bell': { band: '#8E1630', ink: '#FFFFFF', stripe: '#5B2A86', figure: '#8E1630' },
  'Lidl CSR': { band: '#0050AA', ink: '#FFFFFF', stripe: '#FFE500', figure: '#0050AA' },
  /* Coca-Cola red, deepened so white text holds 4.5:1 and it reads apart from --jam. */
  'Coca-Cola': { band: '#B30012', ink: '#FFFFFF', stripe: '#1A1A1A', figure: '#B30012' },
  /* The festival's own offers: night sky and sunset orange of the Nibiru site. */
  [ORGANIZER_FUNDER]: { band: '#12324A', ink: '#FFFFFF', stripe: '#FF7A1A', figure: '#12324A' },
};

/* Looks for a sponsor not listed above (ops can type any name on a flash pass). */
const SPARE: VoucherBrand[] = [
  { band: '#1F4D3A', ink: '#FFFFFF', stripe: '#9BD47A', figure: '#1F4D3A' },
  { band: '#4A2A12', ink: '#FFFFFF', stripe: '#F0A04B', figure: '#4A2A12' },
  { band: '#23305E', ink: '#FFFFFF', stripe: '#7FB6FF', figure: '#23305E' },
  { band: '#5A1A4A', ink: '#FFFFFF', stripe: '#F28FC8', figure: '#5A1A4A' },
];

export function voucherBrand(sponsorName: string | undefined): VoucherBrand {
  const name = sponsorName?.trim() || ORGANIZER_FUNDER;
  const known = BRANDS[name];
  if (known) return known;
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return SPARE[h % SPARE.length];
}
