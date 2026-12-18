/**
 * Speech-to-text events from the opt-in recognizer. Audio the window records crosses IPC in memory only.
 * `engine` on listening says which Windows recognizer runs: `modern` is Windows' online
 * dictation (punctuation, current accuracy), `legacy` the offline System.Speech fallback.
 */
export type DictationEngine = 'modern' | 'legacy';
export type DictationEvent =
  // `download`: progress of the on-device model while Windows dictation stands in for it.
  | { type: 'status'; status: 'starting' | 'listening' | 'stopped'; engine?: DictationEngine; download?: number | 'failed' }
  | { type: 'partial' | 'final'; text: string }
  // `key`: Google refused the saved key, so the window asks for another.
  | { type: 'error'; message: string; key?: true };

/** Ignore untrusted child stdout, malformed JSON and implausibly large transcripts. */
export function parseDictationEvent(line: string): DictationEvent | null {
  if (!line || line.length > 16_384) return null;
  let value: unknown;
  try { value = JSON.parse(line); } catch { return null; }
  if (!value || typeof value !== 'object') return null;
  const event = value as Record<string, unknown>;
  if (event.type === 'status' && ['starting', 'listening', 'stopped'].includes(String(event.status))) {
    const status = event.status as 'starting' | 'listening' | 'stopped';
    return status === 'listening' && (event.engine === 'modern' || event.engine === 'legacy')
      ? { type: 'status', status, engine: event.engine } : { type: 'status', status };
  }
  if ((event.type === 'partial' || event.type === 'final') && typeof event.text === 'string') {
    const text = event.text.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, 4_000).trim();
    return text ? { type: event.type, text } : null;
  }
  if (event.type === 'error' && typeof event.message === 'string') {
    const message = event.message.replace(/[\u0000-\u001f]/g, ' ').slice(0, 240).trim();
    return { type: 'error', message: message || 'Speech recognition failed' };
  }
  return null;
}
