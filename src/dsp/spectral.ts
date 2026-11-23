/**
 * Shared frequency engine: short-time Fourier transform in and out, plus the
 * processes built on it (phase-vocoder stretch, extreme stretch / freeze,
 * tone-and-hit separation).
 */
import { FFT } from './fft';
import type { Rng } from './rng';

const ffts = new Map<number, FFT>();
export function fftOf(n: number): FFT {
  let f = ffts.get(n);
  if (!f) {
    f = new FFT(n);
    ffts.set(n, f);
  }
  return f;
}

const wins = new Map<number, Float64Array>();
export function hann(n: number): Float64Array {
  let w = wins.get(n);
  if (!w) {
    w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n);
    wins.set(n, w);
  }
  return w;
}

export const nextPow2 = (n: number) => 1 << Math.ceil(Math.log2(Math.max(2, n)));
export const wrapPhase = (p: number) => p - 2 * Math.PI * Math.round(p / (2 * Math.PI));

/** One channel's spectrogram. Frame f is centred on sample f * hop. */
export interface Spec {
  N: number;
  hop: number;
  len: number;
  re: Float32Array[];
  im: Float32Array[];
}

export function stft(x: Float32Array, N: number, hop: number): Spec {
  const B = N / 2 + 1;
  const frames = Math.ceil(x.length / hop) + 1;
  const fft = fftOf(N);
  const w = hann(N);
  const r = new Float64Array(N);
  const i64 = new Float64Array(N);
  const re: Float32Array[] = [];
  const im: Float32Array[] = [];
  for (let f = 0; f < frames; f++) {
    const s = f * hop - N / 2;
    for (let i = 0; i < N; i++) {
      const j = s + i;
      r[i] = j >= 0 && j < x.length ? x[j] * w[i] : 0;
      i64[i] = 0;
    }
    fft.transform(r, i64);
    const fr = new Float32Array(B);
    const fi = new Float32Array(B);
    for (let k = 0; k < B; k++) {
      fr[k] = r[k];
      fi[k] = i64[k];
    }
    re.push(fr);
    im.push(fi);
  }
  return { N, hop, len: x.length, re, im };
}

export function istft(sp: Spec, len = sp.len): Float32Array {
  const { N, hop } = sp;
  const fft = fftOf(N);
  const w = hann(N);
  const out = new Float32Array(len);
  const norm = new Float32Array(len);
  const r = new Float64Array(N);
  const i64 = new Float64Array(N);
  for (let f = 0; f < sp.re.length; f++) {
    const fr = sp.re[f];
    const fi = sp.im[f];
    for (let k = 0; k <= N / 2; k++) {
      r[k] = fr[k];
      i64[k] = fi[k];
    }
    for (let k = 1; k < N / 2; k++) {
      r[N - k] = fr[k];
      i64[N - k] = -fi[k];
    }
    fft.transform(r, i64, true);
    const s = f * hop - N / 2;
    const a = Math.max(0, -s);
    const b = Math.min(N, len - s);
    for (let i = a; i < b; i++) {
      out[s + i] += r[i] * w[i];
      norm[s + i] += w[i] * w[i];
    }
  }
  for (let j = 0; j < len; j++) out[j] = norm[j] > 1e-3 ? out[j] / norm[j] : 0;
  return out;
}

export function magnitude(sp: Spec, f: number, k: number): number {
  return Math.hypot(sp.re[f][k], sp.im[f][k]);
}

/**
 * Phase-vocoder time stretch with identity phase locking. Phases are worked out
 * on the mid signal and applied to every channel, so the stereo image holds.
 * Output length = input length * stretch.
 */
export function pvStretch(chs: Float32Array[], stretch: number, N = 2048): Float32Array[] {
  const inLen = chs[0].length;
  const outLen = Math.max(1, Math.round(inLen * stretch));
  if (Math.abs(stretch - 1) < 1e-4) return chs.map((c) => c.slice());
  const Hs = N / 4;
  const Ha = Hs / stretch;
  const B = N / 2 + 1;
  const fft = fftOf(N);
  const w = hann(N);
  const nc = chs.length;
  const outs = chs.map(() => new Float32Array(outLen));
  const norm = new Float32Array(outLen);
  const cr = chs.map(() => new Float64Array(N));
  const ci = chs.map(() => new Float64Array(N));
  const mag = new Float64Array(B);
  const phi = new Float64Array(B);
  const prevPhi = new Float64Array(B);
  const psi = new Float64Array(B);
  const isPeak = new Uint8Array(B);
  const owner = new Int32Array(B);
  let prevPos = 0;
  const frames = Math.ceil(outLen / Hs) + 1;
  for (let m = 0; m < frames; m++) {
    const centre = Math.round(m * Ha);
    const s = centre - N / 2;
    for (let c = 0; c < nc; c++) {
      const x = chs[c];
      const r = cr[c];
      const im = ci[c];
      for (let i = 0; i < N; i++) {
        const j = s + i;
        r[i] = j >= 0 && j < inLen ? x[j] * w[i] : 0;
        im[i] = 0;
      }
      fft.transform(r, im);
    }
    for (let k = 0; k < B; k++) {
      let sr = 0;
      let si = 0;
      for (let c = 0; c < nc; c++) {
        sr += cr[c][k];
        si += ci[c][k];
      }
      mag[k] = Math.hypot(sr, si);
      phi[k] = Math.atan2(si, sr);
    }
    if (m === 0) {
      psi.set(phi);
    } else {
      const dp = centre - prevPos;
      isPeak.fill(0);
      const peaks: number[] = [];
      for (let k = 2; k < B - 2; k++) {
        const v = mag[k];
        if (v > mag[k - 1] && v >= mag[k + 1] && v > mag[k - 2] && v >= mag[k + 2]) {
          isPeak[k] = 1;
          peaks.push(k);
        }
      }
      for (const k of peaks) {
        const omega = (2 * Math.PI * k) / N;
        const inst = dp > 0 ? omega + wrapPhase(phi[k] - prevPhi[k] - omega * dp) / dp : omega;
        psi[k] = psi[k] + inst * Hs;
      }
      if (peaks.length) {
        let p = 0;
        for (let k = 0; k < B; k++) {
          while (p + 1 < peaks.length && k > (peaks[p] + peaks[p + 1]) / 2) p++;
          owner[k] = peaks[p];
        }
        for (let k = 0; k < B; k++) {
          if (isPeak[k]) continue;
          const o = owner[k];
          psi[k] = psi[o] + (phi[k] - phi[o]);
        }
      } else {
        for (let k = 0; k < B; k++) psi[k] += ((2 * Math.PI * k) / N) * Hs;
      }
    }
    prevPhi.set(phi);
    prevPos = centre;
    const os = m * Hs - N / 2;
    for (let c = 0; c < nc; c++) {
      const r = cr[c];
      const im = ci[c];
      for (let k = 0; k < B; k++) {
        const rot = psi[k] - phi[k];
        const cs = Math.cos(rot);
        const sn = Math.sin(rot);
        const a = r[k] * cs - im[k] * sn;
        const b = r[k] * sn + im[k] * cs;
        r[k] = a;
        im[k] = b;
      }
      for (let k = 1; k < N / 2; k++) {
        r[N - k] = r[k];
        im[N - k] = -im[k];
      }
      fft.transform(r, im, true);
      const o = outs[c];
      const a0 = Math.max(0, -os);
      const b0 = Math.min(N, outLen - os);
      for (let i = a0; i < b0; i++) o[os + i] += r[i] * w[i];
    }
    const a0 = Math.max(0, -os);
    const b0 = Math.min(N, outLen - os);
    for (let i = a0; i < b0; i++) norm[os + i] += w[i] * w[i];
  }
  for (const o of outs) for (let j = 0; j < outLen; j++) o[j] = norm[j] > 1e-3 ? o[j] / norm[j] : 0;
  return outs;
}

/**
 * Extreme stretch with random phases (the "Paulstretch" idea), or a frozen
 * moment when `factor` is Infinity. Reads from `from` (in samples) and wraps
 * round the input, so it can fill any length.
 */
export function smear(
  chs: Float32Array[],
  sr: number,
  factor: number,
  from: number,
  outLen: number,
  rng: Rng,
): Float32Array[] {
  const inLen = chs[0].length;
  const N = Math.min(nextPow2(sr * 0.25), nextPow2(inLen));
  const Hs = N / 4;
  const hopIn = isFinite(factor) ? Hs / factor : 0;
  const B = N / 2 + 1;
  const fft = fftOf(N);
  const w = hann(N);
  const outs = chs.map(() => new Float32Array(outLen));
  const norm = new Float32Array(outLen);
  const r = new Float64Array(N);
  const im = new Float64Array(N);
  const frozen: Float64Array[] = [];
  const magAt = (x: Float32Array, pos: number, into: Float64Array) => {
    for (let i = 0; i < N; i++) {
      let j = Math.floor(pos) - N / 2 + i;
      j = ((j % inLen) + inLen) % inLen;
      r[i] = x[j] * w[i];
      im[i] = 0;
    }
    fft.transform(r, im);
    for (let k = 0; k < B; k++) into[k] = Math.hypot(r[k], im[k]);
  };
  if (!isFinite(factor)) {
    chs.forEach((x) => {
      const acc = new Float64Array(B);
      const tmp = new Float64Array(B);
      for (const d of [-Hs, 0, Hs]) {
        magAt(x, from + d, tmp);
        for (let k = 0; k < B; k++) acc[k] += tmp[k] / 3;
      }
      frozen.push(acc);
    });
  }
  const mag = new Float64Array(B);
  const frames = Math.ceil(outLen / Hs) + 1;
  for (let m = 0; m < frames; m++) {
    const pos = from + m * hopIn;
    const os = m * Hs - N / 2;
    for (let c = 0; c < chs.length; c++) {
      if (frozen.length) mag.set(frozen[c]);
      else magAt(chs[c], pos, mag);
      for (let k = 0; k < B; k++) {
        const p = rng() * 2 * Math.PI;
        r[k] = mag[k] * Math.cos(p);
        im[k] = mag[k] * Math.sin(p);
      }
      im[0] = 0;
      im[N / 2] = 0;
      for (let k = 1; k < N / 2; k++) {
        r[N - k] = r[k];
        im[N - k] = -im[k];
      }
      fft.transform(r, im, true);
      const o = outs[c];
      const a0 = Math.max(0, -os);
      const b0 = Math.min(N, outLen - os);
      for (let i = a0; i < b0; i++) o[os + i] += r[i] * w[i];
    }
    const a0 = Math.max(0, -os);
    const b0 = Math.min(N, outLen - os);
    for (let i = a0; i < b0; i++) norm[os + i] += w[i] * w[i];
  }
  for (const o of outs) for (let j = 0; j < outLen; j++) o[j] = norm[j] > 1e-3 ? o[j] / norm[j] : 0;
  return outs;
}

function median(buf: Float32Array, n: number): number {
  for (let i = 1; i < n; i++) {
    const x = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > x) {
      buf[j + 1] = buf[j];
      j--;
    }
    buf[j + 1] = x;
  }
  return buf[n >> 1];
}

/** Split into sustained tone and short hits with median filtering. Masks are soft, so tone + hits = input. */
export function hpss(chs: Float32Array[], N = 2048, hop = 512): { tone: Spec[]; hit: Spec[] } {
  const specs = chs.map((c) => stft(c, N, hop));
  const F = specs[0].re.length;
  const B = N / 2 + 1;
  const mag: Float32Array[] = [];
  for (let f = 0; f < F; f++) {
    const m = new Float32Array(B);
    for (let k = 0; k < B; k++) {
      let e = 0;
      for (const s of specs) e += s.re[f][k] * s.re[f][k] + s.im[f][k] * s.im[f][k];
      m[k] = Math.sqrt(e);
    }
    mag.push(m);
  }
  const L = 17;
  const H = 8;
  const buf = new Float32Array(L);
  const tone = specs.map((s) => ({ ...s, re: [] as Float32Array[], im: [] as Float32Array[] }));
  const hit = specs.map((s) => ({ ...s, re: [] as Float32Array[], im: [] as Float32Array[] }));
  for (let f = 0; f < F; f++) {
    const mask = new Float32Array(B);
    for (let k = 0; k < B; k++) {
      for (let j = 0; j < L; j++) {
        const g = Math.min(F - 1, Math.max(0, f - H + j));
        buf[j] = mag[g][k];
      }
      const h = median(buf, L);
      for (let j = 0; j < L; j++) {
        const q = Math.min(B - 1, Math.max(0, k - H + j));
        buf[j] = mag[f][q];
      }
      const p = median(buf, L);
      mask[k] = (h * h) / (h * h + p * p + 1e-20);
    }
    specs.forEach((s, c) => {
      const tr = new Float32Array(B);
      const ti = new Float32Array(B);
      const hr = new Float32Array(B);
      const hi = new Float32Array(B);
      for (let k = 0; k < B; k++) {
        tr[k] = s.re[f][k] * mask[k];
        ti[k] = s.im[f][k] * mask[k];
        hr[k] = s.re[f][k] - tr[k];
        hi[k] = s.im[f][k] - ti[k];
      }
      tone[c].re.push(tr);
      tone[c].im.push(ti);
      hit[c].re.push(hr);
      hit[c].im.push(hi);
    });
  }
  return { tone, hit };
}
