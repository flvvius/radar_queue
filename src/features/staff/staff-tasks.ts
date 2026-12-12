import { NIBIRU_VENUES, VENUE_BY_ID } from '@/engine/nibiru-venues';
import type { VenueNode } from '@/engine/types';

// ─────────────────────────────────────────────────────────────────────────────
// Staff workspace: which places a staff session may work at, which tasks each
// place supports and which page /staff opens on. Pure, so the shell, tests and
// the URL all agree. Server checks (server/session.ts canStaffVenue) stay the
// authority; this only shapes navigation.
// ─────────────────────────────────────────────────────────────────────────────

export type StaffTask = 'scan' | 'queue' | 'activity';

export interface StaffTaskInfo {
  id: StaffTask;
  /** URL segment: /staff/<slug> */
  slug: string;
  label: string;
}

export const STAFF_TASKS: readonly StaffTaskInfo[] = [
  { id: 'scan', slug: 'scanare', label: 'Scanare' },
  { id: 'queue', slug: 'coada', label: 'Coadă' },
  { id: 'activity', slug: 'activitate', label: 'Activitate' },
];

export interface StaffVenue {
  id: string;
  label: string;
  kind: VenueNode['kind'];
  /** Sells at a counter, so fans bring vouchers / passes to redeem here. */
  vouchers: boolean;
  tasks: StaffTask[];
}

/** Places staff can work: every non-stage venue. A stage has no queue to count or counter to scan at. */
function toStaffVenue(v: VenueNode): StaffVenue {
  const vouchers = v.kind === 'bar' || v.kind === 'food';
  return {
    id: v.id,
    label: v.shortName || v.name,
    kind: v.kind,
    vouchers,
    tasks: vouchers ? ['scan', 'queue', 'activity'] : ['queue', 'activity'],
  };
}

export const STAFF_VENUES: readonly StaffVenue[] = NIBIRU_VENUES.filter((v) => v.kind !== 'stage').map(toStaffVenue);

/** Venues this session may work at. Demo, ops and '*' sessions see every place; no session sees none. */
export function staffVenuesFor(session: { venues: string[]; demo?: boolean; ops?: boolean } | null): StaffVenue[] {
  if (!session) return [];
  if (session.demo || session.ops || session.venues.includes('*')) return [...STAFF_VENUES];
  return STAFF_VENUES.filter((v) => session.venues.includes(v.id));
}

export function startTaskFor(venue: StaffVenue | undefined): StaffTask {
  return venue?.tasks[0] ?? 'queue';
}

/** A task the venue supports: the asked one, else the venue's starting page. */
export function taskForVenue(venue: StaffVenue | undefined, wanted: StaffTask | null): StaffTask {
  if (venue && wanted && venue.tasks.includes(wanted)) return wanted;
  return startTaskFor(venue);
}

export function taskFromPath(pathname: string): StaffTask | null {
  const seg = pathname.split('/').filter(Boolean)[1] ?? '';
  return STAFF_TASKS.find((t) => t.slug === seg)?.id ?? null;
}

export function venueFromSearch(search: string): string | null {
  try {
    return new URLSearchParams(search).get('loc');
  } catch {
    return null;
  }
}

export function staffPath(task: StaffTask, venueId: string): string {
  const slug = STAFF_TASKS.find((t) => t.id === task)?.slug ?? 'scanare';
  return `/staff/${slug}?loc=${encodeURIComponent(venueId)}`;
}

/** Word for the place in staff copy: "barul", "standul"… */
export function placeNoun(kind: VenueNode['kind'] | undefined): string {
  return kind === 'bar' ? 'barul' : kind === 'food' ? 'standul' : kind === 'water' ? 'punctul de apă' : kind === 'toilet' ? 'toaleta' : 'locul';
}

export function venueKindOf(id: string): VenueNode['kind'] | undefined {
  return VENUE_BY_ID[id]?.kind;
}
