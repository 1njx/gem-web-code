import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createSegmenter, SAMPLE_RATE } from '../src/main/dictation-segmenter.js';

vi.mock('electron', () => ({ utilityProcess: {} }));
const { downloadVerified, initLocalDictation, localDictationState, VOICE_ASSETS } =
  await import('../src/main/dictation-local.js');

/** `seconds` of a tone loud enough to count as speech, or of silence. */
const audio = (seconds: number, level = 0.2) =>
  Float32Array.from({ length: Math.round(seconds * SAMPLE_RATE) }, (_, i) => level * Math.sin(i / 3));

function record() {
  const events: string[] = [];
  const heard: number[] = [];
  const segmenter = createSegmenter(samples => {
    heard.push(samples.length / SAMPLE_RATE);
    return ` ${heard.length} `;
  }, (type, text) => events.push(`${type}:${text}`));
  // The window sends 128 ms at a time.
  const play = (samples: Float32Array): void => {
    for (let at = 0; at < samples.length; at += 2048) { segmenter.push(samples.subarray(at, at + 2048)); segmenter.tick(); }
  };
  return { events, heard, segmenter, play };
}

describe('on-device dictation utterances', () => {
  it('never transcribes silence', () => {
    const { events, segmenter, play } = record();
    play(audio(5, 0));
    segmenter.flush();
    expect(events).toEqual([]);
  });

  it('shows partial text while speaking, one final at a pause, and then starts over', () => {
    const { events, heard, segmenter, play } = record();
    play(audio(2));
    expect(events.filter(event => event.startsWith('partial')).length).toBeGreaterThan(1);
    play(audio(1.5, 0));
    const finals = () => events.filter(event => event.startsWith('final'));
    expect(finals()).toHaveLength(1);
    play(audio(1));
    // The second utterance does not carry the first one's audio.
    expect(heard.at(-1)).toBeLessThan(2);
    segmenter.flush();
    expect(finals()).toHaveLength(2);
    segmenter.flush();
    expect(finals()).toHaveLength(2);
  });

  it('cuts someone who never pauses without losing audio', () => {
    const { events, segmenter, play } = record();
    const heardFinals: number[] = [];
    const counting = createSegmenter(samples => String(samples.length), (type, text) => { if (type === 'final') heardFinals.push(Number(text)); });
    for (let second = 0; second < 40; second++) { counting.push(audio(1)); counting.tick(); }
    counting.flush();
    expect(heardFinals.length).toBeGreaterThan(1);
    expect(Math.max(...heardFinals)).toBeLessThanOrEqual(26 * SAMPLE_RATE);
    expect(heardFinals.reduce((sum, count) => sum + count, 0)).toBe(40 * SAMPLE_RATE);
    play(audio(0.1));
    segmenter.flush();
    expect(events.at(-1)).toMatch(/^final/);
  });
});

describe('on-device dictation download', () => {
  const bytes = Buffer.from('a pinned model file');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const asset = { file: 'model.onnx', url: 'https://example.test/model.onnx', size: bytes.length, sha256 };
  const serve = (body: Buffer) => (async () => new Response(new Uint8Array(body))) as typeof fetch;

  it('pins a full SHA-256 for every file', () => {
    for (const each of VOICE_ASSETS) expect(each.sha256, each.file).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps only a file whose size and checksum match', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cos-voice-'));
    const target = path.join(directory, asset.file);
    try {
      for (const wrong of [Buffer.from('a tampered model !!'), bytes.subarray(0, 5), Buffer.concat([bytes, bytes])]) {
        await expect(downloadVerified(asset, target, serve(wrong), () => undefined)).rejects.toThrow('model.onnx');
        expect(fs.readdirSync(directory)).toEqual([]);
      }
      await downloadVerified(asset, target, serve(bytes), () => undefined);
      expect(fs.readFileSync(target)).toEqual(bytes);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  it('is offered only where the model can run', () => {
    expect(localDictationState('win32', 'x64')).toBe('unsupported');
    initLocalDictation(os.tmpdir(), fetch, 'en-US');
    expect(['absent', 'ready']).toContain(localDictationState('win32', 'x64'));
    expect(localDictationState('win32', 'arm64')).toBe('unsupported');
    expect(localDictationState('darwin', 'x64')).toBe('unsupported');
    initLocalDictation(os.tmpdir(), fetch, 'ja-JP');
    expect(localDictationState('win32', 'x64')).toBe('unsupported');
  });
});
