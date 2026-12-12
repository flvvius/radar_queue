import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type { RadarWorldState, VenueLiveState, QueueSeverity } from '@/engine/types';
import { NIBIRU_VENUES, VENUE_BY_ID, type VenueNode } from '@/engine/nibiru-venues';

/*
 * Nibiru / Costinești 3D Isometric Crowd Twin
 * Pricele Night / Paper editorial signature: hairline strokes, flat editorial
 * tones, tabular numerals — no gradient blobs, no bloom, no decorative glow.
 */

/* ---------------------------------------------------------------- geometry */

const SCALE = 0.09; // meters -> world units
const MAP_MIN_X = 20;
const MAP_MIN_Z = 60;
const TERRAIN_W = 42 * SCALE;
const TERRAIN_D = 50 * SCALE;
const TERRAIN_CX = (MAP_MIN_X + 21) * SCALE;
const TERRAIN_CZ = (MAP_MIN_Z + 25) * SCALE;
const SAND_X = 32 * SCALE; // east edge of sand shelf

const WALKWAY_PATHS: [number, number][][] = [
  // Bar Nord -> promenade -> Sunset Bar (the 170m signature route)
  [
    [144, 204],
    [212, 236],
    [236, 276],
    [292, 312],
  ],
  // Promenade branch -> Beer Garden
  [
    [236, 276],
    [218, 318],
    [178, 356],
  ],
  // Promenade branch -> The Motans Karaoke Bar
  [
    [218, 318],
    [228, 362],
    [234, 392],
  ],
  // Arena gate -> Bar Nord
  [
    [118, 170],
    [130, 190],
    [144, 204],
  ],
  // Center Stage -> beach walkway -> Sunset Bar
  [
    [268, 152],
    [278, 216],
    [280, 276],
    [292, 312],
  ],
];

function toWorld(xM: number, zM: number): [number, number, number] {
  return [(xM - MAP_MIN_X) * SCALE, 0, (zM - MAP_MIN_Z) * SCALE];
}

const WAIT_RAMP = {
  clear: new THREE.Color('#93C48E'),
  build: new THREE.Color('#E9B44C'),
  jam: new THREE.Color('#F2543A'),
  paused: new THREE.Color('#5E5A54'),
};

export function rampColorForWait(waitMin: number): THREE.Color {
  if (waitMin < 8) return WAIT_RAMP.clear;
  if (waitMin < 15) return WAIT_RAMP.build;
  return WAIT_RAMP.jam;
}

export function severityColor(state: VenueLiveState | null): string {
  if (!state) return 'var(--muted)';
  if (state.severity === 'paused' || state.severity === 'outage') return 'var(--muted)';
  if (state.severity === 'jam') return 'var(--jam)';
  if (state.severity === 'build') return 'var(--build)';
  return 'var(--clear)';
}

export function severityGlyph(state: VenueLiveState | null): string {
  if (!state) return '●';
  if (state.severity === 'paused' || state.severity === 'outage') return '✕';
  if (state.severity === 'jam') return '◆';
  if (state.severity === 'build') return '▲';
  return '●';
}

/* ------------------------------------------------------------ hazard slate */

function makeHazardTexture(): THREE.CanvasTexture | null {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#4A4640';
  ctx.fillRect(0, 0, 64, 64);
  ctx.strokeStyle = '#2A2620';
  ctx.lineWidth = 9;
  for (let i = -64; i < 128; i += 18) {
    ctx.beginPath();
    ctx.moveTo(i, 64);
    ctx.lineTo(i + 64, 0);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

/* -------------------------------------------------------------- sea shader */

const SEA_VERT = /* glsl */ `
  uniform float uTime;
  varying vec2 vUv;
  varying float vWave;
  void main() {
    vUv = uv;
    vec3 p = position;
    float w =
      sin(p.x * 2.4 + uTime * 1.4) * 0.055 +
      sin(p.y * 3.1 - uTime * 1.05) * 0.042 +
      sin((p.x + p.y) * 4.7 + uTime * 2.1) * 0.022;
    p.z += w;
    vWave = w;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
  }
`;

const SEA_FRAG = /* glsl */ `
  uniform vec3 uDeep;
  uniform vec3 uWaveC;
  uniform vec3 uFoam;
  uniform float uTime;
  varying vec2 vUv;
  varying float vWave;
  void main() {
    float foamBand = smoothstep(0.16, 0.0, vUv.x); // shoreline = west edge (x=0)
    float ripple =
      sin(vUv.y * 42.0 + uTime * 1.6) * 0.5 +
      sin(vUv.y * 31.0 - uTime * 1.1) * 0.5;
    vec3 col = mix(uDeep, uWaveC, clamp(vWave * 4.0 + 0.42, 0.0, 1.0));
    col = mix(col, uWaveC, clamp(ripple * 0.14 + 0.08, 0.0, 0.3));
    col = mix(col, uFoam, foamBand * 0.65);
    gl_FragColor = vec4(col, 1.0);
  }
`;

/* ------------------------------------------------------------------ routes */

interface FlowNode {
  id: string;
  pos: THREE.Vector3;
}

function buildFlowGraph(): Record<string, FlowNode> {
  const g: Record<string, FlowNode> = {};
  for (const v of NIBIRU_VENUES) {
    const [x, , z] = toWorld(v.x_m, v.z_m);
    g[v.id] = { id: v.id, pos: new THREE.Vector3(x, 0, z) };
  }
  return g;
}

/* quadratic bezier helpers (3D) */
function qbez(a: THREE.Vector3, c: THREE.Vector3, b: THREE.Vector3, t: number): THREE.Vector3 {
  const u = 1 - t;
  return new THREE.Vector3(
    u * u * a.x + 2 * u * t * c.x + t * t * b.x,
    u * u * a.y + 2 * u * t * c.y + t * t * b.y,
    u * u * a.z + 2 * u * t * c.z + t * t * b.z,
  );
}

interface StreamRoute {
  from: string;
  to: string;
  pts: THREE.Vector3[]; // dense polyline
  lengthM: number;
}

function polylineBetween(a: THREE.Vector3, b: THREE.Vector3, sag: number, steps: number): THREE.Vector3[] {
  const pts: THREE.Vector3[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const p = new THREE.Vector3().lerpVectors(a, b, t);
    // gentle lateral herding arc around the midpoint
    const mid = (i - steps / 2) / steps;
    p.y += Math.sin(mid * Math.PI) * sag;
    pts.push(p);
  }
  return pts;
}

function buildStreams(campaignActive: boolean, originId: string): StreamRoute[] {
  const g = buildFlowGraph();
  const routes: StreamRoute[] = [];
  const mk = (from: string, to: string, sag: number, steps = 26): StreamRoute => {
    const pts = polylineBetween(g[from].pos, g[to].pos, sag, steps);
    let len = 0;
    for (let i = 1; i < pts.length; i++) len += pts[i].distanceTo(pts[i - 1]);
    return { from, to, pts, lengthM: len };
  };

  if (campaignActive) {
    // crowd peels off in sage bezier streams toward all target bars
    routes.push(mk(originId, 'sunset-bar', 0.5));
    routes.push(mk(originId, 'beer-garden', 0.4));
    routes.push(mk(originId, 'motans-bar', 0.35));
  } else {
    routes.push(mk(originId, 'bar-nord', 0.15));
  }
  return routes;
}

/* --------------------------------------------------------- particle system */

const PARTICLE_COUNT = 1800;

interface ParticleRuntime {
  positions: Float32Array;
  colors: Float32Array;
  sizes: Float32Array;
  routeIdx: Float32Array; // stream route index (999 = ambient)
  prog: Float32Array;
  speed: Float32Array;
  lateral: Float32Array;
  live: Float32Array;
}

function initParticles(): ParticleRuntime {
  return {
    positions: new Float32Array(PARTICLE_COUNT * 3),
    colors: new Float32Array(PARTICLE_COUNT * 3),
    sizes: new Float32Array(PARTICLE_COUNT),
    routeIdx: new Float32Array(PARTICLE_COUNT).fill(999),
    prog: new Float32Array(PARTICLE_COUNT),
    speed: new Float32Array(PARTICLE_COUNT),
    lateral: new Float32Array(PARTICLE_COUNT),
    live: new Float32Array(PARTICLE_COUNT),
  };
}

const PARTICLE_VERT = /* glsl */ `
  attribute float aSize;
  attribute vec3 aColor;
  varying vec3 vColor;
  uniform float uPixelRatio;
  void main() {
    vColor = aColor;
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = aSize * uPixelRatio * (42.0 / -mv.z);
    gl_Position = projectionMatrix * mv;
  }
`;

const PARTICLE_FRAG = /* glsl */ `
  varying vec3 vColor;
  void main() {
    vec2 d = gl_PointCoord - vec2(0.5);
    if (dot(d, d) > 0.25) discard;
    gl_FragColor = vec4(vColor, 0.88);
  }
`;

/* ------------------------------------------------------------ 2D SVG twin */

interface SvgTwinProps {
  state: RadarWorldState | null;
  theme: 'night' | 'paper';
  presetLabel: string;
}

function svgXY(xM: number, zM: number): [number, number] {
  return [(xM - MAP_MIN_X) * 0.8 + 4, (zM - MAP_MIN_Z) * 0.8 + 8];
}

const SVG_W = 448;
const SVG_H = 572;

function OpsTwinSvg({ state, theme, presetLabel }: SvgTwinProps) {
  const colors = useMemo(() => {
    const paper = theme === 'paper';
    return {
      grid: paper ? '#E0D8C4' : '#26221C',
      terrain: paper ? '#EDE6D5' : '#1B1814',
      sand: paper ? '#E5DCC4' : '#211D15',
      seaDeep: paper ? '#D6E4E6' : '#12201F',
      seaWave: paper ? '#99B5B9' : '#1D3331',
      foam: paper ? '#BFD3D2' : '#2B4346',
      walkway: paper ? '#C9BFA5' : '#332C22',
      walkwayGlow: '#93C48E',
      rule: paper ? '#D5CCB8' : '#3A332A',
      muted: paper ? '#6F6556' : '#A1978A',
      ink: paper ? '#1A1613' : '#F6F1E6',
      crowd: paper ? '#6F6556' : '#8C8272',
      crowdActive: paper ? '#2B6D2E' : '#93C48E',
      halo: paper ? '#C4321C' : '#F2543A',
      slab: paper ? '#E2D9C2' : '#262119',
    };
  }, [theme]);

  const venueState = (id: string): VenueLiveState | null => state?.venues[id] ?? null;
  const campaignActive = state?.activeCampaign?.status === 'active';

  const [t, setT] = useState(0);
  useEffect(() => {
    let raf = 0;
    const loop = () => {
      setT((p) => p + 0.016);
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);

  // crowd dots: deterministic per-index parametric dots flowing arena -> bars
  const crowdDots = useMemo(() => {
    const dots: {
      x: number;
      y: number;
      active: boolean;
      phase: number;
    }[] = [];
    const origin = svgXY(100, 135);
    const targets = [
      { id: 'bar-nord', p: svgXY(144, 204), sag: 4 },
      { id: 'sunset-bar', p: svgXY(292, 312), sag: 10 },
      { id: 'beer-garden', p: svgXY(178, 356), sag: 8 },
      { id: 'motans-bar', p: svgXY(234, 392), sag: 7 },
    ];
    const total = 180;
    for (let i = 0; i < total; i++) {
      const ti = targets[i % targets.length];
      const isTargetBar = ti.id !== 'bar-nord';
      const active = campaignActive && isTargetBar;
      const prog = ((i * 0.618 + t * (active ? 0.11 : 0.085)) % 1.06) - 0.03;
      if (prog < 0 || prog > 1) continue;
      const mx = (origin[0] + ti.p[0]) / 2;
      const my = (origin[1] + ti.p[1]) / 2 + ti.sag;
      const u = 1 - prog;
      const x = u * u * origin[0] + 2 * u * prog * mx + prog * prog * ti.p[0];
      const y = u * u * origin[1] + 2 * u * prog * my + prog * prog * ti.p[1];
      dots.push({ x, y, active, phase: i * 0.37 });
    }
    return dots;
  }, [t, campaignActive]);

  const rallyEntries = state?.squads
    ? Object.values(state.squads).filter((s) => s.activeRally)
    : [];

  return (
    <div className="flex h-full w-full flex-col" style={{ background: 'var(--bg)' }}>
      <div className="flex items-center justify-between px-4 pt-3 pb-2" style={{ borderBottom: '1px solid var(--rule)' }}>
        <div>
          <div className="kicker">Ops Twin · 2D SVG</div>
          <div className="font-serif-display" style={{ fontSize: 17, color: 'var(--ink)' }}>
            Harta Isometrică · Costinești
          </div>
        </div>
        <div className="font-mono-tabular" style={{ fontSize: 10.5, color: 'var(--muted)' }}>
          {presetLabel}
        </div>
      </div>
      <div className="flex-1 overflow-auto">
        <svg
          viewBox={`0 0 ${SVG_W} ${SVG_H}`}
          style={{ width: '100%', height: 'auto', display: 'block' }}
          role="img"
          aria-label="Ops twin 2D isometric map"
        >
          {/* terrain */}
          <rect x={0} y={0} width={SVG_W} height={SVG_H} fill={colors.terrain} />
          {/* 10m hairline grid */}
          {Array.from({ length: 26 }, (_, i) => (
            <line key={`gx${i}`} x1={i * 16} y1={0} x2={i * 16} y2={SVG_H} stroke={colors.grid} strokeWidth={0.5} />
          ))}
          {Array.from({ length: 32 }, (_, i) => (
            <line key={`gy${i}`} x1={0} y1={i * 16} x2={SVG_W} y2={i * 16} stroke={colors.grid} strokeWidth={0.5} />
          ))}
          {/* sand shelf */}
          <rect x={262} y={0} width={SVG_W - 262} height={SVG_H} fill={colors.sand} />
          {/* sea */}
          <rect x={322} y={0} width={SVG_W - 322} height={SVG_H} fill={colors.seaDeep} />
          <path
            d={`M322 0 Q ${322 + 6} ${SVG_H * 0.25} 322 ${SVG_H * 0.5} Q ${322 - 5} ${SVG_H * 0.75} 322 ${SVG_H}`}
            fill="none"
            stroke={colors.foam}
            strokeWidth={1}
            opacity={0.8}
          />
          {[0.18, 0.42, 0.66, 0.9].map((f, i) => (
            <line
              key={`wv${i}`}
              x1={330 + (i % 2) * 6}
              y1={SVG_H * f}
              x2={SVG_W - 8}
              y2={SVG_H * f}
              stroke={colors.seaWave}
              strokeWidth={1}
              opacity={0.45 + 0.2 * Math.sin(t * 1.3 + i * 1.7)}
            />
          ))}
          <text x={336} y={26} fill={colors.muted} fontSize={8} fontFamily="var(--mono)" letterSpacing={1.4}>
            MAREA NEAGRĂ
          </text>

          {/* walkways */}
          {WALKWAY_PATHS.map((pts, i) => {
            const d = pts.map((p, j) => {
              const [x, y] = svgXY(p[0], p[1]);
              return `${j === 0 ? 'M' : 'L'}${x} ${y}`;
            }).join(' ');
            return (
              <path
                key={`wk${i}`}
                d={d}
                fill="none"
                stroke={campaignActive ? colors.walkwayGlow : colors.walkway}
                strokeWidth={3.4}
                opacity={campaignActive ? 0.5 : 0.85}
                strokeLinecap="round"
              />
            );
          })}

          {/* crowd dots */}
          {crowdDots.map((d, i) => (
            <circle
              key={`cd${i}`}
              cx={d.x}
              cy={d.y}
              r={1.7}
              fill={d.active ? colors.crowdActive : colors.crowd}
              opacity={0.85}
            />
          ))}

          {/* venues */}
          {NIBIRU_VENUES.map((v) => {
            const [x, y] = svgXY(v.x_m, v.z_m);
            const fw = v.footprint_m[0] * 0.8;
            const fd = v.footprint_m[1] * 0.8;
            const vs = venueState(v.id);
            const sev: QueueSeverity = vs?.severity ?? 'clear';
            const paused = sev === 'paused' || sev === 'outage';
            const wait = vs?.effectiveWaitMin ?? 0;
            const hFrac = Math.min(1, wait / 30);
            const barH = 4 + hFrac * 30;
            const barColor = paused ? colors.muted : sev === 'jam' ? 'var(--jam)' : sev === 'build' ? 'var(--build)' : 'var(--clear)';
            const showHalo = vs !== null && vs.waitVelocityPerMin > 0.4 && !paused;
            const haloR = 10 + ((t * 22 + v.idx * 20) % 40);
            const remaining = vs ? Math.max(0, v.capacityPersons - vs.queueLengthEst) : v.capacityPersons;

            return (
              <g key={v.id}>
                {showHalo && (
                  <circle cx={x} cy={y} r={haloR} fill="none" stroke={colors.halo} strokeWidth={1} opacity={Math.max(0, 0.5 - haloR / 80)} />
                )}
                <rect
                  x={x - fw / 2}
                  y={y - fd / 2}
                  width={fw}
                  height={fd}
                  fill={v.kind === 'stage' ? colors.slab : colors.slab}
                  stroke={colors.rule}
                  strokeWidth={1}
                  strokeDasharray={paused ? '3 2.4' : undefined}
                />
                {/* monolith bar */}
                <rect
                  x={x - fw / 2 + 2}
                  y={y + fd / 2 - barH}
                  width={fw - 4}
                  height={barH}
                  fill={barColor}
                  opacity={paused ? 0.5 : 0.92}
                />
                <text
                  x={x}
                  y={y - fd / 2 - 4}
                  textAnchor="middle"
                  fill={colors.ink}
                  fontSize={7.5}
                  fontFamily="var(--sans)"
                  fontWeight={600}
                >
                  {v.shortName}
                </text>
                <text
                  x={x}
                  y={y - fd / 2 - 12}
                  textAnchor="middle"
                  fill={barColor}
                  fontSize={9}
                  fontFamily="var(--mono)"
                  fontWeight={600}
                >
                  {sev === 'paused' ? '✕ PAUZĂ' : sev === 'outage' ? '✕ FAULT' : `${severityGlyph(vs)} ${Math.round(wait)} min`}
                </text>
                {v.targetEligible && (
                  <text
                    x={x}
                    y={y - fd / 2 - 20}
                    textAnchor="middle"
                    fill={colors.muted}
                    fontSize={7}
                    fontFamily="var(--mono)"
                  >
                    `{remaining}`
                  </text>
                )}
              </g>
            );
          })}

          {/* squad rally arcs */}
          {rallyEntries.map((sq, i) => {
            const rally = sq.activeRally;
            if (!rally) return null;
            const target = VENUE_BY_ID[rally.targetVenueId];
            if (!target) return null;
            const [tx, ty] = svgXY(target.x_m, target.z_m);
            const [ox, oy] = svgXY(100, 135);
            const mx = (ox + tx) / 2;
            const my = (oy + ty) / 2 - 44;
            const prog = (t * 0.35 + i * 0.3) % 1;
            const u = 1 - prog;
            const bx = u * u * ox + 2 * u * prog * mx + prog * prog * tx;
            const by = u * u * oy + 2 * u * prog * my + prog * prog * ty;
            return (
              <g key={sq.squadId}>
                <path d={`M${ox} ${oy} Q ${mx} ${my} ${tx} ${ty}`} fill="none" stroke="#93C48E" strokeWidth={1.6} opacity={0.7} />
                <circle cx={bx} cy={by} r={3} fill="#93C48E" opacity={0.95} />
                <text x={mx} y={my - 6} textAnchor="middle" fill="#93C48E" fontSize={7.5} fontFamily="var(--mono)">
                  RALLY {sq.members.length} PERS
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
}

/* --------------------------------------------------------------- 3D scene */

export interface NibiruCrowdTwin3DHandle {
  is2D: boolean;
}

interface Props {
  state: RadarWorldState | null;
  theme: 'night' | 'paper';
  preset: number; // 0 overview | 1 arena-bar-nord | 2 promenade-motans
  onPresetChange?: (n: number) => void;
  onAutoFallback?: (reason: 'low_fps' | 'webgl_error') => void;
}

const CAMERA_PRESETS: { pos: [number, number, number]; target: [number, number, number]; zoom: number }[] = [
  { pos: [172, 148, 172], target: [0, 0, 2], zoom: 1.0 }, // overview
  { pos: [22, 92, 44], target: [-8, 0, 2], zoom: 1.7 }, // arena -> bar nord
  { pos: [34, 72, 130], target: [14, 0, 28], zoom: 1.8 }, // promenade / motans
];

export function NibiruCrowdTwin3D({ state, theme, preset, onPresetChange, onAutoFallback }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const labelLayerRef = useRef<HTMLDivElement | null>(null);
  const [force2D, setForce2D] = useState(false);
  const [webglOk, setWebglOk] = useState(true);
  const presetRef = useRef(preset);
  presetRef.current = preset;

  const stateRef = useRef(state);
  stateRef.current = state;

  const themeRef = useRef(theme);
  themeRef.current = theme;

  const campaignWasActiveRef = useRef(false);

  const presetLabels = useMemo(
    () => ['1 · Privire de ansamblu', '2 · Arena → Bar Nord', '3 · Promenadă · Motans'],
    [],
  );

  useEffect(() => {
    const container = containerRef.current;
    const labelLayer = labelLayerRef.current;
    if (!container || !labelLayer) return;

    // WebGL capability probe before any renderer is constructed
    try {
      const probe = document.createElement('canvas');
      const gl = probe.getContext('webgl2') || probe.getContext('webgl');
      if (!gl) {
        setWebglOk(false);
        onAutoFallback?.('webgl_error');
        return;
      }
    } catch {
      setWebglOk(false);
      onAutoFallback?.('webgl_error');
      return;
    }

    let disposed = false;
    const scene = new THREE.Scene();
    const aspect = container.clientWidth / Math.max(1, container.clientHeight);
    const frustum = 17;
    const camera = new THREE.OrthographicCamera(
      -frustum * aspect, frustum * aspect, frustum, -frustum, 0.1, 800,
    );
    const p0 = CAMERA_PRESETS[0];
    camera.position.set(...p0.pos);
    camera.zoom = p0.zoom;
    camera.updateProjectionMatrix();

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    } catch {
      setWebglOk(false);
      onAutoFallback?.('webgl_error');
      return;
    }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    renderer.setSize(container.clientWidth, container.clientHeight);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(renderer.domElement);
    renderer.domElement.style.display = 'block';

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.09;
    controls.target.set(...p0.target);
    controls.minZoom = 0.6;
    controls.maxZoom = 4.0;
    controls.maxPolarAngle = Math.PI * 0.46;
    controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };

    // lights — flat editorial, no bloom
    const hemi = new THREE.HemisphereLight(0xfdf6e9, 0x0e0c0a, 0.85);
    const dir = new THREE.DirectionalLight(0xfff4de, 1.15);
    dir.position.set(40, 70, 22);
    scene.add(hemi, dir);

    /* ------------------------------------------------ terrain + sand + sea */

    const terrainMat = new THREE.MeshLambertMaterial({ color: new THREE.Color('#1B1814') });
    const terrain = new THREE.Mesh(new THREE.PlaneGeometry(TERRAIN_W, TERRAIN_D), terrainMat);
    terrain.rotation.x = -Math.PI / 2;
    terrain.position.set(TERRAIN_CX, 0, TERRAIN_CZ);
    scene.add(terrain);

    const sandMat = new THREE.MeshLambertMaterial({ color: new THREE.Color('#211D15') });
    const sand = new THREE.Mesh(new THREE.BoxGeometry(10 * SCALE, 0.14, TERRAIN_D), sandMat);
    sand.position.set(SAND_X + 5 * SCALE, 0.07, TERRAIN_CZ);
    scene.add(sand);

    const seaUniforms = {
      uTime: { value: 0 },
      uDeep: { value: new THREE.Color('#12201F') },
      uWaveC: { value: new THREE.Color('#1D3331') },
      uFoam: { value: new THREE.Color('#2B4346') },
    };
    const seaMat = new THREE.ShaderMaterial({
      vertexShader: SEA_VERT,
      fragmentShader: SEA_FRAG,
      uniforms: seaUniforms,
    });
    const sea = new THREE.Mesh(new THREE.PlaneGeometry(18 * SCALE, TERRAIN_D, 40, 60), seaMat);
    sea.rotation.x = -Math.PI / 2;
    sea.position.set(SAND_X + 10 * SCALE + 1.5, -0.05, TERRAIN_CZ);
    scene.add(sea);

    /* -------------------------------------------------------- hairline grid */

    const gridMat = new THREE.LineBasicMaterial({ color: new THREE.Color('#26221C'), transparent: true, opacity: 0.6 });
    const gridPts: number[] = [];
    for (let gx = 0; gx <= 42; gx += 10) {
      const [x] = toWorld(MAP_MIN_X + gx, 0);
      gridPts.push(x, 0.02, 0, x, 0.02, TERRAIN_D);
    }
    for (let gz = 0; gz <= 50; gz += 10) {
      const [, z] = toWorld(0, MAP_MIN_Z + gz);
      gridPts.push(0, 0.02, z, TERRAIN_W, 0.02, z);
    }
    const gridGeo = new THREE.BufferGeometry();
    gridGeo.setAttribute('position', new THREE.Float32BufferAttribute(gridPts, 3));
    const gridLines = new THREE.LineSegments(gridGeo, gridMat);
    gridLines.position.set(TERRAIN_CX - TERRAIN_W / 2 + TERRAIN_W / 2 - TERRAIN_W / 2, 0, 0);
    gridLines.position.x = TERRAIN_CX - TERRAIN_W / 2;
    gridLines.position.z = TERRAIN_CZ - TERRAIN_D / 2;
    scene.add(gridLines);

    /* ------------------------------------------------------------ walkways */

    const walkwayMat = new THREE.MeshBasicMaterial({ color: new THREE.Color('#332C22') });
    const walkwayGlowMat = new THREE.MeshBasicMaterial({ color: new THREE.Color('#93C48E'), transparent: true, opacity: 0.5 });
    const walkwayMeshes: THREE.Mesh[] = [];
    for (const pts of WALKWAY_PATHS) {
      const curve = new THREE.CatmullRomCurve3(
        pts.map(([x, z]) => {
          const [wx, , wz] = toWorld(x, z);
          return new THREE.Vector3(wx, 0.06, wz);
        }),
      );
      const geo = new THREE.TubeGeometry(curve, 24, 0.34, 8, false);
      const mesh = new THREE.Mesh(geo, walkwayMat);
      scene.add(mesh);
      walkwayMeshes.push(mesh);
    }

    /* --------------------------------------------------- venue monoliths */

    const chamferShape = new THREE.Shape();
    const cw = 1.1;
    chamferShape.moveTo(-cw, -cw * 0.55);
    chamferShape.lineTo(cw, -cw * 0.55);
    chamferShape.lineTo(cw * 1.1, 0);
    chamferShape.lineTo(cw, cw * 0.55);
    chamferShape.lineTo(-cw, cw * 0.55);
    chamferShape.lineTo(-cw * 1.1, 0);
    chamferShape.closePath();

    const chamferGeo = new THREE.ExtrudeGeometry(chamferShape, { depth: 1.0, bevelEnabled: false });
    chamferGeo.translate(0, 0, -0.5);

    const edgeGeo = new THREE.EdgesGeometry(chamferGeo, 12);

    interface VenueRig {
      node: VenueNode;
      group: THREE.Group;
      body: THREE.Mesh;
      edges: THREE.LineSegments;
      bodyMat: THREE.MeshLambertMaterial;
      edgeMat: THREE.LineBasicMaterial;
      currentH: number;
    }

    const rigs: VenueRig[] = [];
    const hazardTex = makeHazardTexture();
    const hazardMat = new THREE.MeshLambertMaterial({
      map: hazardTex ?? undefined,
      color: new THREE.Color('#6B655C'),
    });

    for (const v of NIBIRU_VENUES) {
      const [wx, , wz] = toWorld(v.x_m, v.z_m);
      const bodyMat = new THREE.MeshLambertMaterial({ color: rampColorForWait(0) });
      const edgeMat = new THREE.LineBasicMaterial({ color: new THREE.Color('#F6F1E6'), transparent: true, opacity: 0.35 });
      const group = new THREE.Group();
      const body = new THREE.Mesh(chamferGeo, bodyMat);
      const edges = new THREE.LineSegments(edgeGeo, edgeMat);
      group.add(body, edges);
      group.position.set(wx, 0, wz);
      scene.add(group);

      // terrain pad
      const pad = new THREE.Mesh(
        new THREE.BoxGeometry(v.footprint_m[0] * SCALE, 0.06, v.footprint_m[1] * SCALE),
        new THREE.MeshLambertMaterial({ color: new THREE.Color('#262119') }),
      );
      pad.position.set(wx, 0.03, wz);
      scene.add(pad);

      rigs.push({ node: v, group, body, edges, bodyMat, edgeMat, currentH: 0.4 });
    }

    /* ------------------------------------------------- velocity halos */

    const haloGeo = new THREE.RingGeometry(0.9, 1.0, 40);
    interface HaloRig { mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; venueId: string; phase: number }
    const halos: HaloRig[] = [];
    for (const v of NIBIRU_VENUES) {
      const mat = new THREE.MeshBasicMaterial({
        color: new THREE.Color('#F2543A'),
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(haloGeo, mat);
      mesh.rotation.x = -Math.PI / 2;
      const [hx, , hz] = toWorld(v.x_m, v.z_m);
      mesh.position.set(hx, 0.09, hz);
      scene.add(mesh);
      halos.push({ mesh, mat, venueId: v.id, phase: v.idx * 1.3 });
    }

    /* ------------------------------------------------- stage canopies */

    const canopyMat = new THREE.MeshLambertMaterial({ color: new THREE.Color('#231F1A') });
    const canopyEdgeMat = new THREE.LineBasicMaterial({ color: new THREE.Color('#F6F1E6'), transparent: true, opacity: 0.4 });
    for (const stageId of ['nibiru-arena', 'center-stage']) {
      const v = VENUE_BY_ID[stageId];
      if (!v) continue;
      const [wx, , wz] = toWorld(v.x_m, v.z_m);
      const w = v.footprint_m[0] * SCALE;
      const d = v.footprint_m[1] * SCALE;
      const deck = new THREE.Mesh(new THREE.BoxGeometry(w, 0.18, d), canopyMat);
      deck.position.set(wx, 1.7, wz);
      const deckEdges = new THREE.LineSegments(new THREE.EdgesGeometry(deck.geometry), canopyEdgeMat);
      deckEdges.position.copy(deck.position);
      scene.add(deck, deckEdges);
      // 4 corner posts
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const post = new THREE.Mesh(
            new THREE.CylinderGeometry(0.05, 0.05, 1.7, 6),
            canopyMat,
          );
          post.position.set(wx + sx * w * 0.42, 0.85, wz + sz * d * 0.42);
          scene.add(post);
        }
      }
    }

    /* ------------------------------------------------- crowd particles */

    const pRuntime = initParticles();
    const pGeo = new THREE.BufferGeometry();
    pGeo.setAttribute('position', new THREE.BufferAttribute(pRuntime.positions, 3));
    pGeo.setAttribute('aColor', new THREE.BufferAttribute(pRuntime.colors, 3));
    pGeo.setAttribute('aSize', new THREE.BufferAttribute(pRuntime.sizes, 1));
    const pMat = new THREE.ShaderMaterial({
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      uniforms: { uPixelRatio: { value: Math.min(window.devicePixelRatio, 1.5) } },
      transparent: true,
      depthWrite: false,
    });
    const points = new THREE.Points(pGeo, pMat);
    points.frustumCulled = false;
    scene.add(points);

    // ambient stage crowd rings (static slow swirl)
    const ambientCenters: { pos: THREE.Vector3; r: number }[] = [
      { pos: new THREE.Vector3(...toWorld(100, 135)), r: 2.6 },
      { pos: new THREE.Vector3(...toWorld(268, 128)), r: 1.9 },
    ];
    const AMBIENT_N = 220;

    /* ---------------------------------------------------- squad rally arcs */

    interface RallyArc { curve: THREE.QuadraticBezierCurve3; tube: THREE.Mesh; bead: THREE.Mesh; squadId: string }
    const rallyArcs: RallyArc[] = [];
    const rallyTubeMat = new THREE.MeshBasicMaterial({ color: new THREE.Color('#93C48E'), transparent: true, opacity: 0.65 });
    const beadMat = new THREE.MeshBasicMaterial({ color: new THREE.Color('#B8E0B0') });

    function rebuildRallyArcs(squads: RadarWorldState['squads']) {
      for (const arc of rallyArcs) {
        scene.remove(arc.tube);
        arc.tube.geometry.dispose();
        (arc.tube.material as THREE.Material).dispose();
        scene.remove(arc.bead);
      }
      rallyArcs.length = 0;
      for (const sq of Object.values(squads)) {
        const rally = sq.activeRally;
        if (!rally) continue;
        const target = VENUE_BY_ID[rally.targetVenueId];
        if (!target) continue;
        const origin = new THREE.Vector3(...toWorld(100, 135));
        const dest = new THREE.Vector3(...toWorld(target.x_m, target.z_m));
        const mid = origin.clone().lerp(dest, 0.5);
        mid.y += 3.2;
        const curve = new THREE.QuadraticBezierCurve3(origin, mid, dest);
        const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 32, 0.055, 6, false), rallyTubeMat.clone());
        const bead = new THREE.Mesh(new THREE.SphereGeometry(0.14, 10, 10), beadMat.clone());
        scene.add(tube, bead);
        rallyArcs.push({ curve, tube, bead, squadId: sq.squadId });
      }
    }

    /* ---------------------------------------------------------- DOM labels */

    const labelNodes = new Map<string, HTMLDivElement>();
    function ensureLabel(node: VenueNode): HTMLDivElement {
      let el = labelNodes.get(node.id);
      if (el) return el;
      el = document.createElement('div');
      el.style.cssText = [
        'position:absolute',
        'transform:translate(-50%,-100%)',
        'pointer-events:none',
        'white-space:nowrap',
        'background:var(--glass-bg)',
        'border:1px solid var(--glass-border)',
        'border-radius:8px',
        'padding:4px 8px',
        'backdrop-filter:blur(6px)',
        'font-family:var(--sans)',
        'font-size:10px',
        'line-height:1.35',
        'color:var(--ink)',
        'will-change:transform',
      ].join(';');
      el.innerHTML = `
        <div style="display:flex;align-items:center;gap:5px">
          <span data-glyph style="font-size:8px"></span>
          <span style="font-weight:600;letter-spacing:-0.01em">${node.shortName}</span>
          <span data-wait class="qr-opswait" style="font-family:var(--mono);font-variant-numeric:tabular-nums;font-weight:600"></span>
        </div>
        ${node.targetEligible ? '<div data-cap style="margin-top:2px;font-family:var(--mono);font-size:8.5px;color:var(--muted);letter-spacing:0.04em"></div>' : ''}
      `;
      labelLayer.appendChild(el);
      labelNodes.set(node.id, el);
      return el;
    }

    /* -------------------------------------------------------- theme sync */

    function applyTheme() {
      const paper = themeRef.current === 'paper';
      terrainMat.color.set(paper ? '#EDE6D5' : '#1B1814');
      sandMat.color.set(paper ? '#E5DCC4' : '#211D15');
      seaUniforms.uDeep.value.set(paper ? '#D6E4E6' : '#12201F');
      seaUniforms.uWaveC.value.set(paper ? '#99B5B9' : '#1D3331');
      seaUniforms.uFoam.value.set(paper ? '#BFD3D2' : '#2B4346');
      gridMat.color.set(paper ? '#D5CCB8' : '#26221C');
      walkwayMat.color.set(paper ? '#C9BFA5' : '#332C22');
      hemi.intensity = paper ? 1.05 : 0.85;
      hemi.groundColor.set(paper ? 0x9a9284 : 0x0e0c0a);
    }
    applyTheme();

    /* ------------------------------------------------------- streams state */

    let currentStreams = buildStreams(false, 'bar-nord');
    let currentRouteTargets: string[] = ['bar-nord'];

    function rebuildStreams(campaignActive: boolean) {
      const originId = 'bar-nord';
      currentStreams = buildStreams(campaignActive, originId);
      currentRouteTargets = currentStreams.map((r) => r.to);
    }

    /* ------------------------------------------------------- frame update */

    let frame = 0;
    let clock = performance.now();
    let fpsFrames = 0;
    let fpsWindowStart = clock;
    let lowFpsStrikes = 0;
    let raf = 0;
    const camPosTarget = new THREE.Vector3(...CAMERA_PRESETS[0].pos);
    const camTgtTarget = new THREE.Vector3(...CAMERA_PRESETS[0].target);
    let camZoomTarget = CAMERA_PRESETS[0].zoom;

    const projVec = new THREE.Vector3();

    function pickDeflectionTarget(exclude: string[]): string {
      const candidates = ['sunset-bar', 'beer-garden', 'motans-bar', 'bar-nord'].filter((id) => !exclude.includes(id));
      const s = stateRef.current;
      let best = candidates[0];
      let bestWait = Infinity;
      for (const id of candidates) {
        const v = s?.venues[id];
        const w = v ? v.effectiveWaitMin : 0;
        if (v && (v.severity === 'paused' || v.severity === 'outage')) continue;
        if (w < bestWait) {
          bestWait = w;
          best = id;
        }
      }
      return best;
    }

    function frameLoop(now: number) {
      if (disposed) return;
      raf = requestAnimationFrame(frameLoop);
      const dt = Math.min(0.05, (now - clock) / 1000);
      clock = now;
      frame++;

      // fps watchdog: sustained <20fps triggers automatic 2D fallback
      fpsFrames++;
      if (now - fpsWindowStart >= 1000) {
        const fps = (fpsFrames * 1000) / (now - fpsWindowStart);
        fpsFrames = 0;
        fpsWindowStart = now;
        if (fps < 20) {
          lowFpsStrikes++;
          if (lowFpsStrikes >= 3) {
            setForce2D(true);
            onAutoFallback?.('low_fps');
            cancelAnimationFrame(raf);
            return;
          }
        } else {
          lowFpsStrikes = 0;
        }
      }

      const tSec = now / 1000;
      seaUniforms.uTime.value = tSec;

      // camera preset lerp (instant feel: strong ease factor)
      const targetPreset = CAMERA_PRESETS[Math.max(0, Math.min(2, presetRef.current))];
      camPosTarget.set(...targetPreset.pos);
      camTgtTarget.set(...targetPreset.target);
      camZoomTarget = targetPreset.zoom;
      camera.position.lerp(camPosTarget, 0.06);
      controls.target.lerp(camTgtTarget, 0.06);
      camera.zoom += (camZoomTarget - camera.zoom) * 0.06;
      camera.updateProjectionMatrix();
      controls.update();

      // theme sync (cheap, every 30 frames)
      if (frame % 30 === 0) applyTheme();

      const s = stateRef.current;
      const campaignActive = s?.activeCampaign?.status === 'active' ?? false;
      if (campaignActive !== campaignWasActiveRef.current) {
        campaignWasActiveRef.current = campaignActive;
        rebuildStreams(campaignActive);
        // re-assign particle routes on stream topology change
        for (let i = 0; i < PARTICLE_COUNT; i++) {
          if (pRuntime.routeIdx[i] !== 999) {
            pRuntime.routeIdx[i] = i % currentStreams.length;
            pRuntime.prog[i] = Math.random();
          }
        }
      }

      // walkway glow sync
      const glowOn = campaignActive;
      for (const wm of walkwayMeshes) {
        wm.material = glowOn ? walkwayGlowMat : walkwayMat;
      }

      // monolith scaling + hazard states
      for (const rig of rigs) {
        const vs = s?.venues[rig.node.id] ?? null;
        const paused = vs?.severity === 'paused' || vs?.severity === 'outage';
        const wait = vs ? Math.max(0.4, vs.effectiveWaitMin) : 0.8;
        const targetH = paused ? 1.0 : 0.6 + Math.min(2.8, wait / 10);
        rig.currentH += (targetH - rig.currentH) * Math.min(1, dt * 3.4);
        const pulse = rig.node.kind === 'bar' && vs?.severity === 'jam'
          ? 1 + Math.sin(tSec * 2.4 + rig.node.idx) * 0.035
          : 1;
        rig.group.scale.set(1, rig.currentH * pulse, 1);

        if (paused) {
          if (rig.body.material !== hazardMat) rig.body.material = hazardMat;
          rig.edgeMat.color.set('#8A8175');
          rig.edgeMat.opacity = 0.55;
        } else {
          if (rig.body.material !== rig.bodyMat) rig.body.material = rig.bodyMat;
          const col = rampColorForWait(wait);
          rig.bodyMat.color.lerp(col, 0.1);
          const sev = vs?.severity ?? 'clear';
          rig.edgeMat.color.set(sev === 'jam' ? '#F2543A' : '#F6F1E6');
          rig.edgeMat.opacity = sev === 'jam' ? 0.85 : 0.35;
        }
      }

      // halos: expanding ground warning rings when dW/dt > 0.4
      for (const halo of halos) {
        const vs = s?.venues[halo.venueId] ?? null;
        const show = vs !== null && vs.waitVelocityPerMin > 0.4 && vs.severity !== 'paused' && vs.severity !== 'outage';
        if (show) {
          const cycle = ((tSec * 0.55 + halo.phase) % 1);
          const scale = 0.7 + cycle * 2.4;
          halo.mesh.scale.set(scale, scale, 1);
          halo.mat.opacity = 0.5 * (1 - cycle);
        } else {
          halo.mat.opacity = 0;
        }
      }

      // particles
      const posArr = pRuntime.positions;
      const colArr = pRuntime.colors;
      const sizeArr = pRuntime.sizes;
      const targetLen = currentStreams.length;
      const activeBarSet = new Set(
        s ? Object.values(s.venues).filter((v) => v.severity === 'paused' || v.severity === 'outage').map((v) => v.id) : [],
      );

      // ambient swirl particles
      let idx = 0;
      for (; idx < AMBIENT_N; idx++) {
        const center = ambientCenters[idx % 2];
        const ang = tSec * 0.24 + (idx / AMBIENT_N) * Math.PI * 2;
        const r = center.r * (0.82 + 0.18 * Math.sin(tSec * 0.7 + idx * 1.7));
        posArr[idx * 3] = center.pos.x + Math.cos(ang) * r;
        posArr[idx * 3 + 1] = 0.3 + 0.12 * Math.sin(tSec + idx);
        posArr[idx * 3 + 2] = center.pos.z + Math.sin(ang) * r;
        const isDim = themeRef.current === 'paper';
        colArr[idx * 3] = isDim ? 0.44 : 0.55;
        colArr[idx * 3 + 1] = isDim ? 0.4 : 0.51;
        colArr[idx * 3 + 2] = isDim ? 0.34 : 0.45;
        sizeArr[idx] = 1.4;
      }

      // stream particles
      for (; idx < PARTICLE_COUNT; idx++) {
        const local = idx - AMBIENT_N;
        const streamCount = PARTICLE_COUNT - AMBIENT_N;
        let routeIdx = pRuntime.routeIdx[idx];
        if (routeIdx === 999 || routeIdx >= targetLen) {
          routeIdx = local % Math.max(1, targetLen);
          pRuntime.routeIdx[idx] = routeIdx;
        }
        const route = currentStreams[Math.min(routeIdx, currentStreams.length - 1)];
        if (!route) continue;

        // deflection mid-walkway: paused target reroutes to best open bar
        let destPos = route.pts[route.pts.length - 1];
        let useRoute = route;
        if (activeBarSet.has(route.to)) {
          const altId = pickDeflectionTarget([route.to]);
          const alt = buildFlowGraph()[altId];
          if (alt) {
            useRoute = {
              from: route.from,
              to: altId,
              pts: polylineBetween(route.pts[Math.floor(route.pts.length / 2)], alt.pos, 0.5, 18),
              lengthM: route.lengthM,
            };
            destPos = alt.pos;
          }
        }

        let prog = pRuntime.prog[idx];
        prog += pRuntime.speed[idx] * dt;
        if (prog >= 1) {
          prog = 0;
          // on campaign activation, re-assign to a random stream
          pRuntime.routeIdx[idx] = Math.floor(Math.random() * Math.max(1, targetLen));
          pRuntime.lateral[idx] = (Math.random() - 0.5) * 1.4;
          pRuntime.speed[idx] = 0.09 + Math.random() * 0.1;
        }
        pRuntime.prog[idx] = prog;

        if (pRuntime.speed[idx] === 0) {
          pRuntime.speed[idx] = 0.09 + Math.random() * 0.1;
          pRuntime.lateral[idx] = (Math.random() - 0.5) * 1.4;
        }

        const fi = prog * (useRoute.pts.length - 1);
        const i0 = Math.floor(fi);
        const i1 = Math.min(useRoute.pts.length - 1, i0 + 1);
        const f = fi - i0;
        const a = useRoute.pts[i0];
        const b = useRoute.pts[i1];
        const px = a.x + (b.x - a.x) * f + pRuntime.lateral[idx] * 0.5;
        const py = 0.26 + Math.sin(tSec * 3 + idx) * 0.04;
        const pz = a.z + (b.z - a.z) * f + pRuntime.lateral[idx] * 0.35;
        posArr[idx * 3] = px;
        posArr[idx * 3 + 1] = py;
        posArr[idx * 3 + 2] = pz;

        // color: sage when campaign-active and peeling, warm gray ambient otherwise
        const active = campaignWasActiveRef.current && route.to !== 'bar-nord';
        const pausedDest = activeBarSet.has(route.to);
        if (pausedDest) {
          colArr[idx * 3] = 0.95;
          colArr[idx * 3 + 1] = 0.33;
          colArr[idx * 3 + 2] = 0.23;
        } else if (active) {
          colArr[idx * 3] = 0.58;
          colArr[idx * 3 + 1] = 0.77;
          colArr[idx * 3 + 2] = 0.56;
        } else {
          colArr[idx * 3] = themeRef.current === 'paper' ? 0.42 : 0.55;
          colArr[idx * 3 + 1] = themeRef.current === 'paper' ? 0.38 : 0.51;
          colArr[idx * 3 + 2] = themeRef.current === 'paper' ? 0.32 : 0.45;
        }
        sizeArr[idx] = pausedDest ? 2.1 : 1.8;
      }

      pGeo.attributes.position.needsUpdate = true;
      pGeo.attributes.aColor.needsUpdate = true;
      pGeo.attributes.aSize.needsUpdate = true;

      // rally arcs: bead glides along curve
      for (const arc of rallyArcs) {
        const bp = arc.curve.getPoint((tSec * 0.22 + arc.squadId.length * 0.13) % 1);
        arc.bead.position.copy(bp);
      }

      // project DOM labels
      const halfW = (camera.right - camera.left) / 2 / camera.zoom;
      for (const rig of rigs) {
        const el = ensureLabel(rig.node);
        const hTop = rig.currentH * 1.05 + 0.4;
        projVec.set(rig.group.position.x, hTop, rig.group.position.z);
        projVec.project(camera);
        const sx = (projVec.x * 0.5 + 0.5) * container.clientWidth;
        const sy = (-projVec.y * 0.5 + 0.5) * container.clientHeight;
        el.style.transform = `translate(-50%,-100%) translate(${sx}px, ${sy}px)`;
        el.style.display = projVec.z > 1 ? 'none' : 'block';

        const vs = s?.venues[rig.node.id] ?? null;
        const glyphEl = el.querySelector('[data-glyph]');
        const waitEl = el.querySelector('[data-wait]');
        const capEl = el.querySelector('[data-cap]');
        if (glyphEl) glyphEl.textContent = severityGlyph(vs);
        if (waitEl) {
          const sev = vs?.severity ?? 'clear';
          waitEl.textContent =
            sev === 'paused' ? 'PAUZĂ' :
            sev === 'outage' ? 'FAULT' :
            `${Math.round(vs?.effectiveWaitMin ?? 0)} min`;
          waitEl.style.color = severityColor(vs);
        }
        if (capEl) {
          const remaining = vs ? Math.max(0, rig.node.capacityPersons - vs.queueLengthEst) : rig.node.capacityPersons;
          capEl.textContent = `${remaining} locuri rămase`;
        }
      }

      renderer.render(scene, camera);
    }

    // initial particle seeding
    for (let i = AMBIENT_N; i < PARTICLE_COUNT; i++) {
      pRuntime.prog[i] = Math.random();
      pRuntime.speed[i] = 0.09 + Math.random() * 0.1;
      pRuntime.lateral[i] = (Math.random() - 0.5) * 1.4;
      pRuntime.routeIdx[i] = (i - AMBIENT_N) % 1;
    }
    rebuildStreams(false);
    rebuildRallyArcs(s ? s.squads : {});
    raf = requestAnimationFrame(frameLoop);

    /* --------------------------------------------------------- resize */

    const resize = () => {
      const w = container.clientWidth;
      const h = Math.max(1, container.clientHeight);
      const a = w / h;
      camera.left = -frustum * a;
      camera.right = frustum * a;
      camera.top = frustum;
      camera.bottom = -frustum;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
    };
    const ro = new ResizeObserver(resize);
    ro.observe(container);

    /* ------------------------------------------------- webgl loss guards */

    const onCtxLost = (e: Event) => {
      e.preventDefault();
      setForce2D(true);
      onAutoFallback?.('webgl_error');
    };
    const onCtxError = () => {
      setForce2D(true);
      onAutoFallback?.('webgl_error');
    };
    renderer.domElement.addEventListener('webglcontextlost', onCtxLost);
    renderer.domElement.addEventListener('webglerror', onCtxError);

    /* --------------------------------------------------------- cleanup */

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      ro.disconnect();
      renderer.domElement.removeEventListener('webglcontextlost', onCtxLost);
      renderer.domElement.removeEventListener('webglerror', onCtxError);
      controls.dispose();
      for (const rig of rigs) {
        rig.bodyMat.dispose();
        rig.edgeMat.dispose();
      }
      for (const halo of halos) halo.mat.dispose();
      for (const arc of rallyArcs) {
        arc.tube.geometry.dispose();
        (arc.tube.material as THREE.Material).dispose();
        arc.bead.geometry.dispose();
        (arc.bead.material as THREE.Material).dispose();
      }
      hazardMat.dispose();
      hazardTex?.dispose();
      chamferGeo.dispose();
      edgeGeo.dispose();
      haloGeo.dispose();
      pGeo.dispose();
      pMat.dispose();
      gridGeo.dispose();
      gridMat.dispose();
      terrain.geometry.dispose();
      terrainMat.dispose();
      sand.geometry.dispose();
      sandMat.dispose();
      sea.geometry.dispose();
      seaMat.dispose();
      for (const wm of walkwayMeshes) {
        wm.geometry.dispose();
      }
      walkwayMat.dispose();
      walkwayGlowMat.dispose();
      renderer.dispose();
      if (renderer.domElement.parentElement === container) {
        container.removeChild(renderer.domElement);
      }
      labelNodes.clear();
      if (labelLayer) labelLayer.innerHTML = '';
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // rally arcs need reactive rebuild when squads change structurally
  const rallySig = useMemo(
    () =>
      state?.squads
        ? Object.entries(state.squads)
            .map(([id, sq]) => `${id}:${sq.activeRally?.rallyId ?? '-'}`)
            .join('|')
        : '',
    [state?.squads],
  );

  const handlePreset = useCallback(
    (n: number) => {
      onPresetChange?.(n);
    },
    [onPresetChange],
  );

  if (!webglOk || force2D) {
    return (
      <div ref={containerRef} className="relative h-full w-full overflow-hidden">
        <OpsTwinSvg state={state} theme={theme} presetLabel={presetLabels[Math.max(0, Math.min(2, preset))]} />
        <div
          className="kicker pointer-events-none absolute bottom-2 left-3 z-10"
          style={{ color: 'var(--muted)' }}
        >
          Fallback automat 2D · performanță protejată
        </div>
      </div>
    );
  }

  return (
    <div className="relative h-full w-full overflow-hidden" style={{ background: 'var(--bg)' }}>
      <div ref={containerRef} className="absolute inset-0" />
      <div ref={labelLayerRef} className="pointer-events-none absolute inset-0 overflow-hidden" />
      <div
        className="kicker pointer-events-none absolute left-3 top-2.5 z-10"
        style={{ color: 'var(--muted)' }}
      >
        Crowd Twin · Nibiru / Costinești · izometric
      </div>
      <div className="absolute bottom-2.5 left-3 z-10 flex items-center gap-1.5">
        {presetLabels.map((label, i) => (
          <button
            key={label}
            type="button"
            onClick={() => handlePreset(i)}
            className="font-mono-tabular cursor-pointer rounded-md px-2 py-1 text-[10px]"
            style={{
              border: `1px solid ${preset === i ? 'var(--rule-strong)' : 'var(--rule)'}`,
              background: preset === i ? 'var(--raised-2)' : 'var(--glass-bg)',
              color: 'var(--ink)',
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {/* keep rally signature reactive for 3D scene */}
      <span data-rally-sig={rallySig} className="hidden" />
    </div>
  );
}

export default NibiruCrowdTwin3D;
