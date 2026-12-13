// Optional venue-side RTSP reader. See docs/fixed-camera.md.
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { build } from 'vite';
import { QueueCounter, VISION_DEFAULTS, countInZone, type Detection, type Polygon } from '../src/features/vision/count-core';
import { validateFixedQueuePolygon } from '../src/features/vision/fixed-queue';
import { STAFF_DEMO_CLIPS } from '../src/features/vision/demo-clips';

const require = createRequire(import.meta.url);
const args = process.argv.slice(2);
const check = args[0] === '--check';
const publish = !check && args.includes('--publish');
const clip = check && STAFF_DEMO_CLIPS.find(c => c.id === args[1]);
if (check && !clip) throw Error('Specify a bundled clip ID after --check.');
const config = clip ? { zone: clip.zone, dense: true } : JSON.parse(await readFile(args[0], 'utf8'));
const zone: Polygon = config.zone;
const venueId = config.venueId;
const sourceId = args[1];
const rtsp = process.env.CAMERA_RTSP;
const loginCode = process.env.CAMERA_CODE;
// Keep credentials out of the inherited environment of Chromium and FFmpeg.
delete process.env.CAMERA_CODE;
delete process.env.CAMERA_RTSP;
if (!check && (!rtsp || !/^rtsps?:\/\//i.test(rtsp) || !venueId || !/^cam-[a-z0-9-]+$/.test(sourceId) ||
    !Array.isArray(zone) || !validateFixedQueuePolygon(zone).valid)) {
  throw Error('Expected CAMERA_RTSP, a zone JSON file with venueId and a mapped camera ID.');
}

// Only this client has the login code. No camera URL, detections or frames in the API body.
let cookie = '';
async function post(path: string, payload: unknown) {
  const url = new URL(path, process.env.RADAR_ORIGIN);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) {
    throw Error('Use HTTPS for the Radar API.');
  }
  return fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4500),
    headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(payload),
  });
}
async function login() {
  if (!loginCode) throw Error('Missing CAMERA_CODE.');
  const response = await post('/api/session/login', { venueId, code: loginCode });
  cookie = response.headers.get('set-cookie')?.split(';')[0] ?? '';
  if (!response.ok || !cookie) throw Error('Camera login failed.');
}
if (publish) await login();

// Bundle the actual app worker in memory. All Chromium requests are intercepted
// locally, including model and WASM reads. No server, listener or user profile.
const bundle = await build({
  configFile: false, publicDir: false, logLevel: 'error',
  build: { write: false, lib: { entry: 'src/features/vision/detector.worker.ts', name: 'Detector', formats: ['iife'] } },
});
const built = Array.isArray(bundle) ? bundle[0] : bundle;
if (!('output' in built)) throw Error('Could not bundle the camera worker.');
const code = built.output[0].code;
const { chromium } = require('playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const origin = 'https://counter.invalid';
  const assets = new Map([
    ['/model', 'public/vision/efficientdet_lite0.tflite'],
    ['/loader.js', require.resolve('@mediapipe/tasks-vision/vision_wasm_internal.js')],
    ['/binary.wasm', require.resolve('@mediapipe/tasks-vision/vision_wasm_internal.wasm')],
  ]);
  await page.route('**/*', (route: any) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
    if (url.pathname === '/worker.js') return route.fulfill({ contentType: 'application/javascript', body: code });
    const path = assets.get(url.pathname);
    return path ? route.fulfill({ path }) : route.abort();
  });
  await page.goto(origin);
  await page.evaluate(`(async () => {
    const worker = new Worker('/worker.js');
    function request(message, transfer = []) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Detector timeout')), 30000);
        worker.onerror = e => reject(Error(e.message));
        worker.onmessage = ({ data }) => {
          clearTimeout(timer);
          data.type === 'error' ? reject(Error(data.message)) : resolve(data.detections);
        };
        worker.postMessage(message, transfer);
      });
    }
    await request({ type: 'init', modelUrl: '/model', wasm: { loader: '/loader.js', binary: '/binary.wasm' } });
    window.detect = async ({ jpeg, dense }) => {
      const bytes = Uint8Array.from(atob(jpeg), c => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      return request({ type: 'frame', bitmap, dense, t: performance.now() }, [bitmap]);
    };
  })()`);

  const counter = new QueueCounter({ sourceId, venueId });
  let calibratedAt = 0;
  const input = check ? null : createInterface({ input: process.stdin });
  input?.on('line', line => {
    const now = Date.now();
    if (line === 'stop') {
      counter.obstructed = true;
      console.log('Publishing stopped. Restart to calibrate again.');
    } else if (/^\d+$/.test(line) && Number(line) <= 400 && counter.lastSampleAt && now - counter.lastSampleAt < 3000 &&
        now - calibratedAt >= VISION_DEFAULTS.calibrationIntervalMs) {
      counter.calibrate(Number(line));
      calibratedAt = now;
      if (counter.stats.emptySceneFalsePositives) counter.obstructed = true;
      console.log('Calibration:', counter.quality(now));
    } else console.log('Enter 0–400 with a fresh sample, at least 10 seconds apart.');
  });
  if (!check) console.log(publish ? 'Publishing enabled after calibration.' : 'Local only.', 'Enter manual counts or stop.');
  const ffmpeg = spawn(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-nostdin', '-loglevel', 'quiet',
    ...(clip ? ['-i', 'public/' + clip.file, '-frames:v', '5'] : ['-rtsp_transport', 'tcp', '-i', rtsp!]),
    '-an', '-vf', clip ? 'fps=1,scale=640:-2' : 'fps=3,scale=960:-2',
    '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '3', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'ignore'] });
  const closed = new Promise<number | null>(resolve => {
    ffmpeg.on('error', () => resolve(-1));
    ffmpeg.on('close', resolve);
  });
  const detect = async (jpeg: string, dense: boolean) => {
    const boxes: Detection[] = await page.evaluate((args: { jpeg: string; dense: boolean }) => (window as any).detect(args), { jpeg, dense });
    return countInZone(boxes, zone);
  };
  let busy = false;
  let sentAt = 0;
  async function sample(jpeg: string) {
    const now = Date.now();
    if (check) {
      console.log('Demo only', clip && clip.id, 'standard', await detect(jpeg, false), 'dense', await detect(jpeg, true));
      return;
    }
    const count = await detect(jpeg, !!config.dense);
    if (counter.lastSampleAt && now - counter.lastSampleAt > 5000) counter.clearSamples();
    counter.addSample(count, now);
    if (now - sentAt < VISION_DEFAULTS.emitIntervalMs) return;
    sentAt = now;
    const obs = counter.maybeEmit(Date.now());
    if (!obs) return;
    console.log(venueId, obs.value, obs.quality);
    if (!publish || obs.quality !== 'good' || obs.value > 400 || Date.now() - now > 5000) return;
    try {
      const res = await post('/api/v1/observations/batch', { observations: [{ ...obs, kind: 'fixed_camera_count' }] });
      if (res.status === 401 || res.status === 403) await login();
      const item = (await res.json()).results?.[0];
      if (item?.status !== 'accepted') console.warn('Count not applied:', item?.reason ?? res.status);
    } catch {
      console.warn('Delivery failed. Will try the next fresh count.');
    }
  }

  // Drain the decoder even during inference or a slow POST. Never replay a backlog.
  let pending = Buffer.alloc(0);
  let active: Promise<void> | undefined;
  let failed = false;
  const watchdog = setInterval(() => {
    if (!check && Date.now() - (counter.lastSampleAt ?? started) > 30_000) ffmpeg.kill();
  }, 5000);
  const started = Date.now();
  try {
    for await (const chunk of ffmpeg.stdout) {
      pending = Buffer.concat([pending, chunk]);
      if (pending.length > 8_000_000) throw Error('Invalid video frame.');
      let end: number;
      while ((end = pending.indexOf('\xff\xd9', 0, 'latin1')) !== -1) {
        const frame = pending.subarray(0, end + 2);
        pending = pending.subarray(end + 2);
        if (busy) continue;
        busy = true;
        active = sample(frame.toString('base64')).catch(() => {
          failed = true;
          ffmpeg.kill();
        }).finally(() => { busy = false; });
        if (check) await active;
      }
    }
    await active;
    if (failed || await closed !== 0 || !check) throw Error('Camera stopped. Check decoder, feed and detector.');
  } finally {
    clearInterval(watchdog);
    input?.close();
    ffmpeg.kill();
  }
} finally {
  await browser.close();
}
