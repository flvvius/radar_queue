// Bundled demo footage for the camera counters. Real crowd clips with
// reuse licences (see public/vision/demo/CREDITS.md). They play locally
// through the same detector as the live camera; nothing is uploaded.
import type { Polygon } from './count-core';
import { FIXED_QUEUE_ACTION_LABEL, FIXED_QUEUE_CLIP, demoClipActionLabel } from './fixed-queue';

export type ManualReferencePoint = {
  /** Clip timestamp in seconds. */
  atSec: number;
  /** Approximate manual headcount inside the fixed queue polygon (occlusion noted). */
  inQueueApprox: string;
  /** Short note on passersby or crowd outside the polygon at this timestamp. */
  outsideSummary: string;
  /** Short Romanian note describing the frame at this timestamp. */
  note: string;
};

export type DemoClip = {
  id: string;
  /** Short Romanian label for the button. */
  label: string;
  /** Optional explicit button label (e.g. "Exemplu · cameră fixă"). */
  actionLabel?: string;
  /** Stationary camera with a fixed queue sub-zone vs. panning handheld clip. */
  cameraMode?: 'handheld' | 'fixed';
  /** Path under public/, without the base URL. */
  file: string;
  /** Queue zone tuned for this clip (normalized 0..1). */
  zone: Polygon;
  /** Rough manual headcount of people visible in the clip, for comparison. */
  manualCount: string;
  /** Timestamped approximate manual reference counts (stationary-camera clips). */
  referenceCounts?: readonly ManualReferencePoint[];
  /** Optional Romanian explanation of what the fixed polygon counts and excludes. */
  zoneNote?: string;
  credit: string;
  licence: string;
  sourceUrl: string;
};

// Handheld clips pan, so a fixed sub-zone would drift off the queue: count the whole frame.
const FULL_FRAME: Polygon = [
  { x: -0.01, y: -0.01 },
  { x: 1.01, y: -0.01 },
  { x: 1.01, y: 1.01 },
  { x: -0.01, y: 1.01 },
];

export const HANDHELD_DEMO_CLIPS: readonly DemoClip[] = [
  {
    id: 'campclar-queue',
    label: 'Coadă la intrare',
    cameraMode: 'handheld',
    file: 'vision/demo/campclar-queue.mp4',
    zone: FULL_FRAME,
    manualCount: '≈20',
    credit: 'Lluis tgn, Wikimedia Commons',
    licence: 'CC BY-SA 4.0',
    sourceUrl: 'https://commons.wikimedia.org/wiki/File:Voters_queue_in_Campclar,_Tarragona.webm',
  },
  {
    id: 'nawaka-food-line',
    label: 'Coadă la mâncare, tabără',
    cameraMode: 'handheld',
    file: 'vision/demo/nawaka-food-line.mp4',
    zone: FULL_FRAME,
    manualCount: '15–25',
    credit: 'Wvdp, Wikimedia Commons',
    licence: 'CC0 1.0',
    sourceUrl: 'https://commons.wikimedia.org/wiki/File:NaWaKa_2018_-_food_distubution_center_waiting_line.webm',
  },
  {
    id: 'portsmouth-queue',
    label: 'Mulțime densă',
    cameraMode: 'handheld',
    file: 'vision/demo/portsmouth-queue.mp4',
    zone: FULL_FRAME,
    manualCount: '40+',
    credit: 'Yanu ari (YouTube), via Wikimedia Commons',
    licence: 'CC BY 3.0',
    sourceUrl:
      'https://commons.wikimedia.org/wiki/File:Thousands_Of_Romanians_Queue_Around_The_Block_To_Vote_Presidential_Election_In_Portsmouth.webm',
  },
];

/** Existing handheld clips retained for full-frame consumers (e.g. Ops CameraPanel). */
export const DEMO_CLIPS: readonly DemoClip[] = HANDHELD_DEMO_CLIPS;

/** Staff counter clips: fixed-zone stationary-camera example (#49) plus the handheld clips. */
export const STAFF_DEMO_CLIPS: readonly DemoClip[] = [FIXED_QUEUE_CLIP, ...HANDHELD_DEMO_CLIPS];

export { FIXED_QUEUE_ACTION_LABEL, FIXED_QUEUE_CLIP, demoClipActionLabel };

export function demoClipUrl(clip: DemoClip, base: string = import.meta.env?.BASE_URL ?? '/'): string {
  return `${base.endsWith('/') ? base : `${base}/`}${clip.file}`;
}

/** Visible label on every demo frame and status line. */
export const DEMO_FOOTAGE_LABEL = 'Filmare demo · nu e coadă reală';
