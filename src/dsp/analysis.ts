import { FFT } from './fft';

export function monoMix(L: Float32Array, R: Float32Array): Float32Array {
  const m = new Float32Array(L.length);
  for (let i = 0; i < m.length; i++) m[i] = 0.5 * (L[i] + R[i]);
  return m;
}

export interface Envelope {
  env: Float32Array;
  low: Float32Array; // onset strength of the low end only (kick drum territory)
  rate: number;
  offset: number;
}

/** Onset strength (spectral flux) with the slow-moving average removed. */
export function onsetEnvelope(mono: Float32Array, sr: number, hop = 256, size = 1024): Envelope {
  const n = Math.max(0, Math.floor((mono.length - size) / hop) + 1);
  const raw = new Float32Array(n);
  const low = new Float32Array(n);
  const lowBins = Math.max(2, Math.ceil((160 * size) / sr));
  const fft = new FFT(size);
  const win = new Float64Array(size);
  for (let i = 0; i < size; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  const prev = new Float32Array(size / 2);
  for (let t = 0; t < n; t++) {
    const s = t * hop;
    for (let i = 0; i < size; i++) {
      re[i] = mono[s + i] * win[i];
      im[i] = 0;
    }
    fft.transform(re, im);
    let flux = 0;
    let lf = 0;
    for (let k = 1; k < size / 2; k++) {
      const m = Math.log1p(Math.sqrt(re[k] * re[k] + im[k] * im[k]));
      const d = m - prev[k];
      if (d > 0) {
        flux += d;
        if (k <= lowBins) lf += d;
      }
      prev[k] = m;
    }
    raw[t] = t === 0 ? 0 : flux;
    low[t] = t === 0 ? 0 : lf;
  }
  const rate = sr / hop;
  const w = Math.max(1, Math.round(0.4 * rate));
  const pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + raw[i];
  const env = new Float32Array(n);
  let max = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - w);
    const b = Math.min(n, i + w + 1);
    const v = raw[i] - (pre[b] - pre[a]) / (b - a);
    env[i] = v > 0 ? v : 0;
    if (env[i] > max) max = env[i];
  }
  if (max > 0) for (let i = 0; i < n; i++) env[i] /= max;
  return { env, low, rate, offset: (size / 2 - hop / 2) / sr - 0.004 };
}

export function detectBpm(env: Float32Array, rate: number, lo = 70, hi = 180): number {
  const n = env.length;
  if (n < rate * 1.5) return 0;
  const cache = new Map<number, number>();
  const acf = (l: number): number => {
    if (l >= n - 8) return 0;
    let v = cache.get(l);
    if (v !== undefined) return v;
    let s = 0;
    for (let i = 0; i < n - l; i++) s += env[i] * env[i + l];
    v = s / (n - l);
    cache.set(l, v);
    return v;
  };
  const lmin = Math.max(2, Math.floor((rate * 60) / hi));
  const lmax = Math.ceil((rate * 60) / lo);
  let best = lmin;
  let bestScore = -1;
  for (let l = lmin; l <= lmax; l++) {
    const bpm = (60 * rate) / l;
    const z = Math.log2(bpm / 110) / 0.7;
    const prior = Math.exp(-0.5 * z * z);
    const sc = (acf(l) + 0.5 * acf(2 * l) + 0.25 * acf(4 * l)) * prior;
    if (sc > bestScore) {
      bestScore = sc;
      best = l;
    }
  }
  let lag = best;
  for (const m of [8, 4, 2, 1]) {
    if (m * best * 1.3 >= n) continue;
    const c = m * best;
    let pk = c;
    let pv = -1;
    for (let l = c - m; l <= c + m; l++) {
      const v = acf(l);
      if (v > pv) {
        pv = v;
        pk = l;
      }
    }
    const a = acf(pk - 1);
    const b = acf(pk + 1);
    const den = a - 2 * pv + b;
    const shift = den !== 0 ? (0.5 * (a - b)) / den : 0;
    lag = (pk + Math.max(-1, Math.min(1, shift))) / m;
    break;
  }
  let bpm = (60 * rate) / lag;
  if (Math.abs(bpm - Math.round(bpm)) < 0.15) bpm = Math.round(bpm);
  return Math.round(bpm * 10) / 10;
}

/** Where the beats and (a best guess at) the bar lines sit. */
export function beatPhase(e: Envelope, bpm: number): { beatOffset: number; barOffset: number } {
  const { env, low, rate, offset } = e;
  if (!bpm || env.length < 4) return { beatOffset: 0, barOffset: 0 };
  const P = (rate * 60) / bpm;
  const at = (x: number): number => {
    const i = Math.round(x);
    return i >= 0 && i < env.length ? env[i] : 0;
  };
  let bestPhi = 0;
  let bestV = -1;
  for (let phi = 0; phi < P; phi++) {
    let s = 0;
    for (let x = phi; x < env.length; x += P) s += at(x) + 0.5 * (at(x - 1) + at(x + 1));
    if (s > bestV) {
      bestV = s;
      bestPhi = phi;
    }
  }
  // bar lines: the beat of the bar where the low end hits hardest is most likely the one
  const lowAt = (x: number): number => {
    const i = Math.round(x);
    let m = 0;
    for (let j = i - 2; j <= i + 2; j++) if (j >= 0 && j < low.length && low[j] > m) m = low[j];
    return m;
  };
  let bestJ = 0;
  bestV = -1;
  for (let j = 0; j < 4; j++) {
    let s = 0;
    for (let x = bestPhi + j * P; x < env.length; x += 4 * P) s += lowAt(x);
    if (s > bestV) {
      bestV = s;
      bestJ = j;
    }
  }
  return { beatOffset: bestPhi / rate + offset, barOffset: (bestPhi + bestJ * P) / rate + offset };
}

export interface Onset {
  t: number; // seconds
  s: number; // strength 0..1
}

export function findOnsets(e: Envelope, minGap = 0.05, floor = 0.06): Onset[] {
  const { env, rate, offset } = e;
  const w = Math.max(1, Math.round(minGap * rate));
  const out: Onset[] = [];
  for (let i = 1; i < env.length - 1; i++) {
    const v = env[i];
    if (v < floor) continue;
    let peak = true;
    for (let j = Math.max(0, i - w); j <= Math.min(env.length - 1, i + w); j++) {
      if (env[j] > v || (env[j] === v && j < i)) {
        peak = false;
        break;
      }
    }
    if (peak) out.push({ t: Math.max(0, i / rate + offset), s: v });
  }
  return out;
}

const NOTE = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MIN = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

export function detectKey(mono: Float32Array, sr: number): string {
  const N = 16384;
  if (mono.length < N) return '';
  const fft = new FFT(N);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const k0 = Math.ceil((65 * N) / sr);
  const k1 = Math.floor((2000 * N) / sr);
  const pc = new Int8Array(k1 + 1);
  for (let k = k0; k <= k1; k++) {
    const midi = Math.round(69 + 12 * Math.log2((k * sr) / N / 440));
    pc[k] = ((midi % 12) + 12) % 12;
  }
  const frames = Math.min(160, Math.floor(mono.length / N));
  const stride = Math.floor((mono.length - N) / Math.max(1, frames - 1)) || 1;
  const chroma = new Float64Array(12);
  for (let f = 0; f < frames; f++) {
    const s = Math.min(mono.length - N, f * stride);
    for (let i = 0; i < N; i++) {
      re[i] = mono[s + i] * win[i];
      im[i] = 0;
    }
    fft.transform(re, im);
    for (let k = k0; k <= k1; k++) chroma[pc[k]] += Math.sqrt(re[k] * re[k] + im[k] * im[k]);
  }
  const corr = (profile: number[], root: number): number => {
    let mx = 0;
    let my = 0;
    for (let i = 0; i < 12; i++) {
      mx += chroma[(i + root) % 12];
      my += profile[i];
    }
    mx /= 12;
    my /= 12;
    let num = 0;
    let dx = 0;
    let dy = 0;
    for (let i = 0; i < 12; i++) {
      const a = chroma[(i + root) % 12] - mx;
      const b = profile[i] - my;
      num += a * b;
      dx += a * a;
      dy += b * b;
    }
    return num / (Math.sqrt(dx * dy) || 1);
  };
  let best = '';
  let bv = -2;
  for (let r = 0; r < 12; r++) {
    const a = corr(MAJ, r);
    if (a > bv) {
      bv = a;
      best = `${NOTE[r]} major`;
    }
    const b = corr(MIN, r);
    if (b > bv) {
      bv = b;
      best = `${NOTE[r]} minor`;
    }
  }
  return best;
}

export function transposeKey(key: string, semis: number): string {
  if (!key) return '';
  const [name, mode] = key.split(' ');
  const i = NOTE.indexOf(name);
  if (i < 0) return key;
  const j = (((i + Math.round(semis)) % 12) + 12) % 12;
  return `${NOTE[j]} ${mode}`;
}

/* ---------------- chords ---------------- */

export interface ChordSpan {
  t0: number;
  t1: number;
  root: number;
  minor: boolean;
  name: string;
}

/** One major or minor triad per half bar, or nothing where no chord is clear. */
export function detectChords(mono: Float32Array, sr: number, bpm: number, barOffset: number): ChordSpan[] {
  if (!bpm) return [];
  const N = 8192;
  const fft = new FFT(N);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const k0 = Math.ceil((60 * N) / sr);
  const k1 = Math.floor((2000 * N) / sr);
  const pc = new Int8Array(k1 + 1);
  for (let k = k0; k <= k1; k++) pc[k] = (((Math.round(69 + 12 * Math.log2((k * sr) / N / 440)) % 12) + 12) % 12);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const seg = (2 * 60) / bpm;
  const dur = mono.length / sr;
  let t = barOffset - Math.floor(barOffset / seg) * seg;
  const out: ChordSpan[] = [];
  const raw: (ChordSpan | null)[] = [];
  const starts: number[] = [];
  if (t > 0.05) starts.push(0);
  for (; t < dur; t += seg) starts.push(t);
  for (let s = 0; s < starts.length; s++) {
    const a = starts[s];
    const b = Math.min(dur, s + 1 < starts.length ? starts[s + 1] : dur);
    const chroma = new Float64Array(12);
    for (const frac of [0.2, 0.5, 0.8]) {
      const c = Math.round((a + (b - a) * frac) * sr) - N / 2;
      for (let i = 0; i < N; i++) {
        const j = c + i;
        re[i] = j >= 0 && j < mono.length ? mono[j] * win[i] : 0;
        im[i] = 0;
      }
      fft.transform(re, im);
      for (let k = k0; k <= k1; k++) chroma[pc[k]] += Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    }
    let norm = 0;
    for (let i = 0; i < 12; i++) norm += chroma[i] * chroma[i];
    norm = Math.sqrt(norm);
    if (norm < 1e-3) {
      raw.push(null);
      continue;
    }
    let best: ChordSpan | null = null;
    let bv = 0;
    for (let r = 0; r < 12; r++) {
      for (const minor of [false, true]) {
        const tones = [r, (r + (minor ? 3 : 4)) % 12, (r + 7) % 12];
        const v = (chroma[tones[0]] * 1 + chroma[tones[1]] * 0.85 + chroma[tones[2]] * 0.85) / (norm * Math.sqrt(1 + 0.85 * 0.85 * 2));
        if (v > bv) {
          bv = v;
          best = { t0: a, t1: b, root: r, minor, name: `${NOTE[r]}${minor ? 'm' : ''}` };
        }
      }
    }
    raw.push(bv > 0.62 ? best : null);
  }
  for (const c of raw) {
    if (!c) continue;
    const last = out[out.length - 1];
    if (last && last.name === c.name && Math.abs(last.t1 - c.t0) < 0.01) last.t1 = c.t1;
    else out.push({ ...c });
  }
  return out;
}

/* ---------------- note of a slice ---------------- */

export function noteName(midi: number): string {
  return `${NOTE[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`;
}

/** YIN pitch estimate in Hz, or 0 when the sound has no clear pitch. */
export function yinPitch(x: Float32Array, sr: number): number {
  const W = 2048;
  const tmax = Math.min(W >> 1, Math.floor(sr / 50));
  const tmin = Math.max(2, Math.floor(sr / 1500));
  if (x.length < W + tmax) return 0;
  const start = Math.max(0, Math.floor(x.length * 0.25 - W / 2));
  const d = new Float64Array(tmax + 1);
  let energy = 0;
  for (let j = 0; j < W; j++) energy += x[start + j] * x[start + j];
  if (energy / W < 1e-6) return 0;
  for (let tau = 1; tau <= tmax; tau++) {
    let s = 0;
    for (let j = 0; j < W - tmax; j++) {
      const v = x[start + j] - x[start + j + tau];
      s += v * v;
    }
    d[tau] = s;
  }
  let run = 0;
  const cm = new Float64Array(tmax + 1);
  cm[0] = 1;
  for (let tau = 1; tau <= tmax; tau++) {
    run += d[tau];
    cm[tau] = run > 0 ? (d[tau] * tau) / run : 1;
  }
  for (let tau = tmin; tau < tmax; tau++) {
    if (cm[tau] < 0.15) {
      while (tau + 1 < tmax && cm[tau + 1] < cm[tau]) tau++;
      const a = cm[tau - 1];
      const b = cm[tau];
      const c = cm[tau + 1];
      const den = a - 2 * b + c;
      const shift = den !== 0 ? (0.5 * (a - c)) / den : 0;
      return sr / (tau + shift);
    }
  }
  return 0;
}

/* ---------------- how far a sample has moved from its source ---------------- */

export interface Profile {
  shape: Float32Array[];
  chroma: Float64Array;
  onset: Float32Array;
}

export function profile(L: Float32Array, R: Float32Array, sr: number): Profile {
  const mono = monoMix(L, R);
  const N = 2048;
  const fft = new FFT(N);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const NB = 16;
  const band = new Int8Array(N / 2).fill(-1);
  const pc = new Int8Array(N / 2).fill(-1);
  for (let k = 1; k < N / 2; k++) {
    const f = (k * sr) / N;
    if (f >= 60 && f < 16000) band[k] = Math.floor((Math.log(f / 60) / Math.log(16000 / 60)) * NB);
    if (f >= 80 && f <= 4000) pc[k] = (((Math.round(69 + 12 * Math.log2(f / 440)) % 12) + 12) % 12);
  }
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const shape: Float32Array[] = [];
  const chroma = new Float64Array(12);
  const F = 32;
  for (let f = 0; f < F; f++) {
    const c = Math.round(((f + 0.5) / F) * mono.length) - N / 2;
    for (let i = 0; i < N; i++) {
      const j = c + i;
      re[i] = j >= 0 && j < mono.length ? mono[j] * win[i] : 0;
      im[i] = 0;
    }
    fft.transform(re, im);
    const e = new Float32Array(NB);
    for (let k = 1; k < N / 2; k++) {
      const pw = re[k] * re[k] + im[k] * im[k];
      if (band[k] >= 0) e[band[k]] += pw;
      if (pc[k] >= 0) chroma[pc[k]] += Math.sqrt(pw);
    }
    let mean = 0;
    let top = -Infinity;
    for (let b = 0; b < NB; b++) {
      e[b] = Math.log(e[b] + 1e-10);
      top = Math.max(top, e[b]);
    }
    // bands more than about 40 dB below the loudest one are treated as silence, so faint noise does not count
    for (let b = 0; b < NB; b++) {
      e[b] = Math.max(e[b], top - 9);
      mean += e[b] / NB;
    }
    for (let b = 0; b < NB; b++) e[b] -= mean;
    shape.push(e);
  }
  const env = onsetEnvelope(mono, sr).env;
  const onset = new Float32Array(64);
  for (let i = 0; i < 64; i++) {
    const a = Math.floor((i / 64) * env.length);
    const b = Math.max(a + 1, Math.floor(((i + 1) / 64) * env.length));
    for (let j = a; j < b && j < env.length; j++) onset[i] = Math.max(onset[i], env[j]);
  }
  return { shape, chroma, onset };
}

const cos = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let s = 0;
  let x = 0;
  let y = 0;
  for (let i = 0; i < a.length; i++) {
    s += a[i] * b[i];
    x += a[i] * a[i];
    y += b[i] * b[i];
  }
  return x > 0 && y > 0 ? s / Math.sqrt(x * y) : 0;
};
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export interface Meter {
  changed: number;
  timbre: number;
  harmony: number;
  rhythm: number;
}

/** 0 = identical to the source, 1 = nothing in common. */
export function compareProfiles(a: Profile, b: Profile): Meter {
  // tone: average difference between the spectral shapes, frame by frame, in log units
  let dsum = 0;
  let cnt = 0;
  for (let f = 0; f < a.shape.length; f++) {
    for (let k = 0; k < a.shape[f].length; k++) {
      dsum += Math.abs(a.shape[f][k] - b.shape[f][k]);
      cnt++;
    }
  }
  const t = 1 - dsum / Math.max(1, cnt) / 3.5;
  const h = cos(a.chroma, b.chroma);
  const mean = (v: Float32Array) => v.reduce((s, x) => s + x, 0) / v.length;
  let r = 0;
  const ma = mean(a.onset);
  const mb = mean(b.onset);
  for (let lag = -2; lag <= 2; lag++) {
    let s = 0;
    let x = 0;
    let y = 0;
    for (let i = 0; i < 64; i++) {
      const j = i + lag;
      if (j < 0 || j >= 64) continue;
      const u = a.onset[i] - ma;
      const v = b.onset[j] - mb;
      s += u * v;
      x += u * u;
      y += v * v;
    }
    if (x > 0 && y > 0) r = Math.max(r, s / Math.sqrt(x * y));
  }
  const timbre = clamp01(t);
  const harmony = clamp01((h - 0.55) / 0.45);
  const rhythm = clamp01(r);
  return { changed: clamp01(1 - (0.45 * timbre + 0.3 * harmony + 0.25 * rhythm)), timbre: 1 - timbre, harmony: 1 - harmony, rhythm: 1 - rhythm };
}
