/**
 * Dictation through Google's live speech model, used only with the person's own Gemini API key
 * (`googleVoiceApiKey`). The window records; its audio goes to Google over one WebSocket per recording.
 * https://ai.google.dev/gemini-api/docs/live-api/live-transcribe
 */
import { WebSocket } from 'ws';
import type { LocalSession } from './dictation-local.js';

const MODEL = 'models/gemini-transcribe-live-1';
const HOST = 'generativelanguage.googleapis.com';
/** A connection that is not ready after this long is given up. */
const READY_MS = 10_000;
/** After Stop: how long the last phrase may take, and how long to listen on once one arrived. */
const LAST_PHRASE_MS = 2_500;
const AFTER_PHRASE_MS = 500;
/** Google ends a session after 10 minutes. */
const SESSION_MS = 9.5 * 60_000;

export type GoogleReply = { type: 'partial' | 'final'; text: string } | { type: 'stopped' } | { type: 'failed'; badKey: boolean };
type Content = { inputTranscription?: { text?: string }; interimInputTranscription?: { text?: string } };

/** Whether Google accepts this key for the speech model, or cannot be asked now. */
export async function checkGoogleKey(key: string, fetchWith: typeof fetch): Promise<'ok' | 'refused' | 'unreachable'> {
  if (!/^[\w.-]{20,300}$/.test(key)) return 'refused';
  try {
    const response = await fetchWith(`https://${HOST}/v1beta/${MODEL}`,
      { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(READY_MS) });
    return response.ok ? 'ok' : [400, 401, 403].includes(response.status) ? 'refused' : 'unreachable';
  } catch { return 'unreachable'; }
}

/** 16-bit little-endian PCM, as the model takes it. */
function pcm(samples: Float32Array): string {
  const bytes = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, i) => bytes.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32_767), i * 2));
  return bytes.toString('base64');
}

// shortcut: `ws` connects directly, so a PC that reaches the internet only through a proxy gets "not available"
// and the voice on this PC; give it a proxy agent if people report that.
export function openGoogleSession(key: string, reply: (message: GoogleReply) => void,
  url = `wss://${HOST}/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`): LocalSession {
  // In a header, not the address, so the key cannot end up in an error text or a log.
  const socket = new WebSocket(url, { headers: { 'x-goog-api-key': key }, perMessageDeflate: false, maxPayload: 1_048_576 });
  /** What was said before Google was ready; null once it is. */
  let waiting: Float32Array[] | null = [];
  let readyAt = 0;
  let stopping = false;
  let over = false;
  let leaving = false;
  let timer: NodeJS.Timeout = setTimeout(() => finish({ type: 'failed', badKey: false }), READY_MS);

  const finish = (message: GoogleReply | null): void => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    socket.terminate();
    if (message) reply(message);
  };
  const send = (realtimeInput: object): void => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ realtimeInput }));
  };
  const sendAudio = (samples: Float32Array): void => send({ audio: { data: pcm(samples), mimeType: 'audio/pcm;rate=16000' } });
  const stopWithin = (ms: number): void => {
    clearTimeout(timer);
    timer = setTimeout(() => finish({ type: 'stopped' }), ms);
  };
  const endAudio = (): void => { send({ audioStreamEnd: true }); stopWithin(LAST_PHRASE_MS); };

  socket.on('open', () => socket.send(JSON.stringify({ setup: {
    model: MODEL,
    generationConfig: { responseModalities: ['TEXT'] },
    // Word for word: the "SMART" mode obeys spoken edits, so "make it shorter" in a prompt would rewrite it.
    inputAudioTranscription: { languageCodes: [] }
  } })));
  socket.on('message', data => {
    if (over) return;
    let message: { setupComplete?: object; goAway?: object; serverContent?: Content };
    try { message = JSON.parse(String(data)) as typeof message; } catch { return; }
    if (message.setupComplete && waiting) {
      clearTimeout(timer);
      readyAt = Date.now();
      const early = waiting;
      waiting = null;
      early.forEach(sendAudio);
      if (stopping) endAudio();
    }
    if (message.goAway) leaving = true;
    const partial = message.serverContent?.interimInputTranscription?.text;
    const final = message.serverContent?.inputTranscription?.text;
    if (partial) reply({ type: 'partial', text: partial });
    if (final) reply({ type: 'final', text: final });
    if (stopping && !waiting && (partial || final)) stopWithin(final ? AFTER_PHRASE_MS : LAST_PHRASE_MS);
  });
  // `close` follows every error and decides.
  socket.on('error', () => undefined);
  socket.on('close', (code, reason) => {
    const ended = readyAt > 0 && (stopping || leaving || Date.now() - readyAt > SESSION_MS);
    finish(ended ? { type: 'stopped' }
      : { type: 'failed', badKey: (code === 1007 || code === 1008) && /api[ _-]?key|credential|unauthenticated|permission/i.test(String(reason)) });
  });

  return {
    audio: samples => { if (waiting) waiting.push(samples); else sendAudio(samples); },
    stop: () => {
      if (stopping) return;
      stopping = true;
      if (!waiting) endAudio();
    },
    close: () => finish(null)
  };
}
