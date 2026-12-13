import { FLASH_KINDS, type FlashKind } from '@/engine/flash-activations';
import { placeLabel } from '@/engine/place-label';
import type { FanText } from '@/lib/fan-prefs';

/** English for the client-side kind texts (FLASH_KINDS is Romanian only). */
export const FLASH_KIND_EN: Partial<Record<FlashKind, { label: string; perk: string; unit: [string, string]; claim: string }>> = {
  sampling: { label: 'Free tasting', perk: 'Free can of Red Bull', unit: ['can', 'cans'], claim: 'Get a free can' },
  dj: { label: 'Surprise DJ (retired)', perk: 'Offer withdrawn', unit: ['spot', 'spots'], claim: 'Unavailable' },
  merch: { label: 'Free merch', perk: 'Limited-edition T-shirt', unit: ['T-shirt', 'T-shirts'], claim: 'Get a free T-shirt' },
  photo: { label: 'Photo booth', perk: 'Free printed photo', unit: ['print', 'prints'], claim: 'Get a free print' },
  cola: { label: 'Free cola', perk: 'A free Coca-Cola', unit: ['cola', 'colas'], claim: 'Get a free cola' },
  water: { label: 'Free cold water', perk: 'Free bottle of cold water', unit: ['bottle', 'bottles'], claim: 'Get a free bottle' },
};

const KINDS = Object.entries(FLASH_KINDS) as Array<[FlashKind, (typeof FLASH_KINDS)[FlashKind]]>;

/** The server titles an activation «<kind label> · <place>»; English swaps both halves. Custom titles stay. */
export function flashTitle(titleRo: string, t: FanText): string {
  if (t.locale !== 'en') return titleRo;
  for (const [kind, spec] of KINDS) {
    const en = FLASH_KIND_EN[kind];
    if (en && titleRo.startsWith(`${spec.labelRo} · `)) return `${en.label} · ${placeLabel(titleRo.slice(spec.labelRo.length + 3), 'en')}`;
  }
  return titleRo;
}

/** The perk line in the fan's language when it is the kind's stock text. */
export function flashPerk(perkRo: string, t: FanText): string {
  if (t.locale !== 'en') return perkRo;
  for (const [kind, spec] of KINDS) if (spec.perkRo === perkRo) return FLASH_KIND_EN[kind]?.perk ?? perkRo;
  return perkRo;
}

/** English for the server's claim refusals (it sends `reason` plus Romanian `messageRo`). */
const CLAIM_ERROR_EN: Record<string, string> = {
  ENDED: 'The offer has ended.',
  SOLD_OUT: 'It ran out.',
  SIM_RESERVE: 'The rest is held for real phones.',
  WALK_TOO_LONG: 'It ends before you can get there, so we didn’t reserve something you can’t pick up.',
  BUDGET_EXHAUSTED: 'The offer’s budget has run out.',
  NOT_FOUND: 'This offer no longer exists.',
  NO_SESSION: 'Open the app again to reserve the offer.',
  STORE_UNAVAILABLE: 'The server could not save it. Try again.',
  ACTIVE_PASS: 'You already have an active voucher. Use it or let it expire, then you can take another.',
};

export function flashClaimError(d: { reason?: string; messageRo?: string }, t: FanText): string | undefined {
  if (t.locale === 'en') return (d.reason && CLAIM_ERROR_EN[d.reason]) || undefined;
  return d.messageRo;
}
