import { FaceDetector, FilesetResolver } from '@mediapipe/tasks-vision';
import type { Sensitivity } from '../types/pipeline';
import type { NormalizedBox } from './webglBlurRenderer';

interface Track {
  cx: number;
  cy: number;
  w: number;
  h: number;
  vx: number;
  vy: number;
  missed: number;
  ts: number;
}

const PAD_X = 0.125;
const PAD_Y = 0.15;
const MAX_HOLD_FRAMES = 3;
const FAST_SPEED = 0.0075;
const RELAX_FRAMES = 8;

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const minConfidence = (s: Sensitivity) => (s === 'high' ? 0.18 : 0.3);

function uprightToCoded(
  ux: number, uy: number, rot: 0 | 90 | 180 | 270, flip: boolean,
): [number, number] {
  const fx = flip ? 1 - ux : ux;
  if (rot === 90) return [uy, 1 - fx];
  if (rot === 180) return [1 - fx, 1 - uy];
  if (rot === 270) return [1 - uy, fx];
  return [fx, uy];
}

function toCodedRect(
  ux0: number, uy0: number, ux1: number, uy1: number, rot: 0 | 90 | 180 | 270, flip: boolean,
) {
  let xmin = 1, ymin = 1, xmax = 0, ymax = 0;
  for (const [x, y] of [
    uprightToCoded(ux0, uy0, rot, flip),
    uprightToCoded(ux1, uy0, rot, flip),
    uprightToCoded(ux0, uy1, rot, flip),
    uprightToCoded(ux1, uy1, rot, flip),
  ]) {
    if (x < xmin) xmin = x;
    if (y < ymin) ymin = y;
    if (x > xmax) xmax = x;
    if (y > ymax) ymax = y;
  }
  return { cx: clamp01((xmin + xmax) * 0.5), cy: clamp01((ymin + ymax) * 0.5), w: Math.max(0.01, xmax - xmin), h: Math.max(0.01, ymax - ymin) };
}

const padBox = (cx: number, cy: number, w: number, h: number): NormalizedBox => ({
  xmin: clamp01(cx - w * (0.5 + PAD_X)),
  ymin: clamp01(cy - h * (0.5 + PAD_Y)),
  xmax: clamp01(cx + w * (0.5 + PAD_X)),
  ymax: clamp01(cy + h * (0.5 + PAD_Y)),
});

export class LocalFaceTracker {
  private detector: FaceDetector | null = null;
  private vision: Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>> | null = null;
  private modelPath = '';
  private delegate: 'GPU' | 'CPU' = 'GPU';
  private sensitivity: Sensitivity = 'standard';
  private mode: 'IMAGE' | 'VIDEO' = 'IMAGE';
  private tracks: Track[] = [];
  private monotonicMs = 0;
  private highAlert = false;
  private stableStreak = RELAX_FRAMES;

  private ensureGlobals(): void {
    const g = globalThis as Record<string, unknown>;
    if (typeof g.custom_dbg !== 'function') g.custom_dbg = (...a: unknown[]) => console.warn(...a);
    if (!g.import) {
      g.import = async (url: string) => {
        await import(/* @vite-ignore */ url);
        if (!g.ModuleFactory && g.__mpCachedModuleFactory) g.ModuleFactory = g.__mpCachedModuleFactory;
      };
    }
  }

  private async createDetector(delegate: 'GPU' | 'CPU', mode: 'IMAGE' | 'VIDEO', s: Sensitivity) {
    const g = globalThis as Record<string, unknown>;
    if (!g.ModuleFactory && g.__mpCachedModuleFactory) g.ModuleFactory = g.__mpCachedModuleFactory;
    return FaceDetector.createFromOptions(this.vision!, {
      baseOptions: { modelAssetPath: this.modelPath, delegate },
      runningMode: mode,
      minDetectionConfidence: minConfidence(s),
      minSuppressionThreshold: 0.3,
    });
  }

  public async init(s: Sensitivity, baseUrl: string, mode: 'IMAGE' | 'VIDEO'): Promise<'GPU' | 'CPU'> {
    this.ensureGlobals();
    const root = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    this.modelPath = `${root}models/blaze_face_short_range.tflite`;

    if (this.detector) {
      if (this.sensitivity !== s || this.mode !== mode) {
        this.sensitivity = s;
        this.mode = mode;
        await this.detector.setOptions({ runningMode: mode, minDetectionConfidence: minConfidence(s), minSuppressionThreshold: 0.3 });
      }
      return this.delegate;
    }

    this.vision = await FilesetResolver.forVisionTasks(`${root}wasm`);
    this.sensitivity = s;
    this.mode = mode;
    try {
      this.detector = await this.createDetector('GPU', mode, s);
      this.delegate = 'GPU';
    } catch {
      this.detector = await this.createDetector('CPU', mode, s);
      this.delegate = 'CPU';
    }
    return this.delegate;
  }

  public getDelegate(): 'GPU' | 'CPU' { return this.delegate; }

  public resetTracks(): void {
    this.tracks = [];
    this.monotonicMs = 0;
    this.highAlert = false;
    this.stableStreak = RELAX_FRAMES;
  }

  public getRecommendedStride(fps: number): number {
    return this.highAlert ? 1 : Math.max(2, Math.min(5, Math.round(fps / 12)));
  }

  private async runDetect(proxyImg: ImageData, tsUs?: number) {
    const exec = () => {
      if (this.mode === 'IMAGE') return this.detector!.detect(proxyImg);
      const ms = tsUs !== undefined ? Math.max(1, Math.round(tsUs / 1000)) : 1;
      this.monotonicMs = Math.max(this.monotonicMs + 1, ms);
      return this.detector!.detectForVideo(proxyImg, this.monotonicMs);
    };
    try {
      return exec();
    } catch (err) {
      if (this.delegate === 'GPU') {
        console.warn('GPU delegate failed, switching to CPU:', err);
        this.detector?.close();
        this.delegate = 'CPU';
        this.detector = await this.createDetector('CPU', this.mode, this.sensitivity);
        return exec();
      }
      throw err;
    }
  }

  public async detectSingleFrame(
    proxyImg: ImageData, pw: number, ph: number, rot: 0 | 90 | 180 | 270, flip: boolean,
  ): Promise<NormalizedBox[]> {
    const res = await this.runDetect(proxyImg);
    const boxes: NormalizedBox[] = [];
    for (const d of res.detections) {
      const bb = d.boundingBox;
      if (!bb) continue;
      const r = toCodedRect(bb.originX / pw, bb.originY / ph, (bb.originX + bb.width) / pw, (bb.originY + bb.height) / ph, rot, flip);
      boxes.push(padBox(r.cx, r.cy, r.w, r.h));
    }
    return boxes;
  }

  public async detectAndUpdate(
    proxyImg: ImageData, pw: number, ph: number, rot: 0 | 90 | 180 | 270, flip: boolean, tsSec: number, tsUs: number, fps: number,
  ): Promise<NormalizedBox[]> {
    const res = await this.runDetect(proxyImg, tsUs);
    const safeFps = Math.max(15, fps);
    const cands = res.detections.flatMap((d) => {
      const bb = d.boundingBox;
      return bb ? [toCodedRect(bb.originX / pw, bb.originY / ph, (bb.originX + bb.width) / pw, (bb.originY + bb.height) / ph, rot, flip)] : [];
    });

    const pairs: Array<{ ti: number; ci: number; dist: number }> = [];
    for (let ti = 0; ti < this.tracks.length; ti++) {
      const tr = this.tracks[ti];
      const dt = Math.max(0, Math.min(0.14, tsSec - tr.ts));
      const px = clamp01(tr.cx + tr.vx * dt);
      const py = clamp01(tr.cy + tr.vy * dt);
      const radius = Math.max(0.14, Math.hypot(tr.w, tr.h) * 1.4);
      for (let ci = 0; ci < cands.length; ci++) {
        const dist = Math.hypot(px - cands[ci].cx, py - cands[ci].cy);
        if (dist <= radius) pairs.push({ ti, ci, dist });
      }
    }
    pairs.sort((a, b) => a.dist - b.dist);

    const matchedT = new Set<number>(), matchedC = new Set<number>();
    let maxSpeed = 0, dropout = false;

    for (const { ti, ci } of pairs) {
      if (matchedT.has(ti) || matchedC.has(ci)) continue;
      matchedT.add(ti);
      matchedC.add(ci);
      const tr = this.tracks[ti], c = cands[ci];
      const dt = Math.max(1 / 120, tsSec - tr.ts);
      const ivx = (c.cx - tr.cx) / dt, ivy = (c.cy - tr.cy) / dt;
      const spd = Math.hypot(ivx, ivy) / safeFps;
      const pAlpha = 0.45 + 0.52 * Math.min(1, spd / 0.015);
      const vAlpha = 0.45 + 0.40 * Math.min(1, spd / 0.015);

      tr.cx = clamp01(tr.cx + (c.cx - tr.cx) * pAlpha);
      tr.cy = clamp01(tr.cy + (c.cy - tr.cy) * pAlpha);
      tr.w += (c.w - tr.w) * 0.6;
      tr.h += (c.h - tr.h) * 0.6;
      tr.vx = Math.max(-2.2, Math.min(2.2, tr.vx + (ivx - tr.vx) * vAlpha));
      tr.vy = Math.max(-2.2, Math.min(2.2, tr.vy + (ivy - tr.vy) * vAlpha));
      tr.missed = 0;
      tr.ts = tsSec;
      maxSpeed = Math.max(maxSpeed, Math.hypot(tr.vx, tr.vy) / safeFps);
    }

    const next: Track[] = [];
    for (let ti = 0; ti < this.tracks.length; ti++) {
      const tr = this.tracks[ti];
      if (!matchedT.has(ti)) {
        dropout = true;
        if (++tr.missed > MAX_HOLD_FRAMES) continue;
        tr.vx = 0;
        tr.vy = 0;
        tr.ts = tsSec;
      }
      next.push(tr);
    }
    for (let ci = 0; ci < cands.length; ci++) {
      if (!matchedC.has(ci)) next.push({ ...cands[ci], vx: 0, vy: 0, missed: 0, ts: tsSec });
    }
    this.tracks = next;

    if (dropout || maxSpeed >= FAST_SPEED) {
      this.highAlert = true;
      this.stableStreak = 0;
    } else if (this.highAlert && ++this.stableStreak >= RELAX_FRAMES) {
      this.highAlert = false;
    }

    return this.tracks.map((tr) => padBox(tr.cx, tr.cy, tr.w, tr.h));
  }

  public coastTracks(tsSec: number): NormalizedBox[] {
    this.tracks = this.tracks.filter((tr) => {
      if (tr.missed > 0) {
        if (++tr.missed > MAX_HOLD_FRAMES) return false;
        tr.vx = 0;
        tr.vy = 0;
      } else {
        const dt = Math.max(0, Math.min(0.11, tsSec - tr.ts));
        tr.cx = clamp01(tr.cx + tr.vx * dt);
        tr.cy = clamp01(tr.cy + tr.vy * dt);
      }
      tr.ts = tsSec;
      return true;
    });
    return this.tracks.map((tr) => padBox(tr.cx, tr.cy, tr.w, tr.h));
  }

  public close(): void {
    this.detector?.close();
    this.detector = null;
    this.resetTracks();
  }
}
