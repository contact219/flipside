import { DEFS, bumpIds, chainSemis, chainSpeed, describe, makeBlock } from './blocks';
import type { Block } from './blocks';
import { transposeKey } from './dsp/analysis';
import { FFT } from './dsp/fft';
import { mulberry32 } from './dsp/rng';
import type { Rng } from './dsp/rng';
import { STEM_LABEL, SLICE_DEFAULT, sliceIsPlain } from './state';
import type { Analysis, CrateItem, Doc, RenderResult, RenderSpec, Stereo } from './state';

/* ---------- tiny event bus ---------- */
type Fn = (arg?: any) => void;
const subs = new Map<string, Fn[]>();
export function on(ev: string, fn: Fn) {
  subs.set(ev, [...(subs.get(ev) ?? []), fn]);
}
export function emit(ev: string, arg?: any) {
  (subs.get(ev) ?? []).forEach((f) => f(arg));
}
export const status = (msg: string) => emit('status', msg);

/* ---------- settings that are not part of the sample ---------- */
export const P = { targetBpm: 90, bars: 4, snap: true, wild: 0.5 };

export const newSeed = () => Math.floor(Math.random() * 900000) + 100000;

export function freshDoc(): Doc {
  return {
    start: 0,
    end: 1,
    main: [makeBlock('pitch'), makeBlock('filter')],
    stemFx: {},
    stemOn: {},
    stemGain: {},
    gain: 0,
    fadeIn: 0,
    fadeOut: 0,
    normalize: true,
    loop: true,
    chopMode: 'equal',
    chopCount: 8,
    cuts: [],
    sliceFx: {},
    order: [0, 1, 2, 3, 4, 5, 6, 7],
    flipMode: 'order',
    ring: false,
    seed: newSeed(),
  };
}

export let D: Doc = freshDoc();

export const S = {
  source: null as { name: string; ch: Stereo; duration: number } | null,
  analysis: null as Analysis | null,
  stemNames: null as string[] | null,
  stemKind: 'quick' as 'ai' | 'quick',
  stemsMono: false,
  splitting: false,
  splitKind: 'quick' as 'ai' | 'quick',
  result: null as RenderResult | null,
  buf: null as AudioBuffer | null,
  rendering: false,
  playing: false,
  playMode: 'sample' as 'sample' | 'flip',
  refMode: 'off' as 'off' | 'click' | 'drums',
  drum: null as { name: string; buffer: AudioBuffer; bpm: number; hits: number[] } | null,
  corpusName: '',
  selSlice: -1,
  targetTouched: false,
  ai: { state: 'off' as 'ready' | 'loading' | 'off', models: [] as string[] },
};

export const ctx = new AudioContext({ latencyHint: 'interactive' });
const master = ctx.createGain();
master.connect(ctx.destination);
const refGain = ctx.createGain();
refGain.gain.value = 0.7;
refGain.connect(ctx.destination);

/* ---------- worker ---------- */
const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
let rpcSeq = 0;
const pending = new Map<number, { res: Fn; rej: Fn; prog?: (p: number) => void }>();
worker.onmessage = (e) => {
  const m = e.data;
  const p = pending.get(m.id);
  if (!p) return;
  if (m.progress !== undefined) {
    p.prog?.(m.progress);
    return;
  }
  pending.delete(m.id);
  if (m.ok) p.res(m.result);
  else p.rej(new Error(m.error));
};
function rpc<T = any>(op: string, data: any, transfer: Transferable[] = [], prog?: (p: number) => void): Promise<T> {
  return new Promise((res, rej) => {
    const id = ++rpcSeq;
    pending.set(id, { res, rej, prog });
    worker.postMessage({ id, op, data }, transfer);
  });
}

/* ---------- derived values ---------- */
export const mainSpeed = () => chainSpeed(D.main);
export const effSemis = () => chainSemis(D.main);
export const effBpm = () => (S.analysis ? S.analysis.bpm * mainSpeed() : 0);
export const keyNow = () => (S.analysis ? transposeKey(S.analysis.key, effSemis()) : '');
export const beatLen = () => (S.analysis && S.analysis.bpm > 0 ? 60 / S.analysis.bpm : 0);
export const stemsList = () => S.stemNames ?? [];

const NOTE_INDEX: Record<string, number> = { C: 0, 'C♯': 1, D: 2, 'E♭': 3, E: 4, F: 5, 'F♯': 6, G: 7, 'A♭': 8, A: 9, 'B♭': 10, B: 11 };
function songKey(): { root: number; minor: boolean } | null {
  const k = S.analysis?.key;
  if (!k) return null;
  const [n, mode] = k.split(' ');
  return n in NOTE_INDEX ? { root: NOTE_INDEX[n], minor: mode === 'minor' } : null;
}

/** The chain shown for a tab: the whole sample, or one stem. */
export function chainFor(target: string): Block[] {
  if (target === 'main') return D.main;
  return (D.stemFx[target] ??= []);
}

/* ---------- history: undo, redo, A/B ---------- */
const history: string[] = [];
let hIndex = -1;
let commitTimer = 0;
export function commit(now = false) {
  clearTimeout(commitTimer);
  const run = () => {
    const snap = JSON.stringify(D);
    if (history[hIndex] === snap) return;
    history.splice(hIndex + 1);
    history.push(snap);
    if (history.length > 120) history.shift();
    hIndex = history.length - 1;
    emit('history');
  };
  if (now) run();
  else commitTimer = window.setTimeout(run, 350);
}
export const canUndo = () => hIndex > 0;
export const canRedo = () => hIndex < history.length - 1;
function applyDoc(json: string) {
  D = JSON.parse(json);
  bumpIds([...D.main, ...Object.values(D.stemFx).flat()]);
  emit('doc');
  requestRender();
}
export function undo() {
  commit(true);
  if (!canUndo()) return;
  hIndex--;
  applyDoc(history[hIndex]);
  emit('history');
}
export function redo() {
  if (!canRedo()) return;
  hIndex++;
  applyDoc(history[hIndex]);
  emit('history');
}
export const slots: (string | null)[] = [null, null];
export function slot(i: number, store: boolean) {
  if (store || !slots[i]) {
    slots[i] = JSON.stringify(D);
    status(`Stored as ${i ? 'B' : 'A'}.`);
  } else {
    applyDoc(slots[i]!);
    commit(true);
    status(`Recalled ${i ? 'B' : 'A'}.`);
  }
  emit('history');
}
/** Swap in a document without rendering (the dice build one in place first). */
export function adopt(d: Doc) {
  D = d;
  bumpIds([...D.main, ...Object.values(D.stemFx).flat()]);
}
export function replaceDoc(d: Doc) {
  D = d;
  bumpIds([...D.main, ...Object.values(D.stemFx).flat()]);
  emit('doc');
  commit(true);
  return requestRender();
}

/** Call after any change to the sample. */
export function changed() {
  commit();
  requestRender();
}

/* ---------- loading ---------- */
async function decode(file: File): Promise<Stereo | null> {
  try {
    const buf = await ctx.decodeAudioData(await file.arrayBuffer());
    const L = buf.getChannelData(0).slice();
    const R = buf.numberOfChannels > 1 ? buf.getChannelData(1).slice() : L.slice();
    return [L, R];
  } catch {
    status(`Can't read ${file.name}. Use a WAV, MP3, FLAC, OGG or M4A file.`);
    return null;
  }
}

export async function loadFile(file: File) {
  status(`Opening ${file.name}…`);
  const st = await decode(file);
  if (st) await loadStereo(file.name.replace(/\.[^.]+$/, ''), st);
}

export async function loadStereo(name: string, ch: Stereo) {
  stop();
  const sr = ctx.sampleRate;
  S.source = { name, ch, duration: ch[0].length / sr };
  S.stemNames = null;
  S.analysis = null;
  S.result = null;
  S.buf = null;
  S.selSlice = -1;
  D = freshDoc();
  D.end = Math.min(S.source.duration, 8);
  emit('source');
  status('Finding the tempo, key and chords…');
  await rpc('load', { L: ch[0].slice(), R: ch[1].slice(), sr });
  S.analysis = await rpc<Analysis>('analyze', {});
  if (!S.targetTouched && !S.drum && S.analysis.bpm > 0) P.targetBpm = Math.round(S.analysis.bpm);
  findLoop('best');
  history.length = 0;
  hIndex = -1;
  commit(true);
  emit('analysis');
  emit('doc');
  status('');
  await requestRender();
}

export async function setSongBpm(v: number) {
  if (!S.analysis || !isFinite(v) || v < 30 || v > 300) return;
  S.analysis.bpm = Math.round(v * 10) / 10;
  S.analysis.chords = await rpc('chords', { bpm: S.analysis.bpm, barOffset: S.analysis.barOffset });
  emit('analysis');
  requestRender();
}

export async function loadDrums(file: File) {
  let buf: AudioBuffer;
  try {
    buf = await ctx.decodeAudioData(await file.arrayBuffer());
  } catch {
    status(`Can't read ${file.name}.`);
    return;
  }
  const L = buf.getChannelData(0).slice();
  const R = buf.numberOfChannels > 1 ? buf.getChannelData(1).slice() : L.slice();
  const an = await rpc<{ bpm: number; hits: { t: number; s: number }[] }>('analyzeLoop', { L, R, sr: buf.sampleRate }, [
    L.buffer,
    R.buffer,
  ]);
  // A drum loop is almost always a whole number of bars, which pins the tempo down exactly.
  let bpm = an.bpm;
  let best = Infinity;
  for (const bars of [1, 2, 4, 8, 16]) {
    const cand = (bars * 240) / buf.duration;
    const d = Math.abs(Math.log2(cand / (an.bpm || 100)));
    if (cand >= 60 && cand <= 200 && d < best && d < 0.06) {
      best = d;
      bpm = Math.round(cand * 10) / 10;
    }
  }
  const hits: number[] = [];
  for (const h of an.hits.filter((h) => h.s >= 0.15)) {
    if (!hits.length || h.t - hits[hits.length - 1] > 0.06) hits.push(Math.max(0, h.t));
  }
  if (hits.length && hits[0] > 0.03) hits.unshift(0);
  S.drum = { name: file.name, buffer: buf, bpm, hits };
  if (bpm > 0) P.targetBpm = bpm;
  S.refMode = 'drums';
  emit('drum');
  requestRender();
  if (S.playing) play();
}

export async function loadCorpus(file: File) {
  const st = await decode(file);
  if (!st) return;
  await rpc('setCorpus', { L: st[0], R: st[1] }, [st[0].buffer, st[1].buffer]);
  S.corpusName = file.name;
  emit('corpus');
  requestRender();
}

/* ---------- stems ---------- */
export const AI_URL = 'http://127.0.0.1:8765';

export async function aiCheck() {
  try {
    const r = await fetch(`${AI_URL}/health`, { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    S.ai = { state: j.ready ? 'ready' : j.error ? 'off' : 'loading', models: j.rave ?? [] };
  } catch {
    S.ai = { state: 'off', models: [] };
  }
  emit('ai');
  return S.ai.state;
}

async function aiSplit(six: boolean): Promise<Record<string, Stereo>> {
  const [L, R] = S.source!.ch;
  const n = L.length;
  const body = new Float32Array(n * 2);
  body.set(L, 0);
  body.set(R, n);
  const poll = window.setInterval(async () => {
    try {
      const j = await (await fetch(`${AI_URL}/progress`)).json();
      emit('stemProgress', j.p);
    } catch {
      /* keep waiting */
    }
  }, 800);
  try {
    const res = await fetch(`${AI_URL}/separate?sr=${ctx.sampleRate}&model=${six ? 'htdemucs_6s' : 'htdemucs'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body,
    });
    if (!res.ok) throw new Error((await res.json()).error ?? `Stem server error ${res.status}`);
    const names = (res.headers.get('X-Stems') ?? 'drums,bass,vocals,other').split(',');
    const all = new Float32Array(await res.arrayBuffer());
    if (all.length !== n * 2 * names.length) throw new Error('The stem server sent back the wrong amount of audio.');
    const out: Record<string, Stereo> = {};
    names.forEach((s, i) => {
      out[s] = [all.slice(i * 2 * n, (i * 2 + 1) * n), all.slice((i * 2 + 1) * n, (i * 2 + 2) * n)];
    });
    return out;
  } finally {
    clearInterval(poll);
  }
}

export async function splitStems(kind: 'ai' | 'quick' = 'quick', six = false) {
  if (!S.source || S.splitting) return;
  const song = S.source;
  S.splitting = true;
  S.splitKind = kind;
  emit('stemProgress', 0);
  emit('stems');
  try {
    let names: string[];
    if (kind === 'ai') {
      const stems = await aiSplit(six);
      if (S.source !== song) return;
      names = Object.keys(stems);
      const transfer = names.flatMap((s) => [stems[s][0].buffer, stems[s][1].buffer]);
      await rpc('setStems', { stems }, transfer);
      S.stemsMono = false;
    } else {
      const r = await rpc('stems', {}, [], (p) => emit('stemProgress', p));
      if (S.source !== song) return;
      names = r.names;
      S.stemsMono = r.mono;
    }
    // keep "everything else" last
    names.sort((a, b) => (a === 'other' ? 1 : b === 'other' ? -1 : 0));
    S.stemNames = names;
    S.stemKind = kind;
    for (const s of names) {
      D.stemOn[s] ??= true;
      D.stemGain[s] ??= 1;
    }
    changed();
  } finally {
    S.splitting = false;
    emit('stems');
  }
}

/* ---------- rendering ---------- */
export function buildSpec(opts: { solo?: string; normGain?: number; meter?: boolean } = {}): RenderSpec {
  const names = stemsList();
  const sources = names.length
    ? names
        .filter((s) => (opts.solo ? s === opts.solo : D.stemOn[s] && (D.stemGain[s] ?? 1) > 0))
        .map((s) => ({ name: s, gain: opts.solo ? 1 : D.stemGain[s] ?? 1, chain: D.stemFx[s] ?? [] }))
    : [{ name: 'mix', gain: 1, chain: [] }];
  const plainStems = names.length && !opts.solo && names.every((s) => D.stemOn[s] && (D.stemGain[s] ?? 1) === 1 && !(D.stemFx[s] ?? []).some((b) => b.on));
  return {
    start: D.start,
    end: D.end,
    sr: ctx.sampleRate,
    bpm: S.analysis?.bpm || 120,
    seed: D.seed,
    loop: D.loop,
    key: songKey(),
    sources: plainStems ? [{ name: 'mix', gain: 1, chain: [] }] : sources,
    main: D.main,
    finish: { gain: D.gain, fadeIn: D.fadeIn, fadeOut: D.fadeOut, normalize: D.normalize, normGain: opts.normGain },
    chop: { mode: D.chopMode, count: D.chopCount, cuts: D.cuts },
    sliceFx: D.sliceFx,
    meter: opts.meter ?? true,
  };
}

let inflight: Promise<void> | null = null;
let dirty = false;
let renderTimer = 0;
export function requestRender(): Promise<void> {
  clearTimeout(renderTimer);
  return new Promise((res) => {
    renderTimer = window.setTimeout(() => res(kick()), 90);
  });
}
async function kick(): Promise<void> {
  if (inflight) {
    dirty = true;
    return inflight;
  }
  inflight = (async () => {
    do {
      dirty = false;
      await renderOnce();
    } while (dirty);
  })();
  try {
    await inflight;
  } finally {
    inflight = null;
  }
}

async function renderOnce() {
  if (!S.source || !S.analysis) return;
  S.rendering = true;
  emit('rendering');
  const spec = buildSpec();
  const usesAi = [...spec.main, ...spec.sources.flatMap((s) => s.chain)].some((b) => b.on && b.type === 'ai');
  let poll = 0;
  if (usesAi) {
    poll = window.setInterval(async () => {
      try {
        const j = await (await fetch(`${AI_URL}/progress`)).json();
        if (j.task) status(`${j.task} ${Math.round(j.p * 100)}%`);
      } catch {
        /* ignore */
      }
    }, 1000);
  }
  try {
    const r = await rpc<RenderResult>('render', spec);
    S.result = r;
    const buf = ctx.createBuffer(2, Math.max(1, r.L.length), ctx.sampleRate);
    buf.getChannelData(0).set(r.L);
    buf.getChannelData(1).set(r.R);
    S.buf = buf;
    if (D.order.length !== r.slices.length || D.order.some((i) => i >= r.slices.length)) {
      D.order = r.slices.map((_, i) => i);
    }
    if (S.selSlice >= r.slices.length) S.selSlice = -1;
    status(r.warnings.join(' '));
    emit('rendered');
    if (S.playing) swap();
  } catch (e) {
    console.error('render failed', e);
    status(`Rendering failed: ${e instanceof Error ? e.message : e}`);
  } finally {
    clearInterval(poll);
    S.rendering = false;
    emit('rendering');
  }
}

/* ---------- flips ---------- */
export interface Seg {
  at: number;
  src: number;
  len: number;
}
export const isIdentity = (order: number[]) => order.every((v, i) => v === i);
export function sliceBounds(slices: number[], n: number, i: number): [number, number] {
  return [slices[i], i + 1 < slices.length ? slices[i + 1] : n];
}

function place(out: Stereo, st: Stereo, src: number, len: number, at: number, sr: number) {
  const fade = Math.min(Math.round(sr * 0.0015), len >> 1);
  for (let c = 0; c < 2; c++) {
    const d = out[c];
    const s = st[c];
    for (let i = 0; i < len && at + i < d.length; i++) {
      let g = 1;
      if (i < fade) g = i / fade;
      else if (i >= len - fade) g = (len - 1 - i) / fade;
      d[at + i] += s[src + i] * g;
    }
  }
}

export function buildOrderFlip(st: Stereo, slices: number[], order: number[]): { st: Stereo; map: Seg[] } {
  const n = st[0].length;
  const map: Seg[] = [];
  let total = 0;
  for (const i of order) {
    const [a, b] = sliceBounds(slices, n, i);
    map.push({ at: total, src: a, len: b - a });
    total += b - a;
  }
  const out: Stereo = [new Float32Array(total), new Float32Array(total)];
  for (const m of map) place(out, st, m.src, m.len, m.at, ctx.sampleRate);
  return { st: out, map };
}

/** Trigger the slices on the hits of the loaded drum loop (or an eighth-note grid without one). */
export function buildGrooveFlip(st: Stereo, slices: number[], order: number[]): { st: Stereo; map: Seg[] } {
  const sr = ctx.sampleRate;
  const n = st[0].length;
  let hits: number[];
  let loopLen: number;
  if (S.drum && S.drum.hits.length) {
    hits = S.drum.hits;
    loopLen = S.drum.buffer.duration;
  } else {
    const eighth = 30 / Math.max(30, P.targetBpm);
    loopLen = eighth * 16;
    hits = Array.from({ length: 16 }, (_, i) => i * eighth);
  }
  const reps = Math.min(4, Math.max(1, Math.ceil(order.length / hits.length)));
  const total = Math.round(loopLen * reps * sr);
  const out: Stereo = [new Float32Array(total), new Float32Array(total)];
  const map: Seg[] = [];
  let k = 0;
  for (let r = 0; r < reps; r++) {
    hits.forEach((h, i) => {
      const at = Math.round((r * loopLen + h) * sr);
      const next = Math.round((r * loopLen + (i + 1 < hits.length ? hits[i + 1] : loopLen)) * sr);
      const idx = order[k++ % order.length];
      const [a, b] = sliceBounds(slices, n, idx);
      const len = Math.min(b - a, D.ring ? total - at : next - at);
      if (len <= 0) return;
      map.push({ at, src: a, len });
      place(out, st, a, len, at, sr);
    });
  }
  let peak = 0;
  for (const c of out) for (let i = 0; i < total; i++) peak = Math.max(peak, Math.abs(c[i]));
  if (peak > 0.999) for (const c of out) for (let i = 0; i < total; i++) c[i] *= 0.999 / peak;
  return { st: out, map };
}

export function currentFlip(st: Stereo, slices: number[]) {
  return D.flipMode === 'groove' ? buildGrooveFlip(st, slices, D.order) : buildOrderFlip(st, slices, D.order);
}

/** Order the slices so each one is followed by something that sounds like what naturally came next. */
export function smartShuffle(rng: Rng = Math.random) {
  const r = S.result;
  if (!r || r.slices.length < 3) return;
  const sr = ctx.sampleRate;
  const N = 2048;
  const fft = new FFT(N);
  const n = r.L.length;
  const NB = 12;
  const feats = r.slices.map((_, i) => {
    const [a, b] = sliceBounds(r.slices, n, i);
    const v = new Float64Array(NB * 2);
    for (const [part, at] of [
      [0, a],
      [1, Math.max(a, Math.floor((a + b) / 2) - N / 2)],
    ]) {
      const re = new Float64Array(N);
      const im = new Float64Array(N);
      for (let j = 0; j < N && at + j < b; j++) re[j] = (r.L[at + j] + r.R[at + j]) * (0.5 - 0.5 * Math.cos((2 * Math.PI * j) / N));
      fft.transform(re, im);
      for (let k = 1; k < N / 2; k++) {
        const f = (k * sr) / N;
        if (f < 40) continue;
        const band = Math.min(NB - 1, Math.floor((Math.log(f / 40) / Math.log(sr / 2 / 40)) * NB));
        v[part * NB + band] += re[k] * re[k] + im[k] * im[k];
      }
    }
    for (let k = 0; k < v.length; k++) v[k] = Math.log(v[k] + 1e-9);
    return v;
  });
  const dist = (x: Float64Array, y: Float64Array) => {
    let s = 0;
    for (let k = 0; k < x.length; k++) s += (x[k] - y[k]) ** 2;
    return Math.sqrt(s);
  };
  const count = r.slices.length;
  const all: number[] = [];
  for (let i = 0; i < count; i++) for (let j = 0; j < count; j++) if (i !== j) all.push(dist(feats[i], feats[j]));
  all.sort((a, b) => a - b);
  const T = all[Math.floor(all.length / 4)] || 1;
  const used = new Array(count).fill(0);
  const seq = [0];
  used[0] = 1;
  while (seq.length < count) {
    const cur = seq[seq.length - 1];
    const target = feats[(cur + 1) % count];
    const w = feats.map((f, j) => (j === cur || used[j] >= 2 ? 0 : Math.exp(-dist(f, target) / T) * (used[j] ? 0.3 : 1)));
    const sum = w.reduce((s, x) => s + x, 0);
    let pick = (cur + 1) % count;
    if (sum > 0) {
      let t = rng() * sum;
      for (let j = 0; j < count; j++) {
        t -= w[j];
        if (t <= 0) {
          pick = j;
          break;
        }
      }
    }
    seq.push(pick);
    used[pick]++;
  }
  D.order = seq;
}

/* ---------- playback ---------- */
interface Voice {
  node: AudioBufferSourceNode;
  gain: GainNode;
}
let voice: Voice | null = null;
let refNode: AudioBufferSourceNode | null = null;
let t0 = 0;
let playDur = 0;
let playLoop = false;
let flipMap: Seg[] | null = null;
let sliceOnly = false;

function clickBuffer(): AudioBuffer {
  const sr = ctx.sampleRate;
  const beat = 60 / Math.max(30, P.targetBpm);
  const len = Math.round(beat * 4 * sr);
  const buf = ctx.createBuffer(1, len, sr);
  const d = buf.getChannelData(0);
  for (let b = 0; b < 4; b++) {
    const a = Math.round(b * beat * sr);
    const f = b === 0 ? 1600 : 1000;
    for (let i = 0; i < sr * 0.03 && a + i < len; i++) {
      d[a + i] = Math.sin((2 * Math.PI * f * i) / sr) * Math.exp((-i / sr) * 120) * 0.6;
    }
  }
  return buf;
}

function killVoice(v: Voice | null, fade = 0) {
  if (!v) return;
  v.node.onended = null;
  const end = ctx.currentTime + fade;
  if (fade > 0) {
    v.gain.gain.setValueAtTime(v.gain.gain.value, ctx.currentTime);
    v.gain.gain.linearRampToValueAtTime(0, end);
  }
  try {
    v.node.stop(end + 0.01);
  } catch {
    /* already stopped */
  }
  setTimeout(() => v.gain.disconnect(), (fade + 0.1) * 1000);
}

export function stop() {
  killVoice(voice, 0.01);
  voice = null;
  if (refNode) {
    try {
      refNode.stop();
    } catch {
      /* already stopped */
    }
    refNode.disconnect();
    refNode = null;
  }
  if (S.playing) {
    S.playing = false;
    emit('play');
  }
}

function startVoice(buf: AudioBuffer, loop: boolean, offset: number, dur: number | undefined, fadeIn: number, when: number) {
  const node = ctx.createBufferSource();
  node.buffer = buf;
  node.loop = loop;
  const gain = ctx.createGain();
  node.connect(gain).connect(master);
  if (fadeIn > 0) {
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(1, when + fadeIn);
  }
  if (dur !== undefined) node.start(when, offset, dur);
  else node.start(when, offset);
  const v = { node, gain };
  node.onended = () => {
    if (voice === v) stop();
  };
  return v;
}

function playBuffer(mode: 'sample' | 'flip'): AudioBuffer | null {
  if (!S.buf || !S.result) return null;
  flipMap = null;
  if (mode !== 'flip') return S.buf;
  const f = currentFlip([S.result.L, S.result.R], S.result.slices);
  const buf = ctx.createBuffer(2, Math.max(1, f.st[0].length), ctx.sampleRate);
  buf.getChannelData(0).set(f.st[0]);
  buf.getChannelData(1).set(f.st[1]);
  flipMap = f.map;
  return buf;
}

export function play(mode: 'sample' | 'flip' = S.playMode) {
  const buf = playBuffer(mode);
  if (!buf) return;
  stop();
  void ctx.resume();
  S.playMode = mode;
  sliceOnly = false;
  const when = ctx.currentTime + 0.04;
  voice = startVoice(buf, D.loop, 0, undefined, 0, when);
  t0 = when;
  playDur = buf.duration;
  playLoop = D.loop;
  const ref = S.refMode === 'click' ? clickBuffer() : S.refMode === 'drums' ? S.drum?.buffer : null;
  if (ref) {
    refNode = ctx.createBufferSource();
    refNode.buffer = ref;
    refNode.loop = true;
    refNode.connect(refGain);
    refNode.start(when);
  }
  S.playing = true;
  emit('play');
}

/** New render arrived while playing: carry on from the same spot with a short crossfade. */
function swap() {
  if (!voice || sliceOnly) return;
  const buf = playBuffer(S.playMode);
  if (!buf) return;
  const now = ctx.currentTime + 0.02;
  let pos = now - t0;
  if (playLoop) pos %= playDur;
  const scale = buf.duration / playDur;
  pos = Math.min(buf.duration - 0.01, Math.max(0, pos * (Number.isFinite(scale) ? scale : 1)));
  killVoice(voice, 0.03);
  voice = startVoice(buf, D.loop, pos, undefined, 0.03, now);
  t0 = now - pos;
  playDur = buf.duration;
  playLoop = D.loop;
}

export function playSlice(i: number) {
  if (!S.buf || !S.result) return;
  stop();
  void ctx.resume();
  flipMap = null;
  sliceOnly = true;
  const sr = ctx.sampleRate;
  const [a, b] = sliceBounds(S.result.slices, S.result.L.length, i);
  const when = ctx.currentTime + 0.02;
  voice = startVoice(S.buf, false, a / sr, (b - a) / sr, 0, when);
  t0 = when - a / sr;
  playDur = b / sr;
  playLoop = false;
  S.playing = true;
  emit('play');
}

export function setLoopLive() {
  if (voice && S.playing) play();
}

/** Position in the finished sample, in seconds, or -1 when nothing is playing. */
export function playhead(): number {
  if (!S.playing || !voice) return -1;
  let pos = ctx.currentTime - t0;
  if (pos < 0) return 0;
  if (playLoop) pos %= playDur;
  else if (pos > playDur) return -1;
  if (flipMap) {
    const x = pos * ctx.sampleRate;
    const seg = flipMap.find((m) => x >= m.at && x < m.at + m.len);
    return seg ? (seg.src + (x - seg.at)) / ctx.sampleRate : -1;
  }
  return pos;
}

/* ---------- selection ---------- */
export function setRegion(a: number, b: number, record = true) {
  if (!S.source) return;
  const d = S.source.duration;
  const len = Math.min(d, Math.max(0.02, b - a));
  a = Math.max(0, Math.min(d - len, a));
  D.start = a;
  D.end = a + len;
  emit('region');
  if (record) changed();
}

export function snapTime(t: number): number {
  const T = beatLen();
  if (!P.snap || !T || !S.analysis) return t;
  return S.analysis.beatOffset + Math.round((t - S.analysis.beatOffset) / T) * T;
}

interface LoopCand {
  start: number;
  score: number;
}
function loopCandidates(bars: number): { list: LoopCand[]; len: number } {
  const an = S.analysis;
  const src = S.source;
  if (!an || !src || an.bpm <= 0) return { list: [], len: 0 };
  const T = 60 / an.bpm;
  const len = bars * 4 * T;
  const { env, rate, offset } = an;
  const w = Math.round(2 * T * rate);
  const list: LoopCand[] = [];
  const k0 = Math.ceil((0.001 - an.barOffset) / T);
  for (let k = k0; ; k++) {
    const start = an.barOffset + k * T;
    if (start + len > src.duration) break;
    const a = Math.round((start - offset) * rate);
    const b = Math.round((start + len - offset) * rate);
    let sxy = 0;
    let sxx = 1e-9;
    let syy = 1e-9;
    let energy = 0;
    for (let i = 0; i < w; i++) {
      const x = env[a + i] ?? 0;
      const y = env[b + i] ?? 0;
      sxy += x * y;
      sxx += x * x;
      syy += y * y;
    }
    for (let i = a; i < b; i += 4) energy += env[i] ?? 0;
    const density = (energy * 4) / Math.max(1, b - a);
    if (density < 0.004) continue;
    let attack = 0;
    for (let i = -2; i <= 2; i++) attack = Math.max(attack, env[a + i] ?? 0);
    const onBar = ((k % 4) + 4) % 4 === 0 ? 0.3 : 0;
    list.push({ start, score: sxy / Math.sqrt(sxx * syy) + 0.35 * attack + onBar });
  }
  return { list, len };
}

/** Pick a loop that starts on a beat and comes back around cleanly. */
export function findLoop(mode: 'best' | 'near' | 'any', bars = P.bars, rng: Rng = Math.random, record = true): boolean {
  const { list, len } = loopCandidates(bars);
  if (!S.source) return false;
  if (!list.length) {
    if (mode === 'best') setRegion(0, Math.min(S.source.duration, 8), record);
    return false;
  }
  let pick: LoopCand;
  if (mode === 'near') {
    const near = list.filter((c) => c.start >= D.start - len && c.start <= D.end);
    const pool = near.length ? near : list;
    pick = pool.reduce((a, b) => (b.score > a.score ? b : a));
  } else if (mode === 'any') {
    const sorted = [...list].sort((a, b) => b.score - a.score);
    const top = sorted.slice(0, Math.max(1, Math.ceil(sorted.length / 3)));
    const others = top.filter((c) => Math.abs(c.start - D.start) > 0.01);
    const pool = others.length ? others : top;
    pick = pool[Math.floor(rng() * pool.length)];
  } else {
    pick = list.reduce((a, b) => (b.score > a.score ? b : a));
  }
  D.loop = true;
  setRegion(pick.start, pick.start + len, record);
  return true;
}

/* ---------- beat matching (works on the first Pitch and speed block) ---------- */
function speedBlock(): Block {
  let b = D.main.find((x) => x.type === 'pitch' && x.on);
  if (!b) {
    b = makeBlock('pitch');
    D.main.unshift(b);
    emit('doc');
  }
  return b;
}
function otherSpeed(b: Block) {
  return chainSpeed(D.main.filter((x) => x !== b));
}

export function matchTempo(): boolean {
  const bpm = S.analysis?.bpm ?? 0;
  if (!bpm || !P.targetBpm) return false;
  const b = speedBlock();
  let r = P.targetBpm / (bpm * otherSpeed(b));
  while (r > Math.SQRT2) r /= 2;
  while (r < Math.SQRT1_2) r *= 2;
  b.p.speed = r;
  b.p.linked = false;
  emit('doc');
  changed();
  return true;
}

export function fitBars(): boolean {
  if (!P.targetBpm) return false;
  const want = (P.bars * 240) / P.targetBpm;
  const b = speedBlock();
  const r = (D.end - D.start) / want / otherSpeed(b);
  if (r < 0.5 || r > 2) return false;
  b.p.speed = r;
  b.p.linked = false;
  emit('doc');
  changed();
  return true;
}

/* ---------- crate ---------- */
let crateSeq = 0;
function peakOf(st: Stereo) {
  let p = 0;
  for (const c of st) for (let i = 0; i < c.length; i++) p = Math.max(p, Math.abs(c[i]));
  return p;
}

export async function bounce(name: string, withStems: boolean): Promise<CrateItem | null> {
  const r = S.result;
  if (!r || !S.source) return null;
  const sr = ctx.sampleRate;
  const full: Stereo = [r.L.slice(), r.R.slice()];
  const slices = [...r.slices];
  const flip = D.flipMode === 'groove' || !isIdentity(D.order) ? currentFlip(full, slices).st : null;
  let stems: Record<string, Stereo> | null = null;
  if (withStems && S.stemNames) {
    stems = {};
    for (const s of S.stemNames) {
      if (!D.stemOn[s]) continue;
      status(`Rendering the ${STEM_LABEL[s] ?? s} stem…`);
      const one = await rpc<RenderResult>('render', buildSpec({ solo: s, normGain: r.normGain, meter: false }));
      const st: Stereo = [one.L, one.R];
      if (peakOf(st) < 1e-4) continue;
      stems[s] = st;
    }
    status('');
  }
  const an = S.analysis;
  const chainText = (label: string, ch: Block[]) => (ch.length ? [`${label}:`, ...ch.map((b) => `  ${describe(b)}`)] : []);
  const used = S.stemNames
    ? S.stemNames.filter((s) => D.stemOn[s] && (D.stemGain[s] ?? 1) > 0).map((s) => `${STEM_LABEL[s] ?? s} ${Math.round((D.stemGain[s] ?? 1) * 100)}%`).join(', ')
    : 'full mix';
  const sliceText = Object.entries(D.sliceFx)
    .filter(([, f]) => !sliceIsPlain(f))
    .map(([i, f]) => {
      const bits = [];
      if (f.semis) bits.push(`${f.semis > 0 ? '+' : ''}${f.semis} st`);
      if (f.length !== 1) bits.push(`length ${Math.round(f.length * 100)}%`);
      if (f.gain) bits.push(`${f.gain} dB`);
      if (f.repeat > 1) bits.push(`repeat ×${f.repeat}`);
      if (f.reverse) bits.push('reversed');
      if (f.mute) bits.push('muted');
      return `  Slice ${+i + 1}: ${bits.join(', ')}`;
    });
  const info = [
    `Sample: ${name}`,
    `Source: ${S.source.name}`,
    `Taken from: ${D.start.toFixed(3)} s to ${D.end.toFixed(3)} s`,
    `Length: ${(full[0].length / sr).toFixed(3)} s`,
    an ? `Tempo: ${effBpm().toFixed(1)} BPM (source ${an.bpm} BPM)` : '',
    an?.key ? `Key: ${keyNow()} (source ${an.key})` : '',
    `Stems: ${used}`,
    ...(S.stemNames ?? []).flatMap((s) => chainText(`${STEM_LABEL[s] ?? s} effects`, (D.stemFx[s] ?? []).filter((b) => b.on))),
    ...chainText('Effects on the whole sample', D.main),
    `Finish: level ${D.gain} dB, fade in ${D.fadeIn} ms, fade out ${D.fadeOut} ms${D.normalize ? ', normalized' : ''}`,
    `Slices: ${slices.length} (${D.chopMode})`,
    ...(sliceText.length ? ['Slice changes:', ...sliceText] : []),
    flip ? `Flip: ${D.flipMode === 'groove' ? `locked to ${S.drum ? S.drum.name : 'an eighth-note grid'}, ` : ''}order ${D.order.map((i) => i + 1).join(' ')}` : '',
    r.meter ? `Changed from source: ${Math.round(r.meter.changed * 100)}%` : '',
    `Seed: ${D.seed}`,
  ]
    .filter(Boolean)
    .join('\r\n');
  return { id: ++crateSeq, name, sr, full, slices, flip, stems, info };
}

let previewNode: AudioBufferSourceNode | null = null;
export function previewItem(item: CrateItem) {
  stop();
  previewNode?.stop();
  void ctx.resume();
  const buf = ctx.createBuffer(2, item.full[0].length, item.sr);
  buf.getChannelData(0).set(item.full[0]);
  buf.getChannelData(1).set(item.full[1]);
  const n = ctx.createBufferSource();
  n.buffer = buf;
  n.connect(ctx.destination);
  n.start();
  previewNode = n;
}

/* ---------- slices ---------- */
export function sliceFx(i: number) {
  return (D.sliceFx[i] ??= { ...SLICE_DEFAULT });
}

/** A marker was dragged in the finished sample: turn that into a hand-placed cut. */
export function moveCut(i: number, finalPos: number) {
  const r = S.result;
  if (!r) return;
  const n = r.L.length;
  let j = 0;
  for (let k = 0; k < r.slices.length; k++) if (r.slices[k] <= finalPos) j = k;
  const [fa, fb] = sliceBounds(r.slices, n, j);
  const [ba, bb] = sliceBounds(r.cuts, r.bodyLen, j);
  const body = ba + ((finalPos - fa) / Math.max(1, fb - fa)) * (bb - ba);
  const cuts = r.cuts.map((c) => c / r.bodyLen);
  const lo = (i > 0 ? cuts[i - 1] : 0) + 0.002;
  const hi = (i + 1 < cuts.length ? cuts[i + 1] : 1) - 0.002;
  cuts[i] = Math.max(lo, Math.min(hi, body / r.bodyLen));
  D.chopMode = 'manual';
  D.cuts = cuts;
  changed();
  emit('doc');
}

export function addBlock(target: string, type: Block['type']) {
  const b = makeBlock(type);
  if (type === 'ai' && S.ai.models.length && !S.ai.models.includes(b.p.model as string)) b.p.model = S.ai.models[0];
  chainFor(target).push(b);
  changed();
  return b;
}

export { DEFS };
