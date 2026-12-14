/**
 * Splits one recording into utterances at pauses. The utterance in progress is transcribed again as it
 * grows (the partial text), once more when the speaker pauses (the final text), and then dropped.
 */
export const SAMPLE_RATE = 16_000;
const FRAME = SAMPLE_RATE / 10;
/** RMS below this is silence on any microphone. */
const SPEECH_FLOOR = 0.006;
/** Quiet frames (0.8 s) that end an utterance. */
const PAUSE_FRAMES = 8;
const PARTIAL_EVERY = SAMPLE_RATE * 0.6;
const LEAD_IN = SAMPLE_RATE / 2;
/** Someone who never pauses is still cut here, at the quietest moment of the last 10 seconds. */
const MAX_UTTERANCE = SAMPLE_RATE * 25;

export function createSegmenter(
  transcribe: (samples: Float32Array) => string,
  emit: (type: 'partial' | 'final', text: string) => void
) {
  let pending = new Float32Array(SAMPLE_RATE * 30);
  let length = 0;
  let decoded = 0;

  const levels = (): number[] => {
    const rms: number[] = [];
    for (let start = 0; start + FRAME <= length; start += FRAME) {
      let sum = 0;
      for (let i = start; i < start + FRAME; i++) sum += pending[i]! * pending[i]!;
      rms.push(Math.sqrt(sum / FRAME));
    }
    return rms;
  };
  const drop = (count: number): void => {
    pending.copyWithin(0, count, length);
    length -= count;
    decoded = 0;
  };
  const report = (type: 'partial' | 'final', count: number): void => {
    const text = transcribe(pending.slice(0, count)).trim();
    if (text) emit(type, text);
  };

  return {
    push(samples: Float32Array): void {
      if (length + samples.length > pending.length) {
        const grown = new Float32Array((length + samples.length) * 2);
        grown.set(pending.subarray(0, length));
        pending = grown;
      }
      pending.set(samples, length);
      length += samples.length;
    },
    tick(): void {
      const rms = levels();
      const loudest = Math.max(0, ...rms);
      if (loudest < SPEECH_FLOOR) {
        if (length > LEAD_IN) drop(length - LEAD_IN);
        return;
      }
      const quiet = Math.max(SPEECH_FLOOR, loudest * 0.15);
      if (rms.length > PAUSE_FRAMES && rms.slice(-PAUSE_FRAMES).every(level => level < quiet)) {
        report('final', length);
        drop(length);
      } else if (length >= MAX_UTTERANCE) {
        let cut = rms.length - 1;
        for (let i = Math.max(0, rms.length - 100); i < rms.length; i++) if (rms[i]! < rms[cut]!) cut = i;
        const count = (cut + 1) * FRAME;
        report('final', count);
        drop(count);
      } else if (length - decoded >= PARTIAL_EVERY) {
        decoded = length;
        report('partial', length);
      }
    },
    /** Stop: report whatever speech is still waiting for its pause. */
    flush(): void {
      if (Math.max(0, ...levels()) >= SPEECH_FLOOR) report('final', length);
      drop(length);
    }
  };
}
