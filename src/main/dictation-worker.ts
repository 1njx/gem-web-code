/**
 * Runs the on-device speech model in its own utility process, so loading and decoding it never stall
 * the app and ending the process frees its memory. See `dictation-local.ts` for its owner.
 */
import path from 'node:path';
import { createSegmenter, SAMPLE_RATE } from './dictation-segmenter.js';

type Sherpa = {
  createOfflineRecognizer: (config: object) => unknown;
  createOfflineStream: (recognizer: unknown) => unknown;
  acceptWaveformOffline: (stream: unknown, wave: { samples: Float32Array; sampleRate: number }) => void;
  decodeOfflineStream: (recognizer: unknown, stream: unknown) => void;
  getOfflineStreamResultAsJson: (stream: unknown) => string;
};
export type WorkerRequest = { session: number } & ({ type: 'audio'; samples: Float32Array } | { type: 'stop' });
export type WorkerReply = { session: number } & ({ type: 'partial' | 'final'; text: string } | { type: 'stopped' });

const [runtime, model, threads] = process.argv.slice(-3) as [string, string, string];
const addon = { exports: {} as Sherpa };
process.dlopen(addon, path.join(runtime, 'sherpa-onnx.node'));
const sherpa = addon.exports;
const file = (name: string): string => path.join(model, name);
const recognizer = sherpa.createOfflineRecognizer({
  featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
  modelConfig: {
    transducer: { encoder: file('encoder.int8.onnx'), decoder: file('decoder.int8.onnx'), joiner: file('joiner.int8.onnx') },
    tokens: file('tokens.txt'), numThreads: Number(threads), provider: 'cpu', modelType: 'nemo_transducer'
  }
});
const transcribe = (samples: Float32Array): string => {
  const stream = sherpa.createOfflineStream(recognizer);
  sherpa.acceptWaveformOffline(stream, { samples, sampleRate: SAMPLE_RATE });
  sherpa.decodeOfflineStream(recognizer, stream);
  return String((JSON.parse(sherpa.getOfflineStreamResultAsJson(stream)) as { text?: string }).text ?? '');
};

let session = 0;
let segmenter = createSegmenter(transcribe, () => undefined);
let scheduled = false;
const reply = (message: WorkerReply): void => process.parentPort.postMessage(message);

process.parentPort.on('message', ({ data }: { data: WorkerRequest }) => {
  if (data.session !== session) {
    session = data.session;
    const owner = session;
    segmenter = createSegmenter(transcribe, (type, text) => reply({ type, text, session: owner }));
  }
  if (data.type === 'stop') {
    segmenter.flush();
    reply({ type: 'stopped', session });
    return;
  }
  segmenter.push(data.samples);
  // Audio that queued up behind a slow decode is all taken in before the next one.
  if (scheduled) return;
  scheduled = true;
  setImmediate(() => { scheduled = false; segmenter.tick(); });
});
