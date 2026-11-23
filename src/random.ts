import { DEFS, ROLLABLE, makeBlock } from './blocks';
import type { Block, BlockType } from './blocks';
import { mulberry32 } from './dsp/rng';
import type { Rng } from './dsp/rng';
import {
  D,
  P,
  S,
  adopt,
  beatLen,
  emit,
  findLoop,
  freshDoc,
  matchTempo,
  newSeed,
  play,
  replaceDoc,
  smartShuffle,
  splitStems,
  status,
  commit,
} from './engine';
import { SLICE_DEFAULT } from './state';
import type { Doc } from './state';

const pick = <T>(rng: Rng, a: T[]): T => a[Math.floor(rng() * a.length)];
const chance = (rng: Rng, p: number) => rng() < p;
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

const COMBOS: string[][] = [
  ['bass', 'vocals', 'other', 'guitar', 'piano'],
  ['bass', 'vocals', 'other', 'guitar', 'piano'],
  ['vocals', 'other', 'guitar', 'piano'],
  ['vocals', 'other'],
  ['other', 'piano', 'guitar'],
  ['other'],
  ['bass', 'other'],
  ['vocals'],
  ['drums', 'other'],
  ['piano'],
  ['guitar'],
  ['drums', 'bass', 'vocals', 'other', 'guitar', 'piano'],
];

function rolled(type: BlockType, rng: Rng): Block {
  return makeBlock(type, DEFS[type].roll?.(rng, P.wild) ?? {});
}

/** Build a whole sample from a seed. The same seed on the same song gives the same result. */
export async function surprise(seedArg?: number) {
  if (!S.source || !S.analysis) return;
  if (!S.stemNames) {
    status('Splitting stems first, so the dice have something to work with…');
    await splitStems('quick');
  }
  const seed = seedArg ?? newSeed();
  const rng = mulberry32(seed);
  const wild = P.wild;
  const names = S.stemNames ?? [];

  for (let attempt = 0; attempt < 4; attempt++) {
    const d: Doc = freshDoc();
    d.seed = seed;
    d.start = D.start;
    d.end = D.end;
    adopt(d);
    findLoop('any', pick(rng, [1, 2, 2, 4, 4]), rng, false);

    // stems
    let combo = pick(rng, COMBOS).filter((s) => names.includes(s));
    if (S.stemsMono) combo = combo.filter((s) => s !== 'vocals');
    if (!combo.length) combo = names.includes('other') ? ['other'] : [...names];
    for (const s of names) {
      D.stemOn[s] = combo.includes(s);
      D.stemGain[s] = 1;
    }

    // the whole-sample chain
    const pitch = rolled('pitch', rng);
    const chain: Block[] = [pitch];
    const creative = wild < 0.35 ? (chance(rng, 0.35) ? 1 : 0) : wild < 0.7 ? 1 + (chance(rng, 0.4) ? 1 : 0) : 2 + (chance(rng, 0.5) ? 1 : 0);
    const pool = [...ROLLABLE];
    for (let i = 0; i < creative && pool.length; i++) {
      const t = pool.splice(Math.floor(rng() * pool.length), 1)[0];
      chain.push(rolled(t, rng));
    }
    chain.push(rolled('filter', rng));
    if (chance(rng, 0.2 + 0.3 * wild)) chain.push(rolled('drive', rng));
    if (chance(rng, 0.15 + 0.2 * wild)) chain.push(rolled('lofi', rng));
    if (chance(rng, 0.2 + 0.2 * wild)) chain.push(rolled('reverb', rng));
    D.main = chain;
    if ((S.targetTouched || S.drum) && !pitch.p.linked) matchTempo();

    // one stem treated on its own
    if (combo.length > 1 && chance(rng, 0.15 + 0.35 * wild)) {
      const s = pick(rng, combo);
      D.stemFx[s] = [
        chance(rng, 0.6)
          ? makeBlock('pitch', { semis: pick(rng, [-12, -7, -5, 5, 7, 12]), engine: s === 'drums' ? 'punchy' : 'smooth' })
          : rolled(pick(rng, ['formant', 'freeze', 'tonehits', 'scale'] as BlockType[]), rng),
      ];
    }

    // chops and per-slice changes
    D.chopMode = pick(rng, ['equal', 'equal', 'transient']);
    D.chopCount = pick(rng, [4, 8, 8, 16]);
    if (chance(rng, 0.2 + 0.4 * wild)) {
      const count = 1 + Math.floor(rng() * 3);
      for (let i = 0; i < count; i++) {
        const idx = Math.floor(rng() * D.chopCount);
        D.sliceFx[idx] = {
          ...SLICE_DEFAULT,
          reverse: chance(rng, 0.4),
          semis: chance(rng, 0.4) ? pick(rng, [-12, -5, 7, 12]) : 0,
          repeat: chance(rng, 0.3) ? pick(rng, [2, 3, 4]) : 1,
        };
      }
    }
    D.flipMode = S.drum && chance(rng, 0.4) ? 'groove' : 'order';

    await replaceDoc(D);
    // a very quiet result means the chosen stems were silent here: roll again
    if ((S.result?.normGain ?? 1) < 30) break;
  }

  const shuffle = chance(rng, 0.5) || D.flipMode === 'groove';
  if (shuffle && S.result) {
    if (chance(rng, 0.6)) smartShuffle(rng);
    else {
      const rest = D.order.slice(1);
      for (let i = rest.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [rest[i], rest[j]] = [rest[j], rest[i]];
      }
      D.order = [0, ...rest];
    }
    commit(true);
    emit('doc');
  }
  status('');
  play(shuffle ? 'flip' : 'sample');
}

/** Nudge the current sample a little: a new variation that keeps its character. */
export async function evolve() {
  if (!S.result) return;
  const rng = mulberry32(newSeed());
  const d = clone(D);
  const amt = 0.08 + 0.2 * P.wild;
  const blocks = [...d.main, ...Object.values(d.stemFx).flat()];
  for (const b of blocks) {
    for (const pd of DEFS[b.type].params) {
      if (pd.show && !pd.show(b.p)) continue;
      if (pd.type === 'range' && chance(rng, 0.5)) {
        const v = b.p[pd.key] as number;
        const lo = pd.min!;
        const hi = pd.max!;
        let nv: number;
        if (pd.log) nv = Math.exp(Math.log(v) + (rng() - 0.5) * 2 * amt * Math.log(hi / lo));
        else nv = v + (rng() - 0.5) * 2 * amt * (hi - lo);
        nv = Math.max(lo, Math.min(hi, nv));
        if (pd.step && pd.step >= 1) nv = Math.round(nv);
        b.p[pd.key] = nv;
      } else if (pd.type === 'select' && chance(rng, 0.08) && pd.options) {
        b.p[pd.key] = pick(rng, pd.options)[0];
      } else if (pd.type === 'curve' && chance(rng, 0.5)) {
        b.p[pd.key] = (b.p[pd.key] as number[]).map((v) => Math.max(-2, Math.min(1, v + (rng() - 0.5) * amt * 2)));
      }
    }
  }
  const creative = d.main.filter((b) => ROLLABLE.includes(b.type));
  if (creative.length && chance(rng, 0.15)) {
    const b = pick(rng, creative);
    b.on = !b.on;
  }
  if (chance(rng, 0.15 + 0.2 * P.wild)) {
    const t = pick(rng, ROLLABLE.filter((x) => !d.main.some((b) => b.type === x)));
    if (t) d.main.splice(1 + Math.floor(rng() * d.main.length), 0, rolled(t, rng));
  }
  const T = beatLen();
  if (T && chance(rng, 0.25)) {
    const shift = (chance(rng, 0.5) ? 1 : -1) * T;
    const len = d.end - d.start;
    d.start = Math.max(0, Math.min((S.source?.duration ?? 0) - len, d.start + shift));
    d.end = d.start + len;
  }
  if (d.order.length > 2 && chance(rng, 0.3)) {
    const i = 1 + Math.floor(rng() * (d.order.length - 1));
    const j = 1 + Math.floor(rng() * (d.order.length - 1));
    [d.order[i], d.order[j]] = [d.order[j], d.order[i]];
  }
  if (chance(rng, 0.2)) d.seed = newSeed();
  await replaceDoc(d);
  play();
}
