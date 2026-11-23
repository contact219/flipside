import { beatPhase, detectBpm, detectChords, detectKey, findOnsets, monoMix, onsetEnvelope } from './dsp/analysis';
import { separate } from './dsp/stems';
import { W, clearCache, render } from './render';

const post = (msg: unknown, transfer: Transferable[] = []) =>
  (self as unknown as { postMessage(m: unknown, t: Transferable[]): void }).postMessage(msg, transfer);

function analyzeSong(bpmOverride?: number) {
  const [L, R] = W.song!;
  const mono = monoMix(L, R);
  const e = onsetEnvelope(mono, W.sr);
  const bpm = bpmOverride ?? detectBpm(e.env, e.rate);
  const ph = beatPhase(e, bpm);
  const key = detectKey(mono, W.sr);
  const chords = detectChords(mono, W.sr, bpm, ph.barOffset);
  W.chords = chords;
  return { bpm, key, ...ph, env: e.env, rate: e.rate, offset: e.offset, chords };
}

self.onmessage = async (ev: MessageEvent) => {
  const { id, op, data } = ev.data;
  try {
    let result: unknown = true;
    const transfer: Transferable[] = [];
    if (op === 'load') {
      W.song = [data.L, data.R];
      W.sr = data.sr;
      W.songVer++;
      W.stems = null;
      W.stemVer++;
      clearCache();
    } else if (op === 'analyze') {
      const r = analyzeSong();
      result = r;
      transfer.push(r.env.buffer);
    } else if (op === 'chords') {
      // the song tempo was corrected by hand: redo the chord grid
      const mono = monoMix(W.song![0], W.song![1]);
      W.chords = detectChords(mono, W.sr, data.bpm, data.barOffset);
      result = W.chords;
    } else if (op === 'analyzeLoop') {
      const mono = monoMix(data.L, data.R);
      const e = onsetEnvelope(mono, data.sr);
      const bpm = detectBpm(e.env, e.rate);
      const hits = findOnsets(e, 0.06, 0.12).map((o) => ({ t: o.t, s: o.s }));
      W.drum = [data.L, data.R];
      W.drumVer++;
      result = { bpm, hits };
    } else if (op === 'stems') {
      const r = separate(W.song![0], W.song![1], W.sr, (p) => post({ id, progress: p }));
      W.stems = { drums: r.drums, bass: r.bass, vocals: r.vocals, other: r.other };
      W.stemVer++;
      result = { names: ['drums', 'bass', 'vocals', 'other'], mono: r.mono };
    } else if (op === 'setStems') {
      W.stems = data.stems;
      W.stemVer++;
    } else if (op === 'setCorpus') {
      W.corpus = [data.L, data.R];
      W.corpusVer++;
    } else if (op === 'setAiUrl') {
      W.aiUrl = data.url;
    } else if (op === 'render') {
      const r = await render(data);
      result = r;
      transfer.push(r.L.buffer, r.R.buffer);
    } else {
      throw new Error(`unknown op ${op}`);
    }
    post({ id, ok: true, result }, transfer);
  } catch (err) {
    post({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
    if (err instanceof Error) console.error('[worker]', op, err.stack);
  }
};
