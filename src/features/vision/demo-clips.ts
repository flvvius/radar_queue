// Bundled demo footage for the camera counters. Real crowd clips with
// reuse licences (see public/vision/demo/CREDITS.md). They play locally
// through the same detector as the live camera; nothing is uploaded.
import type { Polygon } from './count-core';

export type DemoClip = {
  id: string;
  /** Short Romanian label for the button. */
  label: string;
  /** Path under public/, without the base URL. */
  file: string;
  /** Queue zone tuned for this clip (normalized 0..1). */
  zone: Polygon;
  /** Rough manual headcount of people visible in the clip, for comparison. */
  manualCount: string;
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

export const DEMO_CLIPS: readonly DemoClip[] = [
  {
    id: 'campclar-queue',
    label: 'Coadă la intrare',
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
    file: 'vision/demo/portsmouth-queue.mp4',
    zone: FULL_FRAME,
    manualCount: '40+',
    credit: 'Yanu ari (YouTube), via Wikimedia Commons',
    licence: 'CC BY 3.0',
    sourceUrl:
      'https://commons.wikimedia.org/wiki/File:Thousands_Of_Romanians_Queue_Around_The_Block_To_Vote_Presidential_Election_In_Portsmouth.webm',
  },
];

export function demoClipUrl(clip: DemoClip, base: string = import.meta.env?.BASE_URL ?? '/'): string {
  return `${base.endsWith('/') ? base : `${base}/`}${clip.file}`;
}

/** Visible label on every demo frame and status line. */
export const DEMO_FOOTAGE_LABEL = 'Filmare demo · nu e coadă reală';
