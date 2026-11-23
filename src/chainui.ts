/** The effects panel: one chain for the whole sample, plus one per stem. */
import { DEFS } from './blocks';
import type { Block, BlockType, ParamDef } from './blocks';
import { D, S, addBlock, chainFor, changed, emit, on, status } from './engine';
import { STEM_LABEL } from './state';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export let fxTarget = 'main';
export function setTarget(t: string) {
  fxTarget = t;
  buildTabs();
  buildChain();
}

const tabsEl = $('fxTabs');
const listEl = $('fxList');
const addEl = $<HTMLSelectElement>('fxAdd');

const toSlider = (pd: ParamDef, v: number) =>
  pd.log ? Math.round((1000 * Math.log(v / pd.min!)) / Math.log(pd.max! / pd.min!)) : v;
const fromSlider = (pd: ParamDef, v: number) => (pd.log ? pd.min! * Math.pow(pd.max! / pd.min!, v / 1000) : v);

export function buildTabs() {
  const stems = S.stemNames ?? [];
  if (fxTarget !== 'main' && !stems.includes(fxTarget)) fxTarget = 'main';
  const tab = (id: string, label: string) => {
    const n = chainFor(id).filter((b) => b.on).length;
    return `<button role="tab" data-tab="${id}" aria-selected="${fxTarget === id}">${esc(label)}${n ? ` <small>${n}</small>` : ''}</button>`;
  };
  tabsEl.innerHTML = tab('main', 'Whole sample') + stems.map((s) => tab(s, STEM_LABEL[s] ?? s)).join('');
  tabsEl.hidden = !stems.length;
  $('fxNote').textContent =
    fxTarget === 'main'
      ? 'Effects run top to bottom. Use the arrows to change the order.'
      : `These run on the ${(STEM_LABEL[fxTarget] ?? fxTarget).toLowerCase()} stem alone, before the stems are mixed.`;
}

function paramHtml(b: Block, pd: ParamDef): string {
  const v = b.p[pd.key];
  const attrs = `data-b="${b.id}" data-k="${pd.key}"`;
  if (pd.type === 'range') {
    const min = pd.log ? 0 : pd.min;
    const max = pd.log ? 1000 : pd.max;
    const step = pd.log ? 1 : pd.step ?? 0.01;
    return `<label class="fader"><span>${pd.label}</span><input type="range" ${attrs} min="${min}" max="${max}" step="${step}" value="${toSlider(pd, v as number)}" /><output>${pd.fmt ? pd.fmt(v as number) : v}</output></label>`;
  }
  if (pd.type === 'check') {
    return `<label class="check"><input type="checkbox" ${attrs} ${v ? 'checked' : ''} /> ${pd.label}</label>`;
  }
  if (pd.type === 'curve') {
    return `<div class="curve-wrap"><span class="note">Drag up for faster, down for slower. The middle line is normal speed.</span><canvas class="curve" ${attrs}></canvas></div>`;
  }
  let options = pd.options ?? [];
  if (b.type === 'ai' && pd.key === 'model') {
    const names = S.ai.models.length ? S.ai.models : [String(v)];
    options = names.map((n) => [n, n]);
    if (!names.includes(String(v))) options.unshift([String(v), String(v)]);
  }
  const opts = options.map(([val, label]) => `<option value="${esc(val)}" ${val === String(v) ? 'selected' : ''}>${esc(label)}</option>`).join('');
  return `<label class="num wide"><span>${pd.label}</span><select ${attrs}>${opts}</select></label>`;
}

function blockHtml(b: Block, i: number, n: number): string {
  const def = DEFS[b.type];
  const params = def.params.filter((pd) => !pd.show || pd.show(b.p)).map((pd) => paramHtml(b, pd)).join('');
  let extra = '';
  if (b.type === 'mosaic' && b.p.source === 'loaded') {
    extra = `<div class="row"><button class="btn small" data-act="corpus">Load a sound…</button><span class="note">${S.corpusName ? esc(S.corpusName) : 'Nothing loaded yet.'}</span></div>`;
  }
  if (b.type === 'ai' && S.ai.state === 'off') {
    extra = `<p class="note warn">The AI helper is not running. Start ai_stems.bat (Windows) or ai_stems.command (Mac), then come back to this page.</p>`;
  }
  return `<article class="blk ${def.group === 'Transform' ? 'xf' : ''} ${b.on ? '' : 'off'}" data-id="${b.id}">
    <header>
      <button class="pow" data-act="power" aria-pressed="${b.on}" aria-label="${def.label} on or off" title="On or off"></button>
      <strong>${def.label}</strong>
      <span class="grow"></span>
      <button class="ico" data-act="up" ${i === 0 ? 'disabled' : ''} aria-label="Move up">▲</button>
      <button class="ico" data-act="down" ${i === n - 1 ? 'disabled' : ''} aria-label="Move down">▼</button>
      <button class="ico" data-act="remove" aria-label="Remove ${def.label}">✕</button>
    </header>
    <p class="note">${esc(def.info)}</p>
    ${params}
    ${extra}
  </article>`;
}

export function buildChain() {
  const chain = chainFor(fxTarget);
  listEl.innerHTML = chain.length
    ? chain.map((b, i) => blockHtml(b, i, chain.length)).join('')
    : `<p class="note empty-chain">No effects here yet. Pick one below.</p>`;
  listEl.querySelectorAll<HTMLCanvasElement>('canvas.curve').forEach(drawCurve);
  const groups: Record<string, BlockType[]> = { Basics: [], Transform: [] };
  for (const d of Object.values(DEFS)) groups[d.group].push(d.type);
  addEl.innerHTML =
    `<option value="">Choose…</option>` +
    Object.entries(groups)
      .map(
        ([g, types]) =>
          `<optgroup label="${g === 'Basics' ? 'Basics' : 'Transform the sound'}">${types.map((t) => `<option value="${t}">${DEFS[t].label}</option>`).join('')}</optgroup>`,
      )
      .join('');
}

function findBlock(id: number): Block | undefined {
  return chainFor(fxTarget).find((b) => b.id === id);
}

/* ---------- curve editor ---------- */
function drawCurve(c: HTMLCanvasElement) {
  const b = findBlock(+c.dataset.b!);
  if (!b) return;
  const pts = b.p.curve as number[];
  const r = c.getBoundingClientRect();
  const d = window.devicePixelRatio || 1;
  c.width = Math.max(1, Math.round(r.width * d));
  c.height = Math.max(1, Math.round(r.height * d));
  const g = c.getContext('2d')!;
  const w = c.width;
  const h = c.height;
  const y = (v: number) => h * (1 - (v + 2) / 3);
  g.fillStyle = '#11302c';
  g.fillRect(0, 0, w, h);
  g.fillStyle = 'rgba(185,235,208,0.3)';
  g.fillRect(0, Math.round(y(0)), w, d);
  g.strokeStyle = '#b9ebd0';
  g.lineWidth = 2 * d;
  g.beginPath();
  pts.forEach((v, i) => {
    const x = (i / (pts.length - 1)) * w;
    if (i) g.lineTo(x, y(v));
    else g.moveTo(x, y(v));
  });
  g.stroke();
  g.fillStyle = '#e4472b';
  pts.forEach((v, i) => g.fillRect((i / (pts.length - 1)) * w - 3 * d, y(v) - 3 * d, 6 * d, 6 * d));
}
let curveDrag: HTMLCanvasElement | null = null;
function curvePoint(c: HTMLCanvasElement, e: PointerEvent) {
  const b = findBlock(+c.dataset.b!);
  if (!b) return;
  const r = c.getBoundingClientRect();
  const pts = b.p.curve as number[];
  const i = Math.round(((e.clientX - r.left) / r.width) * (pts.length - 1));
  const v = 1 - ((e.clientY - r.top) / r.height) * 3;
  if (i < 0 || i >= pts.length) return;
  pts[i] = Math.max(-2, Math.min(1, Math.abs(v) < 0.08 ? 0 : v));
  drawCurve(c);
}
listEl.addEventListener('pointerdown', (e) => {
  const c = (e.target as HTMLElement).closest<HTMLCanvasElement>('canvas.curve');
  if (!c) return;
  curveDrag = c;
  c.setPointerCapture(e.pointerId);
  curvePoint(c, e);
});
listEl.addEventListener('pointermove', (e) => {
  if (curveDrag) curvePoint(curveDrag, e);
});
listEl.addEventListener('pointerup', () => {
  if (curveDrag) changed();
  curveDrag = null;
});

/* ---------- editing ---------- */
listEl.addEventListener('input', (e) => {
  const el = e.target as HTMLInputElement | HTMLSelectElement;
  const b = findBlock(+(el.dataset.b ?? -1));
  if (!b) return;
  const pd = DEFS[b.type].params.find((x) => x.key === el.dataset.k)!;
  let v: number | string | boolean;
  if (pd.type === 'check') v = (el as HTMLInputElement).checked;
  else if (pd.type === 'select') v = el.value;
  else {
    v = fromSlider(pd, parseFloat(el.value));
    const out = el.parentElement?.querySelector('output');
    if (out) out.textContent = pd.fmt ? pd.fmt(v) : String(v);
  }
  b.p[pd.key] = v;
  // a choice can show or hide other settings in the block
  if (pd.type !== 'range') {
    const def = DEFS[b.type];
    const card = el.closest('.blk');
    const chain = chainFor(fxTarget);
    const i = chain.indexOf(b);
    if (card && def.params.some((x) => x.show)) {
      card.outerHTML = blockHtml(b, i, chain.length);
      listEl.querySelectorAll<HTMLCanvasElement>('canvas.curve').forEach(drawCurve);
    }
  }
  if (b.type === 'mosaic' && pd.key === 'source' && v === 'loaded' && !S.corpusName) status('Load a sound to rebuild from.');
  changed();
  emit('chainEdited');
});
listEl.addEventListener('dblclick', (e) => {
  const el = e.target as HTMLInputElement;
  if (el.type !== 'range') return;
  const b = findBlock(+(el.dataset.b ?? -1));
  if (!b) return;
  const pd = DEFS[b.type].params.find((x) => x.key === el.dataset.k)!;
  b.p[pd.key] = pd.def;
  el.value = String(toSlider(pd, pd.def as number));
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
listEl.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
  if (!btn) return;
  const card = btn.closest<HTMLElement>('.blk');
  const chain = chainFor(fxTarget);
  const i = chain.findIndex((b) => b.id === +(card?.dataset.id ?? -1));
  if (i < 0) return;
  const act = btn.dataset.act;
  if (act === 'power') chain[i].on = !chain[i].on;
  else if (act === 'up' && i > 0) [chain[i - 1], chain[i]] = [chain[i], chain[i - 1]];
  else if (act === 'down' && i < chain.length - 1) [chain[i + 1], chain[i]] = [chain[i], chain[i + 1]];
  else if (act === 'remove') chain.splice(i, 1);
  else if (act === 'corpus') {
    $('corpusInput').click();
    return;
  }
  buildChain();
  buildTabs();
  changed();
  emit('chainEdited');
});
tabsEl.addEventListener('click', (e) => {
  const t = (e.target as HTMLElement).closest<HTMLElement>('[data-tab]');
  if (t) setTarget(t.dataset.tab!);
});
addEl.addEventListener('change', () => {
  const t = addEl.value as BlockType;
  if (!t) return;
  addBlock(fxTarget, t);
  buildChain();
  buildTabs();
  emit('chainEdited');
  listEl.lastElementChild?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
});

on('doc', () => {
  buildTabs();
  buildChain();
});
on('stems', buildTabs);
on('ai', () => {
  if (chainFor(fxTarget).some((b) => b.type === 'ai')) buildChain();
});
on('corpus', buildChain);
void D;
