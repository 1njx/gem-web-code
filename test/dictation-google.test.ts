import type { IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { checkGoogleKey, openGoogleSession, type GoogleReply } from '../src/main/dictation-google.js';

const KEY = `AQ.${'k'.repeat(40)}`;
let server: WebSocketServer | null = null;
afterEach(() => { for (const client of server?.clients ?? []) client.terminate(); server?.close(); server = null; });

/** A stand-in for Google's side of the Live API; `answer` sees each message the app sends. */
async function google(answer: (message: Record<string, any>, socket: WebSocket) => void) {
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  const seen: Array<Record<string, any>> = [];
  const requests: IncomingMessage[] = [];
  server.on('connection', (socket, request) => {
    requests.push(request);
    socket.on('message', data => { const message = JSON.parse(String(data)); seen.push(message); answer(message, socket); });
  });
  await new Promise(resolve => server!.once('listening', resolve));
  const replies: GoogleReply[] = [];
  const session = openGoogleSession(KEY, reply => replies.push(reply), `ws://127.0.0.1:${(server.address() as AddressInfo).port}/live`);
  return { session, replies, seen, requests };
}
const say = (socket: WebSocket, message: object) => socket.send(JSON.stringify(message));

describe('Google dictation session', () => {
  it('holds early speech until Google is ready, shows words as they come, and keeps the last phrase on Stop', async () => {
    let ready = () => undefined as void;
    const { session, replies, seen, requests } = await google((message, socket) => {
      if (message.setup) ready = () => say(socket, { setupComplete: {} });
      if (message.realtimeInput?.audio) say(socket, { serverContent: { interimInputTranscription: { text: 'hello wor' } } });
      if (message.realtimeInput?.audioStreamEnd) say(socket, { serverContent: { inputTranscription: { text: 'Hello world.' } } });
    });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]!.setup).toMatchObject({ model: 'models/gemini-transcribe-live-1', generationConfig: { responseModalities: ['TEXT'] } });
    // SMART would obey words like "make it shorter" in a dictated prompt.
    expect(seen[0]!.setup.inputAudioTranscription).not.toHaveProperty('mode');
    expect(requests[0]!.headers['x-goog-api-key']).toBe(KEY);
    expect(requests[0]!.url).not.toContain(KEY);

    session.audio(Float32Array.from([0, 1, -1, 2]));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(seen).toHaveLength(1);
    ready();
    await vi.waitFor(() => expect(replies).toEqual([{ type: 'partial', text: 'hello wor' }]));
    const { data, mimeType } = seen[1]!.realtimeInput.audio;
    expect(mimeType).toBe('audio/pcm;rate=16000');
    const pcm = Buffer.from(data, 'base64');
    expect([0, 2, 4, 6].map(at => pcm.readInt16LE(at))).toEqual([0, 32_767, -32_767, 32_767]);

    session.stop();
    await vi.waitFor(() => expect(replies.slice(1)).toEqual([{ type: 'final', text: 'Hello world.' }, { type: 'stopped' }]), 4_000);
  });

  it('tells a refused key from any other failure', async () => {
    const refused = await google((_message, socket) => socket.close(1007, 'API key not valid. Please pass a valid API key.'));
    await vi.waitFor(() => expect(refused.replies).toEqual([{ type: 'failed', badKey: true }]));
    server!.close();
    const quota = await google((_message, socket) => socket.close(1011, 'RESOURCE_EXHAUSTED'));
    await vi.waitFor(() => expect(quota.replies).toEqual([{ type: 'failed', badKey: false }]));
  });

  it('ends quietly when Google closes a long session, and says nothing once the app closed it', async () => {
    const long = await google((message, socket) => {
      if (message.setup) { say(socket, { setupComplete: {} }); say(socket, { goAway: { timeLeft: '0s' } }); socket.close(1011, 'DEADLINE_EXCEEDED'); }
    });
    await vi.waitFor(() => expect(long.replies).toEqual([{ type: 'stopped' }]));
    server!.close();
    const closed = await google(() => undefined);
    await vi.waitFor(() => expect(closed.seen).toHaveLength(1));
    closed.session.close();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(closed.replies).toEqual([]);
  });
});

it('checks a key with Google without putting it in the address', async () => {
  const fetchWith = vi.fn(async () => new Response('{}', { status: 200 }));
  expect(await checkGoogleKey(KEY, fetchWith as typeof fetch)).toBe('ok');
  const [url, init] = fetchWith.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).not.toContain(KEY);
  expect(init.headers).toEqual({ 'x-goog-api-key': KEY });
  for (const [status, answer] of [[400, 'refused'], [401, 'refused'], [403, 'refused'], [503, 'unreachable']] as const)
    expect(await checkGoogleKey(KEY, (async () => new Response('', { status })) as typeof fetch)).toBe(answer);
  expect(await checkGoogleKey(KEY, (async () => { throw new TypeError('offline'); }) as typeof fetch)).toBe('unreachable');
  fetchWith.mockClear();
  expect(await checkGoogleKey('my key\u2026', fetchWith as typeof fetch)).toBe('refused');
  expect(fetchWith).not.toHaveBeenCalled();
});
