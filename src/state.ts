import type { Block } from './blocks';
import type { ChordSpan, Meter } from './dsp/analysis';

export type Stereo = [Float32Array, Float32Array];

export const STEM_LABEL: Record<string, string> = {
  drums: 'Drums',
  bass: 'Bass',
  vocals: 'Vocals / lead',
  guitar: 'Guitar',
  piano: 'Piano',
  other: 'Everything else',
};

export interface SliceFx {
  semis: number;
  length: number; // 1 = unchanged, 2 = twice as long
  gain: number; // dB
  repeat: number; // stutter: play the first 1/n of the slice n times
  reverse: boolean;
  mute: boolean;
}
export const SLICE_DEFAULT: SliceFx = { semis: 0, length: 1, gain: 0, repeat: 1, reverse: false, mute: false };
export const sliceIsPlain = (f?: SliceFx) =>
  !f || (f.semis === 0 && f.length === 1 && f.gain === 0 && f.repeat === 1 && !f.reverse && !f.mute);

export type ChopMode = 'equal' | 'transient' | 'beat' | 'manual';

/** Everything that defines the sample. Undo, snapshots and the dice all work on this. */
export interface Doc {
  start: number;
  end: number;
  main: Block[];
  stemFx: Record<string, Block[]>;
  stemOn: Record<string, boolean>;
  stemGain: Record<string, number>;
  gain: number;
  fadeIn: number;
  fadeOut: number;
  normalize: boolean;
  loop: boolean;
  chopMode: ChopMode;
  chopCount: number;
  cuts: number[]; // hand-placed cuts, as fractions of the sample
  sliceFx: Record<number, SliceFx>;
  order: number[];
  flipMode: 'order' | 'groove';
  ring: boolean;
  seed: number;
}

export interface Analysis {
  bpm: number;
  key: string;
  beatOffset: number;
  barOffset: number;
  env: Float32Array;
  rate: number;
  offset: number;
  chords: ChordSpan[];
}

export interface RenderSpec {
  start: number;
  end: number;
  sr: number;
  bpm: number;
  seed: number;
  loop: boolean;
  key: { root: number; minor: boolean } | null;
  sources: { name: string; gain: number; chain: Block[] }[];
  main: Block[];
  finish: { gain: number; fadeIn: number; fadeOut: number; normalize: boolean; normGain?: number };
  chop: { mode: ChopMode; count: number; cuts: number[] };
  sliceFx: Record<number, SliceFx>;
  meter: boolean;
}

export interface RenderResult {
  L: Float32Array;
  R: Float32Array;
  slices: number[]; // slice starts in the finished sample
  cuts: number[]; // the same cuts before per-slice changes
  bodyLen: number;
  normGain: number;
  meter: Meter | null;
  notes: string[];
  warnings: string[];
}

export interface CrateItem {
  id: number;
  name: string;
  sr: number;
  full: Stereo;
  slices: number[];
  flip: Stereo | null;
  stems: Record<string, Stereo> | null;
  info: string;
}
