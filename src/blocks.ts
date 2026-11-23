/** Effect blocks: what each one is called, its settings, and how the dice roll it. Shared by page and worker. */
import type { Rng } from './dsp/rng';

export type BlockType =
  | 'pitch'
  | 'reverse'
  | 'filter'
  | 'drive'
  | 'lofi'
  | 'reverb'
  | 'formant'
  | 'scale'
  | 'tonehits'
  | 'freeze'
  | 'bands'
  | 'speedcurve'
  | 'vocoder'
  | 'mosaic'
  | 'ai';

export type PVal = number | string | boolean | number[];
export type PMap = Record<string, PVal>;

export interface Block {
  id: number;
  type: BlockType;
  on: boolean;
  p: PMap;
}

export interface ParamDef {
  key: string;
  label: string;
  type: 'range' | 'select' | 'check' | 'curve';
  def: PVal;
  min?: number;
  max?: number;
  step?: number;
  log?: boolean;
  options?: [string, string][];
  fmt?: (v: number) => string;
  show?: (p: PMap) => boolean;
}

export interface BlockDef {
  type: BlockType;
  label: string;
  group: 'Basics' | 'Transform';
  info: string;
  params: ParamDef[];
  speed?: (p: PMap) => number;
  semis?: (p: PMap) => number;
  roll?: (rng: Rng, wild: number) => PMap;
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
const signed = (unit: string, d = 0) => (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(d)} ${unit}`;
const hz = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(1)} kHz` : `${Math.round(v)} Hz`);
const pick = <T>(rng: Rng, a: T[]): T => a[Math.floor(rng() * a.length)];
const between = (rng: Rng, a: number, b: number) => a + rng() * (b - a);

export const NOTES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
export const SCALES: Record<string, number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  harmonic: [0, 2, 3, 5, 7, 8, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
  phrygian: [0, 1, 3, 5, 7, 8, 10],
  mixolydian: [0, 2, 4, 5, 7, 9, 10],
  pentamaj: [0, 2, 4, 7, 9],
  pentamin: [0, 3, 5, 7, 10],
  blues: [0, 3, 5, 6, 7, 10],
  whole: [0, 2, 4, 6, 8, 10],
  chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
};

const STEM_OPTS: [string, string][] = [
  ['drums', 'Drums stem'],
  ['bass', 'Bass stem'],
  ['vocals', 'Vocals stem'],
  ['other', 'Everything-else stem'],
  ['guitar', 'Guitar stem (6-stem split)'],
  ['piano', 'Piano stem (6-stem split)'],
];

export const DEFS: Record<BlockType, BlockDef> = {
  pitch: {
    type: 'pitch',
    label: 'Pitch and speed',
    group: 'Basics',
    info: 'Change pitch and speed separately, or together like a turntable.',
    params: [
      { key: 'semis', label: 'Pitch', type: 'range', min: -24, max: 24, step: 1, def: 0, fmt: signed('st'), show: (p) => !p.linked },
      { key: 'cents', label: 'Fine tune', type: 'range', min: -50, max: 50, step: 1, def: 0, fmt: signed('ct'), show: (p) => !p.linked },
      { key: 'speed', label: 'Speed', type: 'range', min: 0.5, max: 2, step: 0.001, log: true, def: 1, fmt: (v) => `${(v * 100).toFixed(1)}%` },
      { key: 'linked', label: 'Pitch follows speed, like a turntable', type: 'check', def: false },
      {
        key: 'engine',
        label: 'Sound',
        type: 'select',
        def: 'punchy',
        options: [
          ['punchy', 'Punchy: keeps hits sharp'],
          ['smooth', 'Smooth: better for pads and vocals'],
        ],
        show: (p) => !p.linked,
      },
    ],
    speed: (p) => p.speed as number,
    semis: (p) => (p.linked ? 12 * Math.log2(p.speed as number) : (p.semis as number) + (p.cents as number) / 100),
    roll: (rng): PMap => {
      const linked = rng() < 0.3;
      if (linked) return { linked, speed: pick(rng, [0.75, 0.8, 0.84, 0.89, 0.94, 1.06, 1.12, 1.19]) };
      return { linked, semis: pick(rng, [-7, -5, -4, -3, -2, -2, -1, 0, 0, 1, 2, 3, 4, 5]), speed: pick(rng, [0.9, 0.95, 1, 1, 1.05]) };
    },
  },
  reverse: {
    type: 'reverse',
    label: 'Reverse',
    group: 'Basics',
    info: 'Plays the audio backwards.',
    params: [],
  },
  filter: {
    type: 'filter',
    label: 'Filter',
    group: 'Basics',
    info: 'Cut lows with the high-pass and highs with the low-pass.',
    params: [
      { key: 'hp', label: 'High-pass', type: 'range', min: 20, max: 8000, log: true, def: 20, fmt: (v) => (v <= 21 ? 'Off' : hz(v)) },
      { key: 'lp', label: 'Low-pass', type: 'range', min: 200, max: 20000, log: true, def: 20000, fmt: (v) => (v >= 19800 ? 'Off' : hz(v)) },
      { key: 'res', label: 'Resonance', type: 'range', min: 0, max: 24, step: 0.5, def: 0, fmt: (v) => `${v.toFixed(1)} dB` },
      { key: 'slope', label: 'Slope', type: 'select', def: '12', options: [['12', 'Gentle (12 dB)'], ['24', 'Steep (24 dB)']] },
    ],
    roll: (rng) => ({
      hp: rng() < 0.3 ? between(rng, 120, 450) : 20,
      lp: rng() < 0.45 ? between(rng, 1500, 9000) : 20000,
      res: rng() < 0.4 ? between(rng, 2, 10) : 0,
    }),
  },
  drive: {
    type: 'drive',
    label: 'Drive',
    group: 'Basics',
    info: 'Saturation, from warm tape to aggressive wave-folding.',
    params: [
      { key: 'amount', label: 'Amount', type: 'range', min: 0, max: 1, step: 0.01, def: 0.3, fmt: pct },
      { key: 'kind', label: 'Character', type: 'select', def: 'soft', options: [['soft', 'Soft clip'], ['tape', 'Tape'], ['fold', 'Wave fold']] },
    ],
    roll: (rng, wild) => ({ amount: between(rng, 0.1, 0.3 + 0.4 * wild), kind: pick(rng, wild > 0.6 ? ['tape', 'fold'] : ['soft', 'tape']) }),
  },
  lofi: {
    type: 'lofi',
    label: 'Lo-fi',
    group: 'Basics',
    info: 'Lower the bit depth and sample rate, and add record noise.',
    params: [
      { key: 'crush', label: 'Crush', type: 'range', min: 0, max: 1, step: 0.01, def: 0.3, fmt: pct },
      { key: 'vinyl', label: 'Record noise', type: 'range', min: 0, max: 1, step: 0.01, def: 0, fmt: pct },
    ],
    roll: (rng) => ({ crush: between(rng, 0.1, 0.45), vinyl: rng() < 0.5 ? between(rng, 0.1, 0.5) : 0 }),
  },
  reverb: {
    type: 'reverb',
    label: 'Reverb',
    group: 'Basics',
    info: 'Room ambience. When the sample loops, the tail wraps round to the start so the loop stays seamless.',
    params: [
      { key: 'amount', label: 'Amount', type: 'range', min: 0, max: 1, step: 0.01, def: 0.25, fmt: pct },
      { key: 'size', label: 'Size', type: 'range', min: 0, max: 1, step: 0.01, def: 0.6, fmt: pct },
      { key: 'tone', label: 'Brightness', type: 'range', min: 0, max: 1, step: 0.01, def: 0.5, fmt: pct },
    ],
    roll: (rng, wild) => ({ amount: between(rng, 0.08, 0.2 + 0.4 * wild), size: between(rng, 0.4, 0.95), tone: between(rng, 0.2, 0.8) }),
  },
  formant: {
    type: 'formant',
    label: 'Voice character',
    group: 'Transform',
    info: 'Makes a voice or instrument sound bigger or smaller without changing its pitch.',
    params: [{ key: 'shift', label: 'Character', type: 'range', min: -12, max: 12, step: 0.5, def: -4, fmt: signed('st', 1) }],
    roll: (rng, wild) => ({ shift: (rng() < 0.5 ? -1 : 1) * between(rng, 2, 4 + 6 * wild) }),
  },
  scale: {
    type: 'scale',
    label: 'Snap to scale',
    group: 'Transform',
    info: 'Moves every frequency to the nearest note of a key, or of the chord playing at that moment. Noise, speech and drums turn into tuned chords.',
    params: [
      { key: 'root', label: 'Key', type: 'select', def: 'song', options: [['song', 'Song key'], ...NOTES.map((n, i): [string, string] => [String(i), n])], show: (p) => p.scale !== 'chords' },
      {
        key: 'scale',
        label: 'Scale',
        type: 'select',
        def: 'song',
        options: [
          ['song', 'Song mode (major or minor)'],
          ['chords', 'Follow the song’s chords'],
          ['major', 'Major'],
          ['minor', 'Minor'],
          ['harmonic', 'Harmonic minor'],
          ['dorian', 'Dorian'],
          ['phrygian', 'Phrygian'],
          ['mixolydian', 'Mixolydian'],
          ['pentamaj', 'Major pentatonic'],
          ['pentamin', 'Minor pentatonic'],
          ['blues', 'Blues'],
          ['whole', 'Whole tone'],
          ['chromatic', 'Every semitone (hard tune)'],
        ],
      },
      { key: 'strength', label: 'Strength', type: 'range', min: 0, max: 1, step: 0.01, def: 1, fmt: pct },
      {
        key: 'harmony',
        label: 'Add notes',
        type: 'select',
        def: 'none',
        options: [
          ['none', 'None'],
          ['up', 'Octave above'],
          ['down', 'Octave below'],
          ['triad', 'Chord on every note'],
        ],
      },
    ],
    roll: (rng) => ({
      scale: pick(rng, ['song', 'song', 'chords', 'pentamin', 'pentamaj', 'dorian', 'chromatic']),
      strength: between(rng, 0.7, 1),
      harmony: pick(rng, ['none', 'none', 'up', 'down', 'triad']),
    }),
  },
  tonehits: {
    type: 'tonehits',
    label: 'Tone and hits',
    group: 'Transform',
    info: 'Splits the sound into its sustained tones and its short hits, so you can pitch or blur one and leave the other alone.',
    params: [
      { key: 'tone', label: 'Tone level', type: 'range', min: 0, max: 1.5, step: 0.01, def: 1, fmt: pct },
      { key: 'hits', label: 'Hits level', type: 'range', min: 0, max: 1.5, step: 0.01, def: 1, fmt: pct },
      { key: 'pitch', label: 'Tone pitch', type: 'range', min: -12, max: 12, step: 1, def: 0, fmt: signed('st') },
      { key: 'blur', label: 'Tone blur', type: 'range', min: 0, max: 1, step: 0.01, def: 0, fmt: pct },
    ],
    roll: (rng, wild) => ({
      tone: between(rng, 0.6, 1.3),
      hits: rng() < 0.3 ? between(rng, 0, 0.4) : between(rng, 0.7, 1.3),
      pitch: pick(rng, [-12, -7, -5, 0, 0, 3, 5, 7, 12]),
      blur: rng() < 0.5 ? between(rng, 0.2, 0.4 + 0.6 * wild) : 0,
    }),
  },
  freeze: {
    type: 'freeze',
    label: 'Freeze and smear',
    group: 'Transform',
    info: 'Holds one instant as an endless pad, or stretches a moment of the sample to fill the whole length. A gate can chop it back into rhythm.',
    params: [
      { key: 'mode', label: 'Mode', type: 'select', def: 'smear', options: [['smear', 'Smear a moment across the length'], ['freeze', 'Freeze one instant']] },
      { key: 'pos', label: 'Where', type: 'range', min: 0, max: 1, step: 0.001, def: 0, fmt: pct },
      { key: 'stretch', label: 'Stretch', type: 'range', min: 2, max: 50, step: 0.1, log: true, def: 8, fmt: (v) => `×${v.toFixed(1)}`, show: (p) => p.mode === 'smear' },
      {
        key: 'gate',
        label: 'Gate',
        type: 'select',
        def: 'none',
        options: [
          ['none', 'Off'],
          ['8', 'Eighth notes'],
          ['16', 'Sixteenth notes'],
          ['drums', 'Follow the loaded drum loop'],
          ['self', 'Follow the sample’s own hits'],
        ],
      },
      { key: 'depth', label: 'Gate depth', type: 'range', min: 0, max: 1, step: 0.01, def: 1, fmt: pct, show: (p) => p.gate !== 'none' },
      { key: 'mix', label: 'Mix', type: 'range', min: 0, max: 1, step: 0.01, def: 1, fmt: pct },
    ],
    roll: (rng) => ({
      mode: rng() < 0.7 ? 'smear' : 'freeze',
      pos: rng(),
      stretch: between(rng, 3, 24),
      gate: pick(rng, ['none', '8', '16', 'self', 'self']),
      depth: between(rng, 0.6, 1),
      mix: between(rng, 0.5, 1),
    }),
  },
  bands: {
    type: 'bands',
    label: 'Band shift',
    group: 'Transform',
    info: 'Splits the sound into frequency bands and moves each one in time, so the highs can arrive before the lows, or some bands play backwards.',
    params: [
      { key: 'count', label: 'Bands', type: 'range', min: 2, max: 8, step: 1, def: 4, fmt: (v) => String(v) },
      {
        key: 'mode',
        label: 'Move',
        type: 'select',
        def: 'stagger',
        options: [
          ['stagger', 'Stagger: each band a bit later'],
          ['reverse', 'Reverse every other band'],
          ['scatter', 'Scatter to random beats'],
        ],
      },
      { key: 'amount', label: 'Distance', type: 'range', min: 0, max: 2, step: 0.0625, def: 0.5, fmt: (v) => `${v.toFixed(2)} beats`, show: (p) => p.mode !== 'reverse' },
      { key: 'dir', label: 'Order', type: 'select', def: 'high', options: [['high', 'Highs first'], ['low', 'Lows first']], show: (p) => p.mode === 'stagger' },
    ],
    roll: (rng) => ({
      count: Math.round(between(rng, 3, 6)),
      mode: pick(rng, ['stagger', 'reverse', 'scatter']),
      amount: pick(rng, [0.25, 0.5, 0.5, 0.75, 1]),
      dir: pick(rng, ['high', 'low']),
    }),
  },
  speedcurve: {
    type: 'speedcurve',
    label: 'Speed curve',
    group: 'Transform',
    info: 'Bends the playback speed over time: tape stops, spin-ups, warble, or a curve you draw.',
    params: [
      {
        key: 'shape',
        label: 'Shape',
        type: 'select',
        def: 'stop',
        options: [
          ['stop', 'Tape stop at the end'],
          ['start', 'Spin up at the start'],
          ['wow', 'Wow and flutter'],
          ['warble', 'Random warble'],
          ['draw', 'Draw your own'],
        ],
      },
      { key: 'length', label: 'Length', type: 'range', min: 0.05, max: 1, step: 0.01, def: 0.25, fmt: pct, show: (p) => p.shape === 'stop' || p.shape === 'start' },
      { key: 'depth', label: 'Depth', type: 'range', min: 0, max: 1, step: 0.01, def: 0.3, fmt: pct, show: (p) => p.shape === 'wow' || p.shape === 'warble' },
      { key: 'rate', label: 'Rate', type: 'range', min: 0.1, max: 12, step: 0.1, log: true, def: 1.2, fmt: (v) => `${v.toFixed(1)} Hz`, show: (p) => p.shape === 'wow' || p.shape === 'warble' },
      { key: 'curve', label: 'Curve', type: 'curve', def: new Array(16).fill(0), show: (p) => p.shape === 'draw' },
      { key: 'fit', label: 'Squeeze the whole sample into the curve', type: 'check', def: true, show: (p) => p.shape === 'draw' },
    ],
    roll: (rng) => {
      const shape = pick(rng, ['stop', 'start', 'wow', 'warble', 'draw']);
      const curve = Array.from({ length: 16 }, (_, i) => Math.sin(i * between(rng, 0.2, 0.9) + rng() * 6) * between(rng, 0.2, 0.8));
      return { shape, length: between(rng, 0.1, 0.4), depth: between(rng, 0.1, 0.6), rate: between(rng, 0.3, 6), curve, fit: true };
    },
  },
  vocoder: {
    type: 'vocoder',
    label: 'Self-vocoder',
    group: 'Transform',
    info: 'Shapes this sound with the rhythm and tone of another part of the song, such as its own drums, so the music plays in that part’s pattern.',
    params: [
      { key: 'source', label: 'Shaped by', type: 'select', def: 'drums', options: [...STEM_OPTS, ['drumloop', 'Loaded drum loop'], ['song', 'Full song, same spot']] },
      { key: 'amount', label: 'Amount', type: 'range', min: 0, max: 1, step: 0.01, def: 1, fmt: pct },
      { key: 'detail', label: 'Detail', type: 'range', min: 6, max: 64, step: 1, def: 24, fmt: (v) => `${v} bands` },
    ],
    roll: (rng) => ({ source: pick(rng, ['drums', 'drums', 'vocals', 'bass', 'drumloop']), amount: between(rng, 0.6, 1), detail: Math.round(between(rng, 10, 40)) }),
  },
  mosaic: {
    type: 'mosaic',
    label: 'Rebuild from another sound',
    group: 'Transform',
    info: 'Rebuilds this sample out of tiny grains of a different sound, picking the grain that matches best at each moment. It keeps the shape of your sample but every sound comes from the other source.',
    params: [
      { key: 'source', label: 'Build it from', type: 'select', def: 'song', options: [['song', 'The rest of this song'], ...STEM_OPTS, ['loaded', 'A sound you load']] },
      { key: 'grain', label: 'Grain size', type: 'range', min: 30, max: 300, step: 1, log: true, def: 90, fmt: (v) => `${Math.round(v)} ms` },
      { key: 'variety', label: 'Variety', type: 'range', min: 1, max: 12, step: 1, def: 3, fmt: (v) => String(v) },
      { key: 'flow', label: 'Flow', type: 'range', min: 0, max: 1, step: 0.01, def: 0.4, fmt: pct },
      { key: 'harmony', label: 'Match notes', type: 'range', min: 0, max: 1, step: 0.01, def: 0.5, fmt: pct },
      { key: 'loud', label: 'Follow loudness', type: 'range', min: 0, max: 1, step: 0.01, def: 0.8, fmt: pct },
      { key: 'mix', label: 'Mix', type: 'range', min: 0, max: 1, step: 0.01, def: 1, fmt: pct },
    ],
    roll: (rng) => ({
      source: pick(rng, ['song', 'song', 'drums', 'vocals', 'other', 'bass']),
      grain: between(rng, 40, 200),
      variety: Math.round(between(rng, 1, 6)),
      flow: between(rng, 0.1, 0.7),
      harmony: between(rng, 0.2, 0.9),
      loud: between(rng, 0.6, 1),
      mix: between(rng, 0.7, 1),
    }),
  },
  ai: {
    type: 'ai',
    label: 'AI instrument',
    group: 'Transform',
    info: 'Plays the sample through a neural network trained on other sounds. Needs the AI helper running. Models come from IRCAM’s RAVE project, are for non-commercial use, and each one downloads once (some are several hundred MB).',
    params: [
      { key: 'model', label: 'Instrument', type: 'select', def: 'vintage', options: [['vintage', 'vintage']] },
      { key: 'variation', label: 'Variation', type: 'range', min: 0, max: 1, step: 0.01, def: 0.1, fmt: pct },
      { key: 'mix', label: 'Mix', type: 'range', min: 0, max: 1, step: 0.01, def: 1, fmt: pct },
    ],
  },
};

export const ROLLABLE: BlockType[] = ['formant', 'scale', 'tonehits', 'freeze', 'bands', 'speedcurve', 'vocoder', 'mosaic'];

let nextId = 1;
export function makeBlock(type: BlockType, p: PMap = {}): Block {
  const def = DEFS[type];
  const base: PMap = {};
  for (const pd of def.params) base[pd.key] = Array.isArray(pd.def) ? [...pd.def] : pd.def;
  return { id: nextId++, type, on: true, p: { ...base, ...p } };
}
export function bumpIds(blocks: Block[]) {
  for (const b of blocks) nextId = Math.max(nextId, b.id + 1);
}

/** Overall speed and pitch change of a chain (only blocks that declare one). */
export function chainSpeed(chain: Block[]): number {
  return chain.reduce((s, b) => (b.on && DEFS[b.type].speed ? s * DEFS[b.type].speed!(b.p) : s), 1);
}
export function chainSemis(chain: Block[]): number {
  return chain.reduce((s, b) => (b.on && DEFS[b.type].semis ? s + DEFS[b.type].semis!(b.p) : s), 0);
}

/** One-line description, for the settings sheet. */
export function describe(b: Block): string {
  const def = DEFS[b.type];
  const parts = def.params
    .filter((pd) => pd.type !== 'curve' && (!pd.show || pd.show(b.p)))
    .map((pd) => {
      const v = b.p[pd.key];
      if (pd.type === 'check') return v ? pd.label.toLowerCase() : '';
      if (pd.type === 'select') return `${pd.label.toLowerCase()}: ${pd.options?.find((o) => o[0] === v)?.[1] ?? v}`;
      return `${pd.label.toLowerCase()} ${pd.fmt ? pd.fmt(v as number) : v}`;
    })
    .filter(Boolean);
  return `${def.label}${b.on ? '' : ' (off)'}${parts.length ? ': ' + parts.join(', ') : ''}`;
}
