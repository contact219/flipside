/** Builds the sample from a RenderSpec. Runs in the worker and keeps every intermediate step cached. */
import { DEFS } from './blocks';
import type { Block } from './blocks';
import { compareProfiles, findOnsets, monoMix, noteName, onsetEnvelope, profile, yinPitch } from './dsp/analysis';
import type { ChordSpan, Profile } from './dsp/analysis';
import { applyBlock } from './dsp/effects';
import type { FxCtx } from './dsp/effects';
import { rngFor } from './dsp/rng';
import { pitchTime } from './dsp/stretch';
import { sliceIsPlain } from './state';
import type { RenderResult, RenderSpec, SliceFx, Stereo } from './state';

export const W = {
  song: null as Stereo | null,
  sr: 48000,
  songVer: 0,
  stems: null as Record<string, Stereo> | null,
  stemVer: 0,
  drum: null as Stereo | null,
  drumVer: 0,
  corpus: null as Stereo | null,
  corpusVer: 0,
  chords: [] as ChordSpan[],
  aiUrl: 'http://127.0.0.1:8765',
};

interface Entry {
  st: Stereo;
  warn: string[];
}
const cache = new Map<string, Entry>();
const CACHE_MAX = 48;
function cget(k: string): Entry | undefined {
  const e = cache.get(k);
  if (e) {
    cache.delete(k);
    cache.set(k, e);
  }
  return e;
}
function cset(k: string, e: Entry) {
  cache.set(k, e);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}
export const clearCache = () => cache.clear();

function slice(st: Stereo, a: number, b: number): Stereo {
  return [st[0].slice(a, b), st[1].slice(a, b)];
}

function regionOf(name: string, a: number, b: number): Stereo | null {
  if (name === 'mix' || name === 'song') return W.song ? slice(W.song, a, b) : null;
  const s = W.stems?.[name];
  return s ? slice(s, a, b) : null;
}

function clean(st: Stereo) {
  for (const c of st) for (let i = 0; i < c.length; i++) if (!Number.isFinite(c[i])) c[i] = 0;
}

interface ChainOut {
  st: Stereo;
  key: string;
  speed: number;
}

async function runChain(
  x: Stereo,
  key: string,
  chain: Block[],
  spec: RenderSpec,
  base: Omit<FxCtx, 'rng' | 'bpm' | 'semis' | 'key' | 'warn'>,
  warnings: Set<string>,
): Promise<ChainOut> {
  let st = x;
  let k = key;
  let speed = 1;
  let semis = 0;
  for (const b of chain) {
    if (!b.on) continue;
    k += `>${b.type}${JSON.stringify(b.p)}`;
    const hit = cget(k);
    if (hit) {
      st = hit.st;
      hit.warn.forEach((w) => warnings.add(w));
    } else {
      const warn: string[] = [];
      const shift = Math.round(semis);
      const ctx: FxCtx = {
        ...base,
        bpm: spec.bpm * speed,
        semis,
        key: spec.key ? { root: (((spec.key.root + shift) % 12) + 12) % 12, minor: spec.key.minor } : null,
        rng: rngFor(spec.seed, k),
        warn: (m) => warn.push(m),
      };
      st = await applyBlock(b, st, ctx, spec.seed);
      if (st[0].length !== st[1].length) {
        console.warn(`[render] ${b.type} returned channels of ${st[0].length} and ${st[1].length} samples`);
        const len = Math.min(st[0].length, st[1].length);
        st = [st[0].subarray(0, len).slice(), st[1].subarray(0, len).slice()];
      }
      clean(st);
      warn.forEach((w) => warnings.add(w));
      cset(k, { st, warn });
    }
    const d = DEFS[b.type];
    if (d.speed) speed *= d.speed(b.p);
    if (d.semis) semis += d.semis(b.p);
  }
  return { st, key: k, speed };
}

/* ---------- chopping ---------- */
function chop(body: Stereo, spec: RenderSpec, bpm: number): number[] {
  const n = body[0].length;
  const sr = spec.sr;
  const count = Math.max(1, Math.round(spec.chop.count));
  const mode = spec.chop.mode;
  let sl: number[] = [0];
  if (mode === 'equal') {
    for (let i = 1; i < count; i++) sl.push(Math.round((i * n) / count));
  } else if (mode === 'beat') {
    if (bpm > 0) {
      const step = (60 / bpm) * sr;
      for (let t = step; t < n - step * 0.25; t += step) sl.push(Math.round(t));
    }
  } else if (mode === 'transient') {
    const e = onsetEnvelope(monoMix(body[0], body[1]), sr, 128, 512);
    const edge = 0.03 * sr;
    const ons = findOnsets(e, 0.04)
      .map((o) => ({ pos: Math.round(o.t * sr), s: o.s }))
      .filter((o) => o.pos > edge && o.pos < n - edge)
      .sort((a, b) => b.s - a.s);
    const minGap = Math.max(edge, n / count / 6);
    const picked: number[] = [];
    for (const o of ons) {
      if (picked.length >= count - 1) break;
      if (picked.every((p) => Math.abs(p - o.pos) > minGap)) picked.push(o.pos);
    }
    sl = [0, ...picked.sort((a, b) => a - b)];
  } else {
    const cuts = spec.chop.cuts.length ? spec.chop.cuts : [0];
    sl = cuts.map((f) => Math.round(f * n)).filter((x, i) => i === 0 || (x > 0 && x < n));
    sl[0] = 0;
  }
  return sl;
}

function fadeEdges(c: Float32Array, f: number) {
  f = Math.min(f, c.length >> 1);
  for (let i = 0; i < f; i++) {
    const g = i / f;
    c[i] *= g;
    c[c.length - 1 - i] *= g;
  }
}

function sliceProcess(seg: Stereo, fx: SliceFx, sr: number): Stereo {
  let st: Float32Array[] = seg;
  if (fx.reverse) st = st.map((c) => c.slice().reverse());
  if (fx.semis !== 0 || fx.length !== 1) st = pitchTime(st, sr, fx.semis, 1 / fx.length, false);
  if (fx.repeat > 1) {
    const part = Math.max(64, Math.floor(st[0].length / fx.repeat));
    st = st.map((c) => {
      const y = new Float32Array(part * fx.repeat);
      const piece = c.slice(0, part);
      fadeEdges(piece, Math.round(sr * 0.002));
      for (let r = 0; r < fx.repeat; r++) y.set(piece, r * part);
      return y;
    });
  }
  const g = fx.mute ? 0 : Math.pow(10, fx.gain / 20);
  return st.map((c) => {
    const y = g === 1 ? c : c.map((v) => v * g);
    fadeEdges(y, Math.round(sr * 0.0015));
    return y;
  }) as Stereo;
}

/* ---------- the change meter ---------- */
let srcProfile: { key: string; p: Profile } | null = null;

/* ---------- main entry ---------- */
export async function render(spec: RenderSpec): Promise<RenderResult> {
  if (!W.song) throw new Error('No song loaded');
  const sr = spec.sr;
  const n = W.song[0].length;
  const a = Math.max(0, Math.min(n - 2, Math.floor(spec.start * sr)));
  const b = Math.max(a + 1, Math.min(n, Math.floor(spec.end * sr)));
  const warnings = new Set<string>();
  const keyStr = spec.key ? `${spec.key.root}${spec.key.minor ? 'm' : ''}` : '-';
  const key0 = `${W.songVer}|${W.stemVer}|${W.drumVer}|${W.corpusVer}|${spec.bpm}|${spec.seed}|${spec.loop}|${keyStr}|${a}|${b}`;

  const base: Omit<FxCtx, 'rng' | 'bpm' | 'semis' | 'key' | 'warn'> = {
    sr,
    loop: spec.loop,
    chords: W.chords,
    regionStart: a / sr,
    regionEnd: b / sr,
    getSource: (name) => regionOf(name === 'song' ? 'song' : name, a, b),
    drumLoop: W.drum,
    corpus: (name) => {
      if (name === 'loaded') return W.corpus ? { st: W.corpus, exclude: null, id: `corpus${W.corpusVer}` } : null;
      const st = name === 'song' ? W.song : W.stems?.[name];
      if (!st) return null;
      const pad = Math.round(sr * 0.5);
      return { st, exclude: [a - pad, b + pad], id: `${name}${W.songVer}.${W.stemVer}` };
    },
    aiUrl: W.aiUrl,
  };

  // 1. each source through its own chain
  const outs: { st: Stereo; key: string; gain: number }[] = [];
  for (const s of spec.sources) {
    const raw = regionOf(s.name, a, b);
    if (!raw) continue;
    const r = await runChain(raw, `${key0}|src:${s.name}`, s.chain, spec, base, warnings);
    outs.push({ st: r.st, key: r.key, gain: s.gain });
  }

  // 2. mix them
  let mixed: Stereo;
  const mixKey = `${key0}|mix:${outs.map((o) => `${o.key}*${o.gain}`).join(',')}`;
  if (outs.length === 1 && outs[0].gain === 1) mixed = outs[0].st;
  else {
    const len = Math.max(1, ...outs.map((o) => o.st[0].length));
    mixed = [new Float32Array(len), new Float32Array(len)];
    for (const o of outs) {
      for (let c = 0; c < 2; c++) {
        const src = o.st[c];
        const dst = mixed[c];
        for (let i = 0; i < src.length; i++) dst[i] += src[i] * o.gain;
      }
    }
  }

  // 3. the main chain
  const main = await runChain(mixed, mixKey, spec.main, spec, base, warnings);

  // 4. finish: level
  const body: Stereo = [main.st[0].slice(), main.st[1].slice()];
  const bodyLen = body[0].length;
  let normGain = 1;
  if (spec.finish.normGain !== undefined) normGain = spec.finish.normGain;
  else if (spec.finish.normalize) {
    let peak = 0;
    for (const c of body) for (let i = 0; i < c.length; i++) peak = Math.max(peak, Math.abs(c[i]));
    if (peak > 1e-4) normGain = 0.94 / peak;
  }
  const g = normGain * Math.pow(10, spec.finish.gain / 20);
  if (g !== 1) for (const c of body) for (let i = 0; i < c.length; i++) c[i] *= g;

  // 5. chop, then per-slice changes
  const cuts = chop(body, spec, spec.bpm * main.speed);
  const slices: number[] = [];
  let final: Stereo = body;
  if (cuts.some((_, i) => !sliceIsPlain(spec.sliceFx[i]))) {
    const parts: Stereo[] = [];
    let total = 0;
    cuts.forEach((s, i) => {
      const e = i + 1 < cuts.length ? cuts[i + 1] : bodyLen;
      const seg = slice(body, s, e);
      const fx = spec.sliceFx[i];
      const st = sliceIsPlain(fx) ? seg : sliceProcess(seg, fx, sr);
      slices.push(total);
      total += st[0].length;
      parts.push(st);
    });
    final = [new Float32Array(total), new Float32Array(total)];
    let at = 0;
    for (const p of parts) {
      final[0].set(p[0], at);
      final[1].set(p[1], at);
      at += p[0].length;
    }
  } else slices.push(...cuts);

  // 6. fades and a safety limit
  const len = final[0].length;
  const click = Math.round(sr * 0.0015);
  const fi = Math.min(len >> 1, Math.max(click, Math.round((spec.finish.fadeIn / 1000) * sr)));
  const fo = Math.min(len >> 1, Math.max(click, Math.round((spec.finish.fadeOut / 1000) * sr)));
  let peak = 0;
  for (const c of final) {
    if (!spec.loop || spec.finish.fadeIn > 0) for (let i = 0; i < fi; i++) c[i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fi);
    if (!spec.loop || spec.finish.fadeOut > 0) for (let i = 0; i < fo; i++) c[len - 1 - i] *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fo);
    for (let i = 0; i < len; i++) peak = Math.max(peak, Math.abs(c[i]));
  }
  if (peak > 0.999) for (const c of final) for (let i = 0; i < len; i++) c[i] *= 0.999 / peak;

  // 7. notes per slice, and how far it is from the source
  const mono = monoMix(final[0], final[1]);
  const notes = slices.map((s, i) => {
    const e = i + 1 < slices.length ? slices[i + 1] : len;
    const f = yinPitch(mono.subarray(s, e), sr);
    return f > 0 ? noteName(Math.round(69 + 12 * Math.log2(f / 440))) : '';
  });
  let meter = null;
  if (spec.meter) {
    const pk = `${W.songVer}|${a}|${b}`;
    if (!srcProfile || srcProfile.key !== pk) {
      const raw = slice(W.song, a, b);
      srcProfile = { key: pk, p: profile(raw[0], raw[1], sr) };
    }
    meter = compareProfiles(srcProfile.p, profile(final[0], final[1], sr));
  }

  return { L: final[0], R: final[1], slices, cuts, bodyLen, normGain, meter, notes, warnings: [...warnings] };
}
