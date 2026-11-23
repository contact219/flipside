/** The sound of every effect block. Runs in the worker. */
import { SCALES } from '../blocks';
import type { Block, PMap } from '../blocks';
import type { Stereo } from '../state';
import type { Rng } from './rng';
import { fftOf, hann, hpss, istft, nextPow2, pvStretch, smear, stft, wrapPhase } from './spectral';
import type { Spec } from './spectral';
import { pitchTime, resample } from './stretch';

export interface Chord {
  t0: number;
  t1: number;
  root: number;
  minor: boolean;
}

export interface FxCtx {
  sr: number;
  bpm: number; // tempo of the audio arriving at this block
  loop: boolean;
  rng: Rng;
  key: { root: number; minor: boolean } | null; // song key, already moved by any pitch change before this block
  semis: number; // pitch change applied before this block
  chords: Chord[];
  regionStart: number;
  regionEnd: number;
  getSource: (name: string) => Stereo | null;
  drumLoop: Stereo | null;
  corpus: (name: string) => { st: Stereo; exclude: [number, number] | null; id: string } | null;
  aiUrl: string;
  warn: (msg: string) => void;
}

const num = (p: PMap, k: string) => p[k] as number;
const str = (p: PMap, k: string) => p[k] as string;

function rms(chs: Float32Array[]): number {
  let s = 0;
  let n = 0;
  for (const c of chs) {
    for (let i = 0; i < c.length; i += 3) s += c[i] * c[i];
    n += Math.ceil(c.length / 3);
  }
  return Math.sqrt(s / Math.max(1, n));
}
function matchLevel(out: Stereo, ref: Stereo) {
  const a = rms(out);
  const b = rms(ref);
  if (a < 1e-7 || b < 1e-7) return;
  const g = Math.min(8, b / a);
  for (const c of out) for (let i = 0; i < c.length; i++) c[i] *= g;
}
const monoOf = (st: Stereo) => {
  const m = new Float32Array(st[0].length);
  for (let i = 0; i < m.length; i++) m[i] = 0.5 * (st[0][i] + st[1][i]);
  return m;
};
function mixInto(dry: Stereo, wet: Stereo, mix: number): Stereo {
  if (mix >= 0.999) return wet;
  const n = Math.max(dry[0].length, wet[0].length);
  const out: Stereo = [new Float32Array(n), new Float32Array(n)];
  for (let c = 0; c < 2; c++) {
    for (let i = 0; i < n; i++) out[c][i] = (dry[c][i] ?? 0) * (1 - mix) + (wet[c][i] ?? 0) * mix;
  }
  return out;
}

/* ---------------- basics ---------------- */

function biquad(x: Float32Array, type: 'lp' | 'hp', f: number, q: number, sr: number): Float32Array {
  const w0 = (2 * Math.PI * Math.min(f, sr * 0.49)) / sr;
  const alpha = Math.sin(w0) / (2 * q);
  const cs = Math.cos(w0);
  const a0 = 1 + alpha;
  const b0 = (type === 'lp' ? (1 - cs) / 2 : (1 + cs) / 2) / a0;
  const b1 = (type === 'lp' ? 1 - cs : -(1 + cs)) / a0;
  const b2 = b0;
  const a1 = (-2 * cs) / a0;
  const a2 = (1 - alpha) / a0;
  const y = new Float32Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    const o = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = v;
    y2 = y1;
    y1 = o;
    y[i] = o;
  }
  return y;
}

function filter(x: Stereo, p: PMap, sr: number): Stereo {
  const hp = num(p, 'hp');
  const lp = num(p, 'lp');
  const q = 0.7071 * Math.pow(10, num(p, 'res') / 20);
  const passes = p.slope === '24' ? 2 : 1;
  return x.map((c) => {
    let y = c;
    for (let i = 0; i < passes; i++) {
      if (hp > 21) y = biquad(y, 'hp', hp, 0.7071, sr);
      if (lp < 19800) y = biquad(y, 'lp', lp, i === passes - 1 ? q : 0.7071, sr);
    }
    return y === c ? c.slice() : y;
  }) as Stereo;
}

function drive(x: Stereo, p: PMap): Stereo {
  const a = num(p, 'amount');
  const k = 1 + a * 24;
  const kind = str(p, 'kind');
  const norm = Math.tanh(k);
  return x.map((c) => {
    const y = new Float32Array(c.length);
    for (let i = 0; i < c.length; i++) {
      const v = c[i];
      if (kind === 'tape') y[i] = (v >= 0 ? Math.tanh(k * v) : Math.tanh(k * 0.7 * v) / 0.7) / norm;
      else if (kind === 'fold') y[i] = Math.sin(v * (1 + a * 7) * 1.57);
      else y[i] = Math.tanh(k * v) / norm;
    }
    return y;
  }) as Stereo;
}

function lofi(x: Stereo, p: PMap, sr: number, rng: Rng): Stereo {
  const crush = num(p, 'crush');
  const vinyl = num(p, 'vinyl');
  const n = x[0].length;
  const out = x.map((c) => c.slice()) as Stereo;
  if (crush > 0) {
    const hold = 1 + Math.floor(crush * crush * 11);
    const levels = Math.pow(2, 16 - crush * 10.5) / 2;
    for (const c of out) {
      let held = 0;
      for (let i = 0; i < n; i++) {
        if (i % hold === 0) held = Math.round(c[i] * levels) / levels;
        c[i] = held;
      }
    }
  }
  if (vinyl > 0) {
    const pops = Math.round((n / sr) * (2 + vinyl * 18));
    for (let k = 0; k < pops; k++) {
      const at = Math.floor(rng() * n);
      const amp = (rng() - 0.5) * 0.5 * vinyl * (rng() < 0.15 ? 2 : 0.6);
      const len = Math.round(sr * 0.002);
      for (let i = 0; i < len && at + i < n; i++) {
        const v = amp * Math.exp(-i / (len / 4));
        out[0][at + i] += v;
        out[1][at + i] += v * 0.8;
      }
    }
    let lpL = 0;
    let lpR = 0;
    for (let i = 0; i < n; i++) {
      lpL = 0.9 * lpL + 0.1 * (rng() * 2 - 1);
      lpR = 0.9 * lpR + 0.1 * (rng() * 2 - 1);
      out[0][i] += lpL * 0.02 * vinyl;
      out[1][i] += lpR * 0.02 * vinyl;
    }
  }
  return out;
}

function reverb(x: Stereo, p: PMap, sr: number, loop: boolean): Stereo {
  const amount = num(p, 'amount');
  const size = num(p, 'size');
  const tone = num(p, 'tone');
  const n = x[0].length;
  const tail = Math.round(sr * (1 + 2.5 * size));
  const total = n + tail;
  const scale = sr / 44100;
  const combs = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
  const alls = [556, 441, 341, 225];
  const fb = 0.7 + size * 0.28;
  const damp = 0.05 + (1 - tone) * 0.5;
  const wet: Float32Array[] = [];
  for (let c = 0; c < 2; c++) {
    const spread = c ? 23 : 0;
    const out = new Float32Array(total);
    const src = x[c];
    const cb = combs.map((l) => ({ buf: new Float32Array(Math.round((l + spread) * scale)), i: 0, f: 0 }));
    const ab = alls.map((l) => ({ buf: new Float32Array(Math.round((l + spread) * scale)), i: 0 }));
    for (let t = 0; t < total; t++) {
      const inp = (t < n ? src[t] : 0) * 0.015;
      let s = 0;
      for (const cm of cb) {
        const o = cm.buf[cm.i];
        cm.f = o * (1 - damp) + cm.f * damp;
        cm.buf[cm.i] = inp + cm.f * fb;
        if (++cm.i >= cm.buf.length) cm.i = 0;
        s += o;
      }
      for (const ap of ab) {
        const bo = ap.buf[ap.i];
        ap.buf[ap.i] = s + bo * 0.5;
        if (++ap.i >= ap.buf.length) ap.i = 0;
        s = bo - s;
      }
      out[t] = s;
    }
    wet.push(out);
  }
  const outLen = loop ? n : total;
  const dryG = 1 - amount * 0.35;
  const wetG = amount * 3;
  return [0, 1].map((c) => {
    const y = new Float32Array(outLen);
    for (let i = 0; i < n; i++) y[i] = x[c][i] * dryG;
    for (let i = 0; i < total; i++) y[loop ? i % n : i] += wet[c][i] * wetG;
    return y;
  }) as Stereo;
}

/* ---------------- speed curve ---------------- */

function speedCurve(x: Stereo, p: PMap, sr: number, rng: Rng): Stereo {
  const n = x[0].length;
  const r = new Float32Array(n);
  const shape = str(p, 'shape');
  const L = Math.max(1, Math.round(num(p, 'length') * n));
  if (shape === 'stop') {
    for (let i = 0; i < n; i++) r[i] = i < n - L ? 1 : Math.pow(1 - (i - (n - L)) / L, 1.5);
  } else if (shape === 'start') {
    for (let i = 0; i < n; i++) r[i] = i >= L ? 1 : Math.pow(i / L, 1.5);
  } else if (shape === 'wow') {
    const d = num(p, 'depth');
    const f = num(p, 'rate');
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      r[i] = Math.pow(2, (d / 12) * (Math.sin(2 * Math.PI * f * t) + 0.25 * Math.sin(2 * Math.PI * f * 6.3 * t)));
    }
  } else if (shape === 'warble') {
    const d = num(p, 'depth');
    const step = Math.max(1, Math.round(sr / num(p, 'rate')));
    const pts = Array.from({ length: Math.ceil(n / step) + 2 }, () => rng() * 2 - 1);
    for (let i = 0; i < n; i++) {
      const k = Math.floor(i / step);
      const f = (1 - Math.cos((Math.PI * (i - k * step)) / step)) / 2;
      r[i] = Math.pow(2, ((d * 2) / 12) * (pts[k] * (1 - f) + pts[k + 1] * f));
    }
  } else {
    const pts = (p.curve as number[]) ?? [];
    const m = pts.length;
    for (let i = 0; i < n; i++) {
      const pos = (i / Math.max(1, n - 1)) * (m - 1);
      const k = Math.min(m - 2, Math.floor(pos));
      const f = (1 - Math.cos(Math.PI * (pos - k))) / 2;
      r[i] = Math.pow(2, pts[k] * (1 - f) + pts[k + 1] * f);
    }
    if (p.fit) {
      let s = 0;
      for (let i = 0; i < n; i++) s += r[i];
      const g = (n - 1) / s;
      for (let i = 0; i < n; i++) r[i] *= g;
    }
  }
  return x.map((c) => {
    const y = new Float32Array(n);
    let pos = 0;
    for (let i = 0; i < n; i++) {
      if (pos >= n - 1) break;
      const i1 = Math.floor(pos);
      const f = pos - i1;
      const p0 = c[i1 > 0 ? i1 - 1 : 0];
      const p1 = c[i1];
      const p2 = c[Math.min(n - 1, i1 + 1)];
      const p3 = c[Math.min(n - 1, i1 + 2)];
      const c1 = 0.5 * (p2 - p0);
      const c2 = p0 - 2.5 * p1 + 2 * p2 - 0.5 * p3;
      const c3 = 0.5 * (p3 - p0) + 1.5 * (p1 - p2);
      y[i] = ((c3 * f + c2) * f + c1) * f + p1;
      pos += r[i];
    }
    return y;
  }) as Stereo;
}

/* ---------------- voice character (formants) ---------------- */

function formant(x: Stereo, p: PMap, sr: number): Stereo {
  const alpha = Math.pow(2, num(p, 'shift') / 12);
  const N = 2048;
  const hop = 512;
  const B = N / 2 + 1;
  const specs = x.map((c) => stft(c, N, hop));
  const fft = fftOf(N);
  const lifter = Math.max(12, Math.round(0.0012 * sr));
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const env = new Float64Array(B);
  for (let f = 0; f < specs[0].re.length; f++) {
    for (let k = 0; k < B; k++) {
      const m = Math.hypot(specs[0].re[f][k], specs[0].im[f][k]) + Math.hypot(specs[1].re[f][k], specs[1].im[f][k]);
      re[k] = Math.log(m + 1e-6);
      im[k] = 0;
      if (k > 0 && k < N / 2) {
        re[N - k] = re[k];
        im[N - k] = 0;
      }
    }
    fft.transform(re, im);
    for (let q = lifter; q <= N - lifter; q++) {
      re[q] = 0;
      im[q] = 0;
    }
    fft.transform(re, im, true);
    for (let k = 0; k < B; k++) env[k] = re[k];
    for (let k = 1; k < B; k++) {
      const src = k / alpha;
      const i0 = Math.floor(src);
      let target: number;
      if (i0 >= B - 1) target = env[B - 1] - 6;
      else target = env[i0] * (1 - (src - i0)) + env[i0 + 1] * (src - i0);
      const g = Math.min(30, Math.max(0.03, Math.exp(target - env[k])));
      for (const s of specs) {
        s.re[f][k] *= g;
        s.im[f][k] *= g;
      }
    }
  }
  return specs.map((s) => istft(s)) as Stereo;
}

/* ---------------- snap to scale ---------------- */

function scaleSnap(x: Stereo, p: PMap, ctx: FxCtx): Stereo {
  const { sr } = ctx;
  const strength = num(p, 'strength');
  const harmony = str(p, 'harmony');
  const scaleName = str(p, 'scale');
  const key = ctx.key ?? { root: 9, minor: true };
  const root = p.root === 'song' || p.root === undefined ? key.root : Number(p.root);
  const steps = scaleName === 'song' || scaleName === 'chords' ? SCALES[key.minor ? 'minor' : 'major'] : SCALES[scaleName] ?? SCALES.major;
  const keyPcs = steps.map((s) => (s + root) % 12).sort((a, b) => a - b);
  const N = 4096;
  const hop = 1024;
  const B = N / 2 + 1;
  const n = x[0].length;
  const dur = n / sr;
  const shift = Math.round(ctx.semis);
  const pcsAt = (t: number): number[] => {
    if (scaleName !== 'chords' || !ctx.chords.length) return keyPcs;
    const songT = ctx.regionStart + (t / dur) * (ctx.regionEnd - ctx.regionStart);
    const ch = ctx.chords.find((c) => songT >= c.t0 && songT < c.t1);
    if (!ch) return keyPcs;
    const r = (((ch.root + shift) % 12) + 12) % 12;
    return [r, (r + (ch.minor ? 3 : 4)) % 12, (r + 7) % 12].sort((a, b) => a - b);
  };

  return x.map((chan) => {
    const sp = stft(chan, N, hop);
    const prevPh = new Float64Array(B);
    const outPh = new Float64Array(B);
    const outMag = new Float64Array(B);
    const outFreq = new Float64Array(B);
    const outW = new Float64Array(B);
    const binHz = sr / N;
    for (let f = 0; f < sp.re.length; f++) {
      const fr = sp.re[f];
      const fi = sp.im[f];
      const pcs = pcsAt((f * hop) / sr);
      const isAllowed = new Uint8Array(12);
      for (const c of pcs) isAllowed[c] = 1;
      outMag.fill(0);
      outW.fill(0);
      let peak = 0;
      for (let k = 0; k < B; k++) peak = Math.max(peak, Math.hypot(fr[k], fi[k]));
      const floor = peak * 1e-4;
      const add = (k: number, mag: number, fHz: number, g: number) => {
        const j = Math.round((k * g) / fHz);
        if (j < 1 || j >= B) return;
        outMag[j] += mag;
        if (mag > outW[j]) {
          outW[j] = mag;
          outFreq[j] = g;
        }
      };
      for (let k = 0; k < B; k++) {
        const mag = Math.hypot(fr[k], fi[k]);
        const ph = Math.atan2(fi[k], fr[k]);
        const expected = (2 * Math.PI * k * hop) / N;
        const dev = wrapPhase(ph - prevPh[k] - expected);
        prevPh[k] = ph;
        if (mag < floor || k === 0) continue;
        const fHz = (k + (dev * N) / (2 * Math.PI * hop)) * binHz;
        if (fHz < 55 || fHz > sr * 0.42) {
          add(k, mag, Math.max(fHz, binHz), Math.max(fHz, binHz));
          continue;
        }
        const midi = 69 + 12 * Math.log2(fHz / 440);
        let best = Math.round(midi);
        let bd = 99;
        for (let c = Math.floor(midi) - 6; c <= Math.ceil(midi) + 6; c++) {
          if (!isAllowed[((c % 12) + 12) % 12]) continue;
          const d = Math.abs(c - midi);
          if (d < bd) {
            bd = d;
            best = c;
          }
        }
        const tm = midi + (best - midi) * strength;
        const g = 440 * Math.pow(2, (tm - 69) / 12);
        add(k, mag, fHz, g);
        if (harmony === 'up') add(k, mag * 0.5, fHz, g * 2);
        else if (harmony === 'down') add(k, mag * 0.6, fHz, g / 2);
        else if (harmony === 'triad') {
          const pc = ((best % 12) + 12) % 12;
          const idx = pcs.indexOf(pc);
          if (idx >= 0) {
            for (const deg of [2, 4]) {
              const next = pcs[(idx + deg) % pcs.length];
              let up = (next - pc + 12) % 12;
              if (deg >= pcs.length) up += 12;
              if (up === 0) up = 12;
              add(k, mag * 0.45, fHz, g * Math.pow(2, up / 12));
            }
          }
        }
      }
      for (let j = 0; j < B; j++) {
        const fq = outMag[j] > 0 ? outFreq[j] : j * binHz;
        outPh[j] += (2 * Math.PI * fq * hop) / sr;
        outPh[j] = wrapPhase(outPh[j]);
        fr[j] = outMag[j] * Math.cos(outPh[j]);
        fi[j] = outMag[j] * Math.sin(outPh[j]);
      }
    }
    return istft(sp);
  }) as Stereo;
}

/* ---------------- tone and hits ---------------- */

function toneHits(x: Stereo, p: PMap, rng: Rng): Stereo {
  const { tone, hit } = hpss(x);
  const blur = num(p, 'blur');
  if (blur > 0) {
    for (const s of tone) {
      for (let f = 0; f < s.re.length; f++) {
        for (let k = 0; k < s.re[f].length; k++) {
          const a = (rng() - 0.5) * 2 * Math.PI * blur;
          const c = Math.cos(a);
          const sn = Math.sin(a);
          const r = s.re[f][k];
          const i = s.im[f][k];
          s.re[f][k] = r * c - i * sn;
          s.im[f][k] = r * sn + i * c;
        }
      }
    }
  }
  let t = tone.map((s) => istft(s)) as Stereo;
  const h = hit.map((s) => istft(s)) as Stereo;
  const semis = num(p, 'pitch');
  const n = x[0].length;
  if (semis !== 0) {
    const ratio = Math.pow(2, semis / 12);
    t = pvStretch(t, ratio).map((c) => {
      const y = resample(c, ratio);
      const z = new Float32Array(n);
      z.set(y.subarray(0, n));
      return z;
    }) as Stereo;
  }
  const tl = num(p, 'tone');
  const hl = num(p, 'hits');
  return [0, 1].map((c) => {
    const y = new Float32Array(n);
    for (let i = 0; i < n; i++) y[i] = t[c][i] * tl + h[c][i] * hl;
    return y;
  }) as Stereo;
}

/* ---------------- freeze and smear ---------------- */

function follower(x: Float32Array, sr: number, release: number): Float32Array {
  const out = new Float32Array(x.length);
  const a = Math.exp(-1 / (sr * 0.001));
  const r = Math.exp(-1 / (sr * release));
  let e = 0;
  let max = 1e-9;
  for (let i = 0; i < x.length; i++) {
    const v = Math.abs(x[i]);
    e = v > e ? a * e + (1 - a) * v : r * e + (1 - r) * v;
    out[i] = e;
    if (e > max) max = e;
  }
  for (let i = 0; i < x.length; i++) out[i] = Math.min(1, (out[i] / max) * 1.6);
  return out;
}

function gateEnv(kind: string, n: number, ctx: FxCtx, dry: Stereo): Float32Array | null {
  const { sr } = ctx;
  if (kind === '8' || kind === '16') {
    const step = ((60 / ctx.bpm) * sr) / (kind === '8' ? 2 : 4);
    const ramp = sr * 0.004;
    const g = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const ph = i % step;
      const on = step * 0.55;
      g[i] = ph < ramp ? ph / ramp : ph < on ? 1 : ph < on + ramp ? 1 - (ph - on) / ramp : 0;
    }
    return g;
  }
  if (kind === 'drums') {
    if (!ctx.drumLoop) {
      ctx.warn('Freeze and smear: load a drum loop to gate with it.');
      return null;
    }
    const env = follower(monoOf(ctx.drumLoop), sr, 0.09);
    const g = new Float32Array(n);
    for (let i = 0; i < n; i++) g[i] = env[i % env.length];
    return g;
  }
  if (kind === 'self') return follower(monoOf(dry), sr, 0.06);
  return null;
}

function freeze(x: Stereo, p: PMap, ctx: FxCtx): Stereo {
  const n = x[0].length;
  const from = Math.floor(num(p, 'pos') * (n - 1));
  const wet = smear(x, ctx.sr, p.mode === 'freeze' ? Infinity : num(p, 'stretch'), from, n, ctx.rng) as Stereo;
  matchLevel(wet, x);
  const g = gateEnv(str(p, 'gate'), n, ctx, x);
  if (g) {
    const d = num(p, 'depth');
    for (const c of wet) for (let i = 0; i < n; i++) c[i] *= 1 - d + d * g[i];
  }
  return mixInto(x, wet, num(p, 'mix'));
}

/* ---------------- band shift ---------------- */

function bands(x: Stereo, p: PMap, ctx: FxCtx): Stereo {
  const nb = Math.round(num(p, 'count'));
  const mode = str(p, 'mode');
  const N = 2048;
  const hop = 512;
  const B = N / 2 + 1;
  const n = x[0].length;
  const lo = 120;
  const hi = 8000;
  const cuts = Array.from({ length: nb - 1 }, (_, i) => lo * Math.pow(hi / lo, (i + 0.5) / (nb - 1)));
  const smooth = (f: number, fc: number) => {
    const d = Math.log2(Math.max(1, f) / fc) / 0.33;
    return d <= -1 ? 0 : d >= 1 ? 1 : 0.5 + 0.5 * Math.sin((Math.PI / 2) * d);
  };
  const weights = Array.from({ length: nb }, (_, b) => {
    const w = new Float32Array(B);
    for (let k = 0; k < B; k++) {
      const f = (k * ctx.sr) / N;
      const above = b === 0 ? 1 : smooth(f, cuts[b - 1]);
      const aboveNext = b === nb - 1 ? 0 : smooth(f, cuts[b]);
      w[k] = above - aboveNext;
    }
    return w;
  });
  const beat = (60 / ctx.bpm) * ctx.sr;
  const amount = num(p, 'amount');
  const shifts = weights.map((_, b) => {
    if (mode === 'stagger') {
      const order = p.dir === 'low' ? b : nb - 1 - b;
      return Math.round((order / Math.max(1, nb - 1)) * amount * beat);
    }
    if (mode === 'scatter') return Math.round(Math.round((ctx.rng() * 2 - 1) * amount * 4) * (beat / 4));
    return 0;
  });
  const out: Stereo = [new Float32Array(n), new Float32Array(n)];
  x.forEach((chan, c) => {
    const sp = stft(chan, N, hop);
    weights.forEach((w, b) => {
      const band: Spec = {
        ...sp,
        re: sp.re.map((fr) => fr.map((v, k) => v * w[k])),
        im: sp.im.map((fi) => fi.map((v, k) => v * w[k])),
      };
      const y = istft(band);
      const rev = mode === 'reverse' && b % 2 === 1;
      const s = ((shifts[b] % n) + n) % n;
      const o = out[c];
      for (let i = 0; i < n; i++) {
        const src = rev ? n - 1 - i : i;
        o[(i + s) % n] += y[src];
      }
    });
  });
  return out;
}

/* ---------------- self-vocoder ---------------- */

function vocoder(x: Stereo, p: PMap, ctx: FxCtx): Stereo {
  const srcName = str(p, 'source');
  const n = x[0].length;
  let mod: Float32Array | null = null;
  if (srcName === 'drumloop') {
    if (ctx.drumLoop) {
      const loop = monoOf(ctx.drumLoop);
      mod = new Float32Array(n);
      for (let i = 0; i < n; i++) mod[i] = loop[i % loop.length];
    }
  } else {
    const st = ctx.getSource(srcName);
    if (st) mod = monoOf(st);
  }
  if (!mod) {
    ctx.warn(
      srcName === 'drumloop'
        ? 'Self-vocoder: load a drum loop first.'
        : `Self-vocoder: split stems first (the ${srcName} stem is needed).`,
    );
    return x;
  }
  const N = 2048;
  const hop = 512;
  const B = N / 2 + 1;
  const nb = Math.round(num(p, 'detail'));
  const amount = num(p, 'amount');
  const ms = stft(mod, N, hop);
  const cs = x.map((c) => stft(c, N, hop));
  const F = cs[0].re.length;
  const MF = ms.re.length;
  const fmin = 50;
  const fmax = ctx.sr * 0.47;
  const bandOf = new Int32Array(B);
  const centre = new Float64Array(nb);
  for (let b = 0; b < nb; b++) centre[b] = fmin * Math.pow(fmax / fmin, (b + 0.5) / nb);
  for (let k = 0; k < B; k++) {
    const f = Math.max(fmin, (k * ctx.sr) / N);
    bandOf[k] = Math.min(nb - 1, Math.max(0, Math.floor((Math.log(f / fmin) / Math.log(fmax / fmin)) * nb)));
  }
  const ec = new Float64Array(nb);
  const em = new Float64Array(nb);
  const cnt = new Float64Array(nb);
  const gain = new Float64Array(nb);
  const smoothEm = new Float64Array(nb);
  for (let f = 0; f < F; f++) {
    const mf = Math.min(MF - 1, Math.round((f * (MF - 1)) / Math.max(1, F - 1)));
    ec.fill(0);
    em.fill(0);
    cnt.fill(0);
    for (let k = 1; k < B; k++) {
      const b = bandOf[k];
      ec[b] += Math.hypot(cs[0].re[f][k], cs[0].im[f][k]) + Math.hypot(cs[1].re[f][k], cs[1].im[f][k]);
      em[b] += 2 * Math.hypot(ms.re[mf][k], ms.im[mf][k]);
      cnt[b]++;
    }
    for (let b = 0; b < nb; b++) {
      const m = em[b] / Math.max(1, cnt[b]);
      smoothEm[b] = m > smoothEm[b] ? m : 0.6 * smoothEm[b] + 0.4 * m;
      const c = ec[b] / Math.max(1, cnt[b]);
      gain[b] = Math.pow((smoothEm[b] + 1e-6) / (c + 1e-6), amount);
    }
    for (let k = 1; k < B; k++) {
      const hz = (k * ctx.sr) / N;
      let g: number;
      if (hz <= centre[0]) g = gain[0];
      else if (hz >= centre[nb - 1]) g = gain[nb - 1];
      else {
        let b = bandOf[k];
        if (hz < centre[b]) b--;
        const t = Math.log(hz / centre[b]) / Math.log(centre[b + 1] / centre[b]);
        g = gain[b] * (1 - t) + gain[b + 1] * t;
      }
      g = Math.min(g, 200);
      for (const s of cs) {
        s.re[f][k] *= g;
        s.im[f][k] *= g;
      }
    }
  }
  const out = cs.map((s) => istft(s)) as Stereo;
  matchLevel(out, x);
  return out;
}

/* ---------------- rebuild from another sound (mosaic) ---------------- */

const MEL = 24;
interface Feat {
  shape: Float32Array; // MEL band log energies, mean removed
  chroma: Float32Array;
  loud: number;
}

function featurizer(G: number, sr: number) {
  const Nf = nextPow2(G);
  const fft = fftOf(Nf);
  const w = hann(G);
  const B = Nf / 2 + 1;
  const melOf = (f: number) => 2595 * Math.log10(1 + f / 700);
  const m0 = melOf(50);
  const m1 = melOf(Math.min(16000, sr / 2));
  const band = new Int32Array(B).fill(-1);
  const pc = new Int32Array(B).fill(-1);
  for (let k = 1; k < B; k++) {
    const f = (k * sr) / Nf;
    const m = (melOf(f) - m0) / (m1 - m0);
    if (m >= 0 && m < 1) band[k] = Math.floor(m * MEL);
    if (f >= 80 && f <= 5000) pc[k] = (((Math.round(69 + 12 * Math.log2(f / 440)) % 12) + 12) % 12);
  }
  const re = new Float64Array(Nf);
  const im = new Float64Array(Nf);
  return (x: Float32Array, at: number): Feat => {
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < G; i++) re[i] = (x[at + i] ?? 0) * w[i];
    fft.transform(re, im);
    const e = new Float32Array(MEL);
    const chroma = new Float32Array(12);
    for (let k = 1; k < B; k++) {
      const pw = re[k] * re[k] + im[k] * im[k];
      if (band[k] >= 0) e[band[k]] += pw;
      if (pc[k] >= 0) chroma[pc[k]] += Math.sqrt(pw);
    }
    let mean = 0;
    for (let b = 0; b < MEL; b++) {
      e[b] = Math.log(e[b] + 1e-10);
      mean += e[b];
    }
    mean /= MEL;
    for (let b = 0; b < MEL; b++) e[b] -= mean;
    let cn = 1e-9;
    for (let c = 0; c < 12; c++) cn += chroma[c] * chroma[c];
    cn = Math.sqrt(cn);
    for (let c = 0; c < 12; c++) chroma[c] /= cn;
    return { shape: e, chroma, loud: mean };
  };
}

const corpusCache = new Map<string, { feats: Feat[]; pos: number[] }>();

function mosaic(x: Stereo, p: PMap, ctx: FxCtx): Stereo {
  const corpus = ctx.corpus(str(p, 'source'));
  if (!corpus) {
    ctx.warn(
      p.source === 'loaded'
        ? 'Rebuild from another sound: load a sound in the block first.'
        : 'Rebuild from another sound: split stems first to build from a stem.',
    );
    return x;
  }
  const { sr } = ctx;
  const G = Math.max(64, Math.round((num(p, 'grain') / 1000) * sr)) & ~1;
  const H = G / 2;
  const CH = Math.max(1, Math.round(G / 4));
  const feat = featurizer(G, sr);
  const cm = monoOf(corpus.st);
  const ckey = `${corpus.id}|${G}`;
  let cf = corpusCache.get(ckey);
  if (!cf) {
    const feats: Feat[] = [];
    const pos: number[] = [];
    const ex = corpus.exclude;
    for (let at = 0; at + G < cm.length; at += CH) {
      if (ex && at + G > ex[0] && at < ex[1]) continue;
      const fe = feat(cm, at);
      if (fe.loud < -18) continue; // silence
      feats.push(fe);
      pos.push(at);
    }
    cf = { feats, pos };
    if (corpusCache.size > 6) corpusCache.delete(corpusCache.keys().next().value!);
    corpusCache.set(ckey, cf);
  }
  if (!cf.feats.length) {
    ctx.warn('Rebuild from another sound: the source is silent.');
    return x;
  }
  const n = x[0].length;
  const tm = monoOf(x);
  const k = Math.round(num(p, 'variety'));
  const flow = num(p, 'flow');
  const hw = num(p, 'harmony') * 6;
  const lw = num(p, 'loud');
  const w = hann(G);
  const out: Stereo = [new Float32Array(n + G), new Float32Array(n + G)];
  const best: { d: number; i: number }[] = [];
  let prev = -10;
  const posIndex = new Map<number, number>();
  cf.pos.forEach((ps, i) => posIndex.set(ps, i));
  for (let at = -H; at < n; at += H) {
    const tf = feat(tm, Math.max(0, at));
    if (tf.loud < -18) {
      prev = -10;
      continue;
    }
    best.length = 0;
    const succ = prev >= 0 ? posIndex.get(cf.pos[prev] + 2 * CH) ?? -1 : -1;
    for (let i = 0; i < cf.feats.length; i++) {
      const c = cf.feats[i];
      let d = 0;
      for (let b = 0; b < MEL; b++) {
        const v = c.shape[b] - tf.shape[b];
        d += v * v;
      }
      if (hw > 0) {
        for (let q = 0; q < 12; q++) {
          const v = c.chroma[q] - tf.chroma[q];
          d += hw * v * v;
        }
      }
      d += 0.3 * lw * (c.loud - tf.loud) * (c.loud - tf.loud);
      if (i === succ) d *= 1 - 0.7 * flow;
      if (i === prev) d *= 1.5;
      if (best.length < k || d < best[best.length - 1].d) {
        best.push({ d, i });
        best.sort((a, b) => a.d - b.d);
        if (best.length > k) best.pop();
      }
    }
    const choice = best[Math.floor(ctx.rng() * best.length)].i;
    prev = choice;
    const src = cf.pos[choice];
    const g = Math.min(6, Math.max(0.05, Math.exp(((tf.loud - cf.feats[choice].loud) / 2) * lw)));
    for (let c = 0; c < 2; c++) {
      const s = corpus.st[c];
      const o = out[c];
      for (let i = 0; i < G; i++) {
        const j = at + i;
        if (j < 0 || j >= n) continue;
        o[j] += s[src + i] * w[i] * g;
      }
    }
  }
  const wet: Stereo = [out[0].subarray(0, n).slice(), out[1].subarray(0, n).slice()];
  matchLevel(wet, x);
  return mixInto(x, wet, num(p, 'mix'));
}

/* ---------------- AI instrument (RAVE, through the local helper) ---------------- */

async function aiInstrument(x: Stereo, p: PMap, ctx: FxCtx, seed: number): Promise<Stereo> {
  const n = x[0].length;
  const body = new Float32Array(n * 2);
  body.set(x[0], 0);
  body.set(x[1], n);
  const q = new URLSearchParams({
    model: str(p, 'model'),
    sr: String(ctx.sr),
    variation: String(num(p, 'variation')),
    seed: String(seed),
  });
  let res: Response;
  try {
    res = await fetch(`${ctx.aiUrl}/timbre?${q}`, { method: 'POST', body });
  } catch {
    ctx.warn('AI instrument: the AI helper is not running. Start ai_stems.bat (Windows) or ai_stems.command (Mac).');
    return x;
  }
  if (!res.ok) {
    let msg = `error ${res.status}`;
    try {
      msg = (await res.json()).error ?? msg;
    } catch {
      /* not JSON */
    }
    ctx.warn(`AI instrument: ${msg}`);
    return x;
  }
  const all = new Float32Array(await res.arrayBuffer());
  if (all.length !== n * 2) {
    ctx.warn('AI instrument: the helper sent back the wrong amount of audio.');
    return x;
  }
  const wet: Stereo = [all.slice(0, n), all.slice(n)];
  return mixInto(x, wet, num(p, 'mix'));
}

/* ---------------- dispatch ---------------- */

export async function applyBlock(b: Block, x: Stereo, ctx: FxCtx, seed: number): Promise<Stereo> {
  const p = b.p;
  const { sr } = ctx;
  switch (b.type) {
    case 'pitch': {
      const speed = num(p, 'speed');
      if (p.linked) return x.map((c) => resample(c, speed)) as Stereo;
      const semis = num(p, 'semis') + num(p, 'cents') / 100;
      if (p.engine === 'smooth') {
        const r = Math.pow(2, semis / 12);
        const st = pvStretch(x, r / speed);
        return (Math.abs(r - 1) < 1e-5 ? st : st.map((c) => resample(c, r))) as Stereo;
      }
      return pitchTime([x[0], x[1]], sr, semis, speed, false) as Stereo;
    }
    case 'reverse':
      return x.map((c) => c.slice().reverse()) as Stereo;
    case 'filter':
      return filter(x, p, sr);
    case 'drive':
      return drive(x, p);
    case 'lofi':
      return lofi(x, p, sr, ctx.rng);
    case 'reverb':
      return reverb(x, p, sr, ctx.loop);
    case 'formant':
      return formant(x, p, sr);
    case 'scale':
      return scaleSnap(x, p, ctx);
    case 'tonehits':
      return toneHits(x, p, ctx.rng);
    case 'freeze':
      return freeze(x, p, ctx);
    case 'bands':
      return bands(x, p, ctx);
    case 'speedcurve':
      return speedCurve(x, p, sr, ctx.rng);
    case 'vocoder':
      return vocoder(x, p, ctx);
    case 'mosaic':
      return mosaic(x, p, ctx);
    case 'ai':
      return aiInstrument(x, p, ctx, seed);
    default:
      ctx.warn(`Unknown effect ${(b as Block).type}`);
      return x;
  }
}
