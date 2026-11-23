import { buildChain, buildTabs, setTarget } from './chainui';
import { crate, exportZip, uniqueName } from './crate';
import { makeDemo } from './demo';
import {
  D,
  P,
  S,
  aiCheck,
  beatLen,
  bounce,
  canRedo,
  canUndo,
  changed,
  chainFor,
  ctx,
  effBpm,
  emit,
  findLoop,
  fitBars,
  keyNow,
  loadCorpus,
  loadDrums,
  loadFile,
  loadStereo,
  matchTempo,
  on,
  play,
  playSlice,
  playhead,
  previewItem,
  redo,
  setLoopLive,
  setRegion,
  setSongBpm,
  sliceFx,
  slot,
  slots,
  smartShuffle,
  splitStems,
  status,
  stop,
  undo,
} from './engine';
import { evolve, surprise } from './random';
import { SLICE_DEFAULT, STEM_LABEL, sliceIsPlain } from './state';
import type { Doc, SliceFx } from './state';
import { SampleView, SourceView } from './waves';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const clock = (t: number) => {
  const m = Math.floor(t / 60);
  return `${m}:${(t - m * 60).toFixed(2).padStart(5, '0')}`;
};
const signed = (v: number, unit: string, digits = 0) => `${v > 0 ? '+' : ''}${v.toFixed(digits)} ${unit}`;

/* ---------- what kind of device is this ---------- */
const ua = navigator.userAgent;
/** iPhone or iPad (an iPad says it is a Mac, but a Mac has no touch screen) */
const isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
/** phone or tablet: no local AI helper, no file drag and drop, no keyboard */
const isMobile = isIOS || /Android/.test(ua);
const isStandalone =
  matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
document.documentElement.classList.toggle('mobile', isMobile);

const srcView = new SourceView($<HTMLCanvasElement>('srcWave'));
const smpView = new SampleView($<HTMLCanvasElement>('smpWave'));

/* ---------- simple controls bound to the sample (data-doc) or to settings (data-set) ---------- */
type Ctl = HTMLInputElement | HTMLSelectElement;
const docCtls = [...document.querySelectorAll<Ctl>('[data-doc]')];
const setCtls = [...document.querySelectorAll<Ctl>('[data-set]')];
const DOC_FMT: Record<string, (v: number) => string> = {
  gain: (v) => signed(v, 'dB', 1),
  fadeIn: (v) => `${v} ms`,
  fadeOut: (v) => `${v} ms`,
  chopCount: (v) => String(v),
};
const DOC_DEFAULT: Partial<Doc> = { gain: 0, fadeIn: 0, fadeOut: 0, chopCount: 8 };

function readCtl(el: Ctl): number | boolean | string {
  if (el instanceof HTMLInputElement && el.type === 'checkbox') return el.checked;
  if (el instanceof HTMLSelectElement && isNaN(+el.value)) return el.value;
  return parseFloat(el.value);
}
function writeCtl(el: Ctl, v: unknown, fmt?: (v: number) => string) {
  if (el instanceof HTMLInputElement && el.type === 'checkbox') el.checked = !!v;
  else if (document.activeElement !== el || el.type === 'range') el.value = String(v);
  const out = el.parentElement?.querySelector('output');
  if (out && fmt) out.textContent = fmt(v as number);
}

for (const el of docCtls) {
  const key = el.dataset.doc as keyof Doc;
  el.addEventListener(el instanceof HTMLSelectElement || el.type === 'checkbox' ? 'change' : 'input', () => {
    const v = readCtl(el);
    if (typeof v === 'number' && !isFinite(v)) return;
    (D as any)[key] = v;
    if (key === 'chopCount' && D.chopMode === 'manual') D.chopMode = 'equal';
    if (key === 'chopMode' || key === 'chopCount') {
      D.sliceFx = {};
      S.selSlice = -1;
    }
    if (key === 'flipMode' || key === 'ring') {
      if (key === 'flipMode' && v === 'groove' && !S.drum) status('No drum loop loaded, so the slices play on an eighth-note grid at your drum tempo.');
      if (S.playing && S.playMode === 'flip') play('flip');
      emit('history');
    }
    if (key === 'loop') setLoopLive();
    changed();
    refresh();
  });
  if (el instanceof HTMLInputElement && el.type === 'range') {
    if (!isMobile) el.title = 'Double-click to reset';
    el.addEventListener('dblclick', () => {
      if (key in DOC_DEFAULT) {
        (D as any)[key] = DOC_DEFAULT[key];
        changed();
        refresh();
      }
    });
  }
}
for (const el of setCtls) {
  const key = el.dataset.set as keyof typeof P;
  el.addEventListener(el instanceof HTMLSelectElement || el.type === 'checkbox' ? 'change' : 'input', () => {
    const v = readCtl(el);
    if (typeof v === 'number' && !isFinite(v)) return;
    (P as any)[key] = v;
    if (key === 'targetBpm') {
      S.targetTouched = true;
      if (S.playing && S.refMode === 'click') play();
      if (D.flipMode === 'groove' && !S.drum && S.playing && S.playMode === 'flip') play('flip');
    }
    refresh();
  });
}

/* ---------- readouts ---------- */
function refresh() {
  for (const el of docCtls) writeCtl(el, D[el.dataset.doc as keyof Doc], DOC_FMT[el.dataset.doc!]);
  for (const el of setCtls) writeCtl(el, P[el.dataset.set as keyof typeof P]);
  $('ringWrap').hidden = D.flipMode !== 'groove';

  const src = S.source;
  const an = S.analysis;
  if (!src) return;
  $('infoName').textContent = src.name;
  $('infoDur').textContent = clock(src.duration);
  $('infoBpm').textContent = an ? `${an.bpm} BPM` : '';
  $('infoKey').textContent = an?.key ?? '';
  const sb = $<HTMLInputElement>('songBpm');
  if (document.activeElement !== sb) sb.value = an ? String(an.bpm) : '';

  const len = D.end - D.start;
  const T = beatLen();
  const beats = T ? len / T : 0;
  const beatTxt = T ? `   ${Number.isInteger(+beats.toFixed(2)) ? beats.toFixed(0) : beats.toFixed(2)} beats` : '';
  $('regionRead').textContent = `Selection ${clock(D.start)} to ${clock(D.end)}   ${len.toFixed(2)} s${beatTxt}`;

  const r = S.result;
  if (r) {
    const parts = [`Sample ${(r.L.length / ctx.sampleRate).toFixed(2)} s`];
    if (an?.bpm) parts.push(`${effBpm().toFixed(1)} BPM`);
    if (an?.key) parts.push(keyNow());
    parts.push(`${r.slices.length} slices`);
    if (S.rendering) parts.push('updating…');
    $('sampleRead').textContent = parts.join('   ');
  } else $('sampleRead').textContent = 'Building the sample…';
  const m = r?.meter;
  $('meter').hidden = !m;
  if (m) {
    const pct = Math.round(m.changed * 100);
    ($('meter').querySelector('i') as HTMLElement).style.width = `${pct}%`;
    $('meterText').textContent = `Changed ${pct}%`;
    $('meter').title = `How far this is from the original section. Tone ${Math.round(m.timbre * 100)}%, harmony ${Math.round(m.harmony * 100)}%, rhythm ${Math.round(m.rhythm * 100)}% different.`;
  }

  $('modeSample').setAttribute('aria-pressed', String(S.playMode === 'sample'));
  $('modeFlip').setAttribute('aria-pressed', String(S.playMode === 'flip'));
  $('btnPlay').textContent = S.playing ? 'Stop' : 'Play';
  $<HTMLSelectElement>('refMode').value = S.refMode;
  $('drumName').textContent = S.drum
    ? `${S.drum.name} at ${S.drum.bpm} BPM, ${S.drum.hits.length} hits`
    : 'Type your drum tempo, tap it, or load the drum loop itself.';
  const seedEl = $<HTMLInputElement>('seed');
  if (document.activeElement !== seedEl) seedEl.value = String(D.seed);
  $<HTMLButtonElement>('btnUndo').disabled = !canUndo();
  $<HTMLButtonElement>('btnRedo').disabled = !canRedo();
  $('slotA').setAttribute('aria-pressed', String(!!slots[0]));
  $('slotB').setAttribute('aria-pressed', String(!!slots[1]));

  const nameEl = $<HTMLInputElement>('crateName');
  if (!nameTouched && document.activeElement !== nameEl) nameEl.value = defaultName();
}

let nameTouched = false;
function defaultName(): string {
  if (!S.source) return 'sample';
  const bits = [S.source.name.slice(0, 28)];
  if (S.analysis?.bpm) bits.push(`${Math.round(effBpm())}bpm`);
  const k = keyNow();
  if (k) bits.push(k.replace(' major', 'maj').replace(' minor', 'min').replace('♯', 's').replace('♭', 'b'));
  return uniqueName(bits.join('_'));
}

/* ---------- stems ---------- */
async function checkAi() {
  // The AI helper is a program on a computer. A phone has none, and asking would only
  // make the browser show a "look for devices on your network" prompt.
  if (isMobile) return;
  const was = S.ai.state;
  const now = await aiCheck();
  if (now !== was) buildStems();
  if (now === 'loading') setTimeout(checkAi, 2000);
}
function buildStems() {
  const rows = $('stemRows');
  const aiBtn = $<HTMLButtonElement>('btnSplitAi');
  const quickBtn = $<HTMLButtonElement>('btnSplit');
  const ai = S.ai.state;
  quickBtn.hidden = S.splitting;
  aiBtn.hidden = S.splitting || isMobile;
  $('sixWrap').hidden = S.splitting || isMobile || ai !== 'ready';
  quickBtn.classList.toggle('hot', isMobile);
  aiBtn.disabled = ai !== 'ready';
  aiBtn.textContent = ai === 'loading' ? 'AI model loading…' : S.stemNames && S.stemKind === 'ai' ? 'Split with AI again' : 'Split with AI';
  quickBtn.textContent = S.stemNames && S.stemKind === 'quick' ? 'Quick split again' : 'Quick split';
  $('splitProg').hidden = !S.splitting;
  rows.hidden = !S.stemNames;
  const mins = S.source ? Math.max(1, Math.round((S.source.duration * 1.2) / 60)) : 1;
  const note = $('stemNote');
  if (S.splitting) {
    note.textContent =
      S.splitKind === 'ai'
        ? `Splitting with Demucs. Expect about ${mins} minute${mins > 1 ? 's' : ''} for this song. You can keep working meanwhile.`
        : 'Splitting. A full song can take up to a minute.';
    return;
  }
  if (!S.stemNames) {
    note.textContent = isMobile
      ? 'Pull the song apart into drums, bass, vocals and everything else, then sample only the parts you want. A full song can take a minute or two on a phone. The cleaner AI split needs Flipside on a computer.'
      : ai === 'off'
        ? 'Pull the song apart into drums, bass, vocals and everything else. The AI helper is not running, so only the quick split is available. To switch it on, run ai_stems.bat (Windows) or ai_stems.command (Mac) from the Flipside folder.'
        : `Pull the song apart into drums, bass, vocals and everything else. AI gives clean stems and takes about ${mins} minute${mins > 1 ? 's' : ''} for this song. Quick is rougher and takes seconds.`;
    return;
  }
  note.textContent =
    S.stemKind === 'ai'
      ? 'AI stems (Demucs). Switch stems off, balance them, or give one its own effects.'
      : S.stemsMono
        ? 'Quick stems. This file is mono, so the vocal stem is empty: the quick split finds vocals by their stereo position. The AI split does not have that limit.'
        : 'Quick stems. Switch stems off, balance them, or give one its own effects.';
  rows.innerHTML = S.stemNames
    .map((s) => {
      const n = chainFor(s).filter((b) => b.on).length;
      return `<div class="stem ${D.stemOn[s] ? '' : 'off'}" style="--c:var(--stem-${s})">
      <button data-stem="${s}" aria-pressed="${D.stemOn[s]}" aria-label="${STEM_LABEL[s] ?? s} on or off"></button>
      <span>${STEM_LABEL[s] ?? s}</span>
      <input type="range" data-stemgain="${s}" min="0" max="150" value="${Math.round((D.stemGain[s] ?? 1) * 100)}" aria-label="${STEM_LABEL[s] ?? s} level" />
      <button class="btn small fxlink" data-stemfx="${s}">Effects${n ? ` (${n})` : ''}</button>
    </div>`;
    })
    .join('');
}
$('stemRows').addEventListener('click', (e) => {
  const fx = (e.target as HTMLElement).closest<HTMLElement>('[data-stemfx]');
  if (fx) {
    setTarget(fx.dataset.stemfx!);
    document.querySelector('.fxmod')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-stem]');
  if (!b) return;
  const s = b.dataset.stem!;
  D.stemOn[s] = !D.stemOn[s];
  buildStems();
  changed();
});
$('stemRows').addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement;
  const s = el.dataset.stemgain;
  if (!s) return;
  D.stemGain[s] = +el.value / 100;
  changed();
});
$('btnSplit').onclick = () => splitStems('quick').catch((e) => status(String(e)));
$('btnSplitAi').onclick = () =>
  splitStems('ai', $<HTMLInputElement>('sixStems').checked).catch((e) => {
    status(`AI split failed: ${e.message ?? e}`);
    void checkAi();
  });
on('stemProgress', (p: number) => ($<HTMLProgressElement>('splitProg').value = p));
on('stems', () => {
  buildStems();
  buildTabs();
});
on('ai', buildStems);
on('chainEdited', buildStems);

/* ---------- pads, slice editor and flip order ---------- */
const KEYS = '1234567890qwertyuiopasdfghjklzxcvbnm';
let lastPad = -1;
function buildPads() {
  lastPad = -1;
  const r = S.result;
  const slices = r?.slices ?? [];
  $('pads').innerHTML = slices
    .map((_, i) => {
      const note = r?.notes[i] ?? '';
      const cls = ['pad', sliceIsPlain(D.sliceFx[i]) ? '' : 'fx', i === S.selSlice ? 'sel' : ''].join(' ');
      return `<button class="${cls}" data-i="${i}">${i + 1}<small>${KEYS[i]?.toUpperCase() ?? ''}${note ? ` ${note}` : ''}</small></button>`;
    })
    .join('');
  $('order').innerHTML = D.order
    .map((s, pos) => `<span class="chip ${s !== pos ? 'moved' : ''}" data-pos="${pos}">${s + 1}</span>`)
    .join('');
  buildSliceEd();
}
const slCtls = [...document.querySelectorAll<HTMLInputElement>('[data-sl]')];
const SL_FMT: Record<string, (v: number) => string> = {
  semis: (v) => signed(v, 'st'),
  length: (v) => `${Math.round(v * 100)}%`,
  gain: (v) => signed(v, 'dB', 1),
  repeat: (v) => (v > 1 ? `×${v}` : 'Off'),
};
function buildSliceEd() {
  const i = S.selSlice;
  $('sliceEd').hidden = i < 0 || !S.result;
  if (i < 0) return;
  const f: SliceFx = D.sliceFx[i] ?? SLICE_DEFAULT;
  $('sliceTitle').textContent = `Slice ${i + 1}${S.result?.notes[i] ? `, ${S.result.notes[i]}` : ''}`;
  for (const el of slCtls) {
    const k = el.dataset.sl as keyof SliceFx;
    const v = f[k];
    if (el.type === 'checkbox') el.checked = !!v;
    else el.value = el.dataset.log ? String(Math.round((1000 * Math.log((v as number) / 0.5)) / Math.log(4))) : String(v);
    const out = el.parentElement?.querySelector('output');
    if (out) out.textContent = SL_FMT[k]?.(v as number) ?? '';
  }
}
for (const el of slCtls) {
  el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => {
    if (S.selSlice < 0) return;
    const f = sliceFx(S.selSlice);
    const k = el.dataset.sl as keyof SliceFx;
    if (el.type === 'checkbox') (f as any)[k] = el.checked;
    else (f as any)[k] = el.dataset.log ? 0.5 * Math.pow(4, +el.value / 1000) : +el.value;
    const out = el.parentElement?.querySelector('output');
    if (out) out.textContent = SL_FMT[k]?.((f as any)[k]) ?? '';
    changed();
  });
}
$('sliceReset').onclick = () => {
  delete D.sliceFx[S.selSlice];
  changed();
  buildPads();
};
$('sliceClose').onclick = () => {
  S.selSlice = -1;
  buildPads();
  smpView.invalidate();
};
function selectSlice(i: number) {
  S.selSlice = i;
  buildPads();
  smpView.invalidate();
}
$('pads').addEventListener('pointerdown', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('.pad');
  if (!b) return;
  const i = +b.dataset.i!;
  playSlice(i);
  if (S.selSlice !== i) selectSlice(i);
});
on('selectSlice', () => buildPads());

/* Rearranging the flip order: press a chip and slide it onto another. Done with pointer events
   so it works the same with a mouse and with a finger. A press without a slide plays the slice. */
const orderEl = $('order');
let chipDrag: null | { id: number; pos: number; x: number; y: number; moved: boolean } = null;
const chipAt = (x: number, y: number) =>
  (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>('#order .chip') ?? null;
const clearChipMarks = () => orderEl.querySelectorAll('.over, .lift').forEach((c) => c.classList.remove('over', 'lift'));
orderEl.addEventListener('pointerdown', (e) => {
  const chip = (e.target as HTMLElement).closest<HTMLElement>('.chip');
  if (!chip || chipDrag) return;
  chipDrag = { id: e.pointerId, pos: +chip.dataset.pos!, x: e.clientX, y: e.clientY, moved: false };
  orderEl.setPointerCapture(e.pointerId);
});
orderEl.addEventListener('pointermove', (e) => {
  const d = chipDrag;
  if (!d || e.pointerId !== d.id) return;
  if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 8) return;
  d.moved = true;
  clearChipMarks();
  orderEl.children[d.pos]?.classList.add('lift');
  const over = chipAt(e.clientX, e.clientY);
  if (over && +over.dataset.pos! !== d.pos) over.classList.add('over');
});
orderEl.addEventListener('pointerup', (e) => {
  const d = chipDrag;
  if (!d || e.pointerId !== d.id) return;
  chipDrag = null;
  clearChipMarks();
  if (!d.moved) {
    playSlice(D.order[d.pos]);
    return;
  }
  const chip = chipAt(e.clientX, e.clientY);
  if (!chip) return;
  const to = +chip.dataset.pos!;
  if (to === d.pos) return;
  const [m] = D.order.splice(d.pos, 1);
  D.order.splice(to, 0, m);
  orderChanged();
});
orderEl.addEventListener('pointercancel', () => {
  chipDrag = null;
  clearChipMarks();
});
function orderChanged(andPlay = false) {
  changed();
  buildPads();
  refresh();
  if (andPlay || (S.playing && S.playMode === 'flip')) play('flip');
}
$('btnShuffle').onclick = () => {
  for (let i = D.order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [D.order[i], D.order[j]] = [D.order[j], D.order[i]];
  }
  orderChanged(true);
};
$('btnSmart').onclick = () => {
  smartShuffle();
  orderChanged(true);
};
$('btnRevOrder').onclick = () => {
  D.order.reverse();
  orderChanged();
};
$('btnResetOrder').onclick = () => {
  D.order = (S.result?.slices ?? []).map((_, i) => i);
  orderChanged();
};

/* ---------- transport ---------- */
const toggle = () => (S.playing ? stop() : play());
$('btnPlay').onclick = toggle;
$('modeSample').onclick = () => {
  S.playMode = 'sample';
  S.playing ? play('sample') : refresh();
};
$('modeFlip').onclick = () => {
  S.playMode = 'flip';
  S.playing ? play('flip') : refresh();
};
$('btnSurprise').onclick = () => surprise().catch((e) => status(String(e)));
$('btnEvolve').onclick = () => evolve().catch((e) => status(String(e)));
$<HTMLInputElement>('seed').addEventListener('change', (e) => {
  const v = Math.floor(+(e.target as HTMLInputElement).value);
  if (v >= 0) surprise(v).catch((err) => status(String(err)));
});
$('btnUndo').onclick = undo;
$('btnRedo').onclick = redo;
$('slotA').onclick = (e) => slot(0, (e as MouseEvent).shiftKey);
$('slotB').onclick = (e) => slot(1, (e as MouseEvent).shiftKey);
on('history', refresh);

window.addEventListener('keydown', (e) => {
  const t = e.target as HTMLElement;
  const typing = t instanceof HTMLSelectElement || (t instanceof HTMLInputElement && t.type !== 'range' && t.type !== 'checkbox');
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !typing) {
    const k = e.key.toLowerCase();
    if (k === 'z' && !e.shiftKey) {
      e.preventDefault();
      undo();
    } else if ((k === 'z' && e.shiftKey) || k === 'y') {
      e.preventDefault();
      redo();
    }
    return;
  }
  if (typing || e.ctrlKey || e.metaKey || e.altKey || !S.result) return;
  if (e.code === 'Space') {
    e.preventDefault();
    if (t instanceof HTMLButtonElement) t.blur();
    toggle();
    return;
  }
  if (e.repeat) return;
  const i = KEYS.indexOf(e.key.toLowerCase());
  if (i >= 0 && i < S.result.slices.length) {
    playSlice(i);
    if (S.selSlice >= 0) selectSlice(i);
  }
});

/* ---------- beat match ---------- */
$<HTMLInputElement>('songBpm').addEventListener('change', (e) => void setSongBpm(+(e.target as HTMLInputElement).value));
$('bpmHalf').onclick = () => S.analysis && void setSongBpm(S.analysis.bpm / 2);
$('bpmDouble').onclick = () => S.analysis && void setSongBpm(S.analysis.bpm * 2);

let taps: number[] = [];
$('btnTap').onclick = () => {
  const now = performance.now();
  if (taps.length && now - taps[taps.length - 1] > 2000) taps = [];
  taps.push(now);
  taps = taps.slice(-7);
  if (taps.length >= 3) {
    const avg = (taps[taps.length - 1] - taps[0]) / (taps.length - 1);
    P.targetBpm = Math.round(600000 / avg) / 10;
    S.targetTouched = true;
    refresh();
  }
};
$('btnDrum').onclick = () => $('drumInput').click();
$<HTMLInputElement>('drumInput').onchange = (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) void loadDrums(f);
  (e.target as HTMLInputElement).value = '';
};
$<HTMLInputElement>('corpusInput').onchange = (e) => {
  const f = (e.target as HTMLInputElement).files?.[0];
  if (f) void loadCorpus(f);
  (e.target as HTMLInputElement).value = '';
};
on('drum', refresh);
$('btnMatch').onclick = () => {
  if (!matchTempo()) status('Set the song tempo and your drum tempo first.');
  else status('');
  refresh();
};
$('btnFit').onclick = () => {
  if (!fitBars())
    status(`That selection is too far from ${P.bars} bar${P.bars > 1 ? 's' : ''} at ${P.targetBpm} BPM. Change the selection or the bar count.`);
  else status('');
  refresh();
};
$<HTMLSelectElement>('refMode').onchange = (e) => {
  const v = (e.target as HTMLSelectElement).value as typeof S.refMode;
  if (v === 'drums' && !S.drum) {
    status('Load a drum loop first.');
    refresh();
    return;
  }
  S.refMode = v;
  if (S.playing) play();
};

/* ---------- loop finder ---------- */
const noLoop = () => status('No steady beat found here. Drag a selection by hand.');
$('btnFindLoop').onclick = () => (findLoop('near') ? status('') : noLoop());
$('btnOtherLoop').onclick = () => (findLoop('any') ? status('') : noLoop());
$('btnPrev').onclick = () => {
  const T = beatLen() || 0.25;
  setRegion(D.start - T, D.end - T);
};
$('btnNext').onclick = () => {
  const T = beatLen() || 0.25;
  setRegion(D.start + T, D.end + T);
};
$('btnHalf').onclick = () => setRegion(D.start, D.start + (D.end - D.start) / 2);
$('btnDouble').onclick = () => setRegion(D.start, D.start + (D.end - D.start) * 2);
$('btnZoomSel').onclick = () => srcView.zoomSel();
$('btnZoomAll').onclick = () => srcView.zoomAll();

/* ---------- crate ---------- */
$<HTMLInputElement>('crateName').addEventListener('input', () => (nameTouched = true));
function buildCrate() {
  $('crateList').innerHTML = crate
    .map((c) => {
      const extras = [`${(c.full[0].length / c.sr).toFixed(2)} s`, `${c.slices.length} slices`];
      if (c.flip) extras.push('flip');
      if (c.stems) extras.push(`${Object.keys(c.stems).length} stems`);
      return `<li><span class="nm">${esc(c.name)}</span><span class="meta">${extras.join(', ')}</span>
        <button class="btn small" data-act="play" data-id="${c.id}">Play</button>
        <button class="btn small" data-act="del" data-id="${c.id}">Remove</button></li>`;
    })
    .join('');
  $('crateEmpty').hidden = crate.length > 0;
  $<HTMLButtonElement>('btnZip').disabled = crate.length === 0;
  $('btnZip').textContent = crate.length ? `Export ${crate.length} sample${crate.length > 1 ? 's' : ''} as ZIP` : 'Export crate as ZIP';
}
$('btnAdd').onclick = async () => {
  const btn = $<HTMLButtonElement>('btnAdd');
  btn.disabled = true;
  try {
    const name = uniqueName($<HTMLInputElement>('crateName').value || defaultName());
    const item = await bounce(name, $<HTMLInputElement>('crateStems').checked);
    if (item) {
      crate.push(item);
      nameTouched = false;
      buildCrate();
      refresh();
      status(`Added ${name} to the crate.`);
    }
  } catch (e) {
    status(String(e));
  } finally {
    btn.disabled = false;
  }
};
$('crateList').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
  if (!b) return;
  const i = crate.findIndex((c) => c.id === +b.dataset.id!);
  if (i < 0) return;
  if (b.dataset.act === 'play') previewItem(crate[i]);
  else {
    crate.splice(i, 1);
    buildCrate();
    refresh();
  }
});
$('btnZip').onclick = async () => {
  const bits = +$<HTMLSelectElement>('bitDepth').value as 16 | 24;
  const blob = exportZip(bits);
  const count = `${crate.length} sample${crate.length > 1 ? 's' : ''}`;
  // On a phone, hand the ZIP to the share sheet (Save to Files, AirDrop, another app) where the
  // browser allows it. A plain download does not work in an installed iPhone app.
  if (isMobile && navigator.canShare) {
    const file = new File([blob], 'flipside_crate.zip', { type: 'application/zip' });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: 'Flipside crate' });
        status(`Shared ${count} as flipside_crate.zip.`);
        return;
      } catch (e) {
        if ((e as DOMException).name === 'AbortError') return; // closed the share sheet
        // anything else: fall through to a normal download
      }
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'flipside_crate.zip';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  status(`Exported ${count} to flipside_crate.zip.`);
};

/* ---------- loading ---------- */
const fileInput = $<HTMLInputElement>('fileInput');
$('btnOpen').onclick = $('btnPick').onclick = () => fileInput.click();
fileInput.onchange = () => {
  const f = fileInput.files?.[0];
  if (f) void loadFile(f);
  fileInput.value = '';
};
$('btnDemo').onclick = () => void loadStereo('demo_groove', makeDemo(ctx.sampleRate));
const drop = $('drop');
window.addEventListener('dragover', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  e.preventDefault();
  drop.classList.add('over');
});
window.addEventListener('dragleave', () => drop.classList.remove('over'));
window.addEventListener('drop', (e) => {
  if (!e.dataTransfer?.files.length) return;
  e.preventDefault();
  drop.classList.remove('over');
  void loadFile(e.dataTransfer.files[0]);
});

/* ---------- events and drawing ---------- */
let needDraw = true;
on('draw', () => (needDraw = true));
on('status', (m: string) => ($('status').textContent = m));
on('source', () => {
  void checkAi();
  $('empty').hidden = true;
  $('bench').hidden = false;
  nameTouched = false;
  srcView.setSource();
  smpView.invalidate();
  buildStems();
  buildPads();
  setTarget('main');
  refresh();
});
on('analysis', () => {
  srcView.zoomSel();
  srcView.invalidate();
  refresh();
});
on('region', () => {
  needDraw = true;
  refresh();
});
on('rendered', () => {
  smpView.invalidate();
  buildPads();
  refresh();
});
on('rendering', refresh);
on('doc', () => {
  buildStems();
  buildPads();
  refresh();
  needDraw = true;
});
on('play', () => {
  needDraw = true;
  refresh();
});

function frame() {
  if (S.playing || needDraw) {
    needDraw = false;
    const head = playhead();
    srcView.draw(head);
    smpView.draw(head);
    let idx = -1;
    if (head >= 0 && S.result) {
      const pos = head * ctx.sampleRate;
      S.result.slices.forEach((s, i) => {
        if (s <= pos) idx = i;
      });
    }
    if (idx !== lastPad) {
      const pads = $('pads').children;
      pads[lastPad]?.classList.remove('on');
      pads[idx]?.classList.add('on');
      lastPad = idx;
    }
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
refresh();
buildCrate();
buildChain();
void checkAi();
// the AI helper may be started after the app is already open
window.addEventListener('focus', () => void checkAi());

/* ---------- phones and tablets ---------- */
// Browsers keep sound off until the page has been touched, and an iPhone pauses it again
// whenever the app goes to the background. Wake it on every touch; it costs nothing.
const wake = () => {
  if (ctx.state !== 'running') void ctx.resume().catch(() => undefined);
};
for (const ev of ['pointerup', 'touchend', 'click', 'keydown']) window.addEventListener(ev, wake, true);
// Without this an iPhone plays nothing while its ring/silent switch is set to silent.
try {
  const session = (navigator as { audioSession?: { type: string } }).audioSession;
  if (session) session.type = 'playback';
} catch {
  /* older browsers */
}
if (isMobile) {
  $('drop').querySelector('h2')!.textContent = 'Open a song';
  $('dropNote').textContent =
    'WAV, MP3, FLAC, OGG or M4A, from your files. Everything is processed on this device; nothing is uploaded.';
  $('waveHint').textContent = 'Drag to select. Drag an edge to resize. Pinch with two fingers to zoom and slide.';
  $('padNote').textContent = 'Tap a pad to hear and select a slice. Drag a marker on the sample to move a cut.';
  $('orderNote').textContent = 'Press a chip and slide it onto another to rearrange, then play Flip.';
}
// iPhones and iPads have no install button to offer, so explain the two taps it takes.
const HINT_KEY = 'flipside-ios-hint';
let hintSeen = false;
try {
  hintSeen = localStorage.getItem(HINT_KEY) === '1';
} catch {
  /* private browsing */
}
if (isIOS && !isStandalone && !hintSeen) $('iosHint').hidden = false;
$('iosHintClose').onclick = () => {
  $('iosHint').hidden = true;
  try {
    localStorage.setItem(HINT_KEY, '1');
  } catch {
    /* private browsing */
  }
};

/* ---------- install as an app, work offline ---------- */
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('sw.js').catch(() => undefined);
}
let installEvent: (Event & { prompt(): Promise<unknown> }) | null = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e as typeof installEvent;
  $('btnInstall').hidden = false;
});
$('btnInstall').onclick = async () => {
  await installEvent?.prompt();
  installEvent = null;
  $('btnInstall').hidden = true;
};
window.addEventListener('appinstalled', () => ($('btnInstall').hidden = true));
