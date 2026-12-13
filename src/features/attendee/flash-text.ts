import { FLASH_KINDS, type FlashKind } from '@/engine/flash-activations';
import { placeLabel } from '@/engine/place-label';
import type { FanText } from '@/lib/fan-prefs';

/** English for the client-side kind texts (FLASH_KINDS is Romanian only). */
export const FLASH_KIND_EN: Partial<Record<FlashKind, { label: string; perk: string; unit: [string, string]; claim: string }>> = {
  sampling: { label: 'Free tasting', perk: 'Free can of Red Bull', unit: ['can', 'cans'], claim: 'Get a free can' },
  dj: { label: 'Surprise DJ (retired)', perk: 'Offer withdrawn', unit: ['spot', 'spots'], claim: 'Unavailable' },
  merch: { label: 'Free merch', perk: 'Limited-edition T-shirt', unit: ['T-shirt', 'T-shirts'], claim: 'Get a free T-shirt' },
  photo: { label: 'Photo booth', perk: 'Free printed photo', unit: ['print', 'prints'], claim: 'Get a free print' },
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
