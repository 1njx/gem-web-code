import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, expect, it } from 'vitest';

const domSource = readFileSync(new URL('../extension/gemini-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/gemini-content.js', import.meta.url), 'utf8');

let dom: JSDOM | null = null;
afterEach(() => { dom?.window.close(); dom = null; });

/** Gemini's tool approval card (live markup 2026-11-25, trimmed); `off` draws it answered. */
const card = (off = false) => '<div class="attachment-container action-card"><response-element class="no-md"><action-card><remy-confirmation-card-v2>' +
  '<h3 class="header-text"> Gem Web Code Core </h3><div class="body-text"><div class="v2-body-content"><div class="body-text"><p>Let Gemini use <strong>exec command</strong>?</p></div></div>' +
  `<div class="button-row">${["Don't allow", 'Allow once', 'Always allow'].map(b => `<button aria-disabled="${off}">${b}</button>`).join('')}</div></div>` +
  '</remy-confirmation-card-v2></action-card></response-element></div>';
const turn = (id: string, user: string, inner: string, busy = false) => `<div class="conversation-container" id="${id}"><user-query><div class="query-text">${user}</div></user-query>` +
  `<model-response>${busy ? '<div aria-busy="true"></div>' : ''}<message-content><div class="markdown">${inner}</div></message-content></model-response></div>`;

interface Run { results: Array<Record<string, unknown>>; sent: string[]; focused: number; shown: boolean; doc: Document; window: Window }

/**
 * The content script on a chat page holding `history`, handed `command` (a send to that page); `onSend`
 * draws Gemini's reaction to Send. Timers are shortened through CLF_GEMINI_TIMINGS.
 */
async function run(command: Record<string, unknown>, { history = '', onSend = (_doc: Document) => {}, hidden = false, stop = false, stallMs = 1500, hiddenStallMs = 60_000, before = (_run: Run) => {}, stopAfterMs = 0, showOnFocus = false,
  until = (r: Array<Record<string, unknown>>) => r.some(x => ['completed', 'failed'].includes(String(x.stage))), ms = 15_000 } = {}): Promise<Run> {
  dom = new JSDOM(`<a aria-label="Google Account: Pat (pat@example.com)" href="#"></a>
    <infinite-scroller data-test-id="chat-history-container">${history}</infinite-scroller>
    <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea><button aria-label="Send message">send</button>
    ${stop ? '<button aria-label="Stop response">stop</button>' : ''}`,
  { url: 'https://gemini.google.com/app', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const { window } = dom;
  const doc = window.document;
  doc.documentElement.lang = 'en';
  Object.defineProperty(window.HTMLElement.prototype, 'getClientRects', { value() { return [{ width: 10, height: 10 }]; } });
  const state: Run = { results: [], sent: [], focused: 0, shown: !hidden, doc, window: window as unknown as Window };
  if (hidden) Object.defineProperty(window.Document.prototype, 'visibilityState', { get: () => (state.shown ? 'visible' : 'hidden'), configurable: true });
  doc.querySelector('button[aria-label="Send message"]')!.addEventListener('click', () => {
    state.sent.push(doc.querySelector('.ql-editor')!.textContent ?? '');
    doc.querySelector('.ql-editor')!.textContent = '';
    onSend(doc);
  });
  let handed = false;
  const t0 = Date.now();
  (window as unknown as { CLF_GEMINI_TIMINGS: unknown }).CLF_GEMINI_TIMINGS = { stallMs, hiddenStallMs, pressWaitMs: 2000, focusWaitMs: 800, settleMs: 100 };
  (window as unknown as { chrome: unknown }).chrome = { runtime: { id: 'test', lastError: undefined, sendMessage(payload: Record<string, unknown>, reply: (value: unknown) => void) {
    if (payload.type === 'gemini_result') state.results.push(payload);
    if (payload.type === 'gemini_focus') { state.focused++; if (showOnFocus) state.shown = true; }
    const commands = payload.type === 'gemini_state' && !handed ? [{ id: 'send-1', kind: 'send', prompt: 'continue', conversationId: null, connector: null, ...command }] : [];
    if (commands.length) handed = true;
    const stop = stopAfterMs && Date.now() - t0 > stopAfterMs ? ['send-1'] : [];
    setTimeout(() => reply(payload.type === 'gemini_result' && payload.stage === 'sending' ? { ok: true, authorized: true } : { ok: true, commands, stop }), 0);
  } } };
  window.eval(domSource);
  window.eval(contentSource);
  before(state);
  for (const end = Date.now() + ms; Date.now() < end && !until(state.results); ) await new Promise(r => setTimeout(r, 100));
  return state;
}

it('does not take a pressed card with no text as the answer, and waits for the turn Gemini adds after it', async () => {
  const r = await run({ alwaysAllow: 'Gem Web Code Core' }, {
    stallMs: 8000,
    onSend: doc => {
      doc.querySelector('infinite-scroller')!.insertAdjacentHTML('beforeend', turn('t1', 'continue', card()));
      [...doc.querySelectorAll('#t1 button')].find(b => b.textContent === 'Always allow')!.addEventListener('click', () => {
        // Gemini answers the card at once, but draws the next turn only seconds later.
        doc.querySelectorAll('#t1 button').forEach(b => b.setAttribute('aria-disabled', 'true'));
        setTimeout(() => doc.querySelector('infinite-scroller')!.insertAdjacentHTML('beforeend', turn('t2', 'Always allow', '<p>Built it.</p>')), 3000);
      });
    },
  });
  expect(r.results.map(x => x.stage)).toEqual(['sending', 'sent', 'completed']);
  expect(r.results.at(-1)).toMatchObject({ answer: 'Built it.', turnId: 't2' });
}, 30_000);

it('reports a reply stuck with nothing written as stalled, on a shown tab', async () => {
  const r = await run({}, { onSend: doc => doc.querySelector('infinite-scroller')!.insertAdjacentHTML('beforeend', turn('t1', 'continue', '', true)) });
  expect(r.results.at(-1)).toMatchObject({ stage: 'failed', error: 'stalled' });
}, 30_000);

it('also reports a pressed card that Gemini never follows with a turn as stalled', async () => {
  const r = await run({}, { onSend: doc => doc.querySelector('infinite-scroller')!.insertAdjacentHTML('beforeend', turn('t1', 'continue', `<p>Starting.</p>${card(true)}`)) });
  expect(r.results.at(-1)).toMatchObject({ stage: 'failed', error: 'stalled' });
}, 30_000);

it('does not call a hidden tab stalled at once (it draws nothing), and keeps bringing it to the front', async () => {
  const r = await run({}, { hidden: true, ms: 14_000, onSend: doc => doc.querySelector('infinite-scroller')!.insertAdjacentHTML('beforeend', turn('t1', 'continue', '', true)) });
  expect(r.results.map(x => x.stage)).toEqual(['sending', 'sent']);
  // Once per stall period (1.5 s here): Windows often keeps another window in front of the browser.
  expect(r.focused).toBeGreaterThanOrEqual(3);
}, 30_000);

it('recovers a reply still stuck in a hidden tab once it stayed hidden too long (live 2026-11-30)', async () => {
  const r = await run({}, { hidden: true, hiddenStallMs: 5000, onSend: doc => doc.querySelector('infinite-scroller')!.insertAdjacentHTML('beforeend', turn('t1', 'continue', '', true)) });
  expect(r.results.at(-1)).toMatchObject({ stage: 'failed', error: 'stalled' });
  expect(r.focused).toBeGreaterThanOrEqual(2);
}, 30_000);

it('follows a reply it was handed back (watch) without typing or sending anything', async () => {
  const r = await run({ watch: true, prompt: 'build it' }, { history: turn('t0', 'build it', '<p>Already written.</p>') });
  expect(r.sent).toEqual([]);
  expect(r.results.map(x => x.stage)).toEqual(['sent', 'completed']);
  expect(r.results[0]).toMatchObject({ watch: true });
  expect(r.results[1]).toMatchObject({ answer: 'Already written.' });
}, 30_000);

it('a recovery that finds Gemini writing again after its reload follows that reply instead of sending "continue"', async () => {
  const r = await run({ reload: true }, {
    stop: true, history: turn('t0', 'build it', '', true),
    before: s => {
      s.window.sessionStorage.setItem('clf-reloaded', 'send-1');
      setTimeout(() => {
        s.doc.querySelector('button[aria-label="Stop response"]')!.remove();
        s.doc.querySelector('#t0 model-response')!.innerHTML = '<message-content><div class="markdown"><p>Done after all.</p></div></message-content>';
      }, 2000);
    },
  });
  expect(r.sent).toEqual([]);
  expect(r.results.map(x => x.stage)).toEqual(['sent', 'completed']);
  expect(r.results[1]).toMatchObject({ answer: 'Done after all.' });
}, 30_000);

it('stops following once a newer copy of the script took over (the extension reloaded)', async () => {
  const r = await run({}, {
    onSend: doc => {
      doc.querySelector('infinite-scroller')!.insertAdjacentHTML('beforeend', turn('t1', 'continue', '<p>Partial</p>', true));
      doc.body.insertAdjacentHTML('beforeend', '<button aria-label="Stop response">stop</button>');
      setTimeout(() => { (dom!.window as unknown as { __clfGeminiInstance: unknown }).__clfGeminiInstance = {}; }, 1000);
    },
  });
  expect(r.results.at(-1)).toMatchObject({ stage: 'failed', error: 'extension-reloaded' });
}, 30_000);

it('stops following a send the app gave to another page while this tab was silent', async () => {
  const r = await run({}, {
    stopAfterMs: 2000,
    onSend: doc => {
      doc.querySelector('infinite-scroller')!.insertAdjacentHTML('beforeend', turn('t1', 'continue', '<p>Partial</p>', true));
      doc.body.insertAdjacentHTML('beforeend', '<button aria-label="Stop response">stop</button>');
    },
  });
  expect(r.results.at(-1)).toMatchObject({ stage: 'failed', error: 'taken-over' });
}, 30_000);

/** A Full access card in a hidden tab; `lands(n)` says whether press n reaches Gemini, which then answers. */
const hiddenCard = (lands: (n: number) => boolean, presses: boolean[], run: () => Run) => (doc: Document) => {
  doc.querySelector('infinite-scroller')!.insertAdjacentHTML('beforeend', turn('t1', 'continue', card()));
  [...doc.querySelectorAll('#t1 button')].find(b => b.textContent === 'Always allow')!.addEventListener('click', () => {
    presses.push(run().shown);
    if (!lands(presses.length)) return;
    doc.querySelectorAll('#t1 button').forEach(b => b.setAttribute('aria-disabled', 'true'));
    doc.querySelector('infinite-scroller')!.insertAdjacentHTML('beforeend', turn('t2', 'Always allow', '<p>Allowed and done.</p>'));
  });
};

it('brings a hidden tab to the front before pressing a card, and presses once it shows', async () => {
  const presses: boolean[] = [];
  let state: Run | null = null;
  const r = await run({ alwaysAllow: 'Gem Web Code Core' }, { hidden: true, showOnFocus: true, stallMs: 8000,
    before: s => { state = s; }, onSend: hiddenCard(() => true, presses, () => state!) });
  expect(r.focused).toBe(1);
  expect(presses).toEqual([true]);
  expect(r.results.at(-1)).toMatchObject({ stage: 'completed', answer: 'Allowed and done.' });
}, 30_000);

it('presses anyway when the tab cannot be shown, and once more after it shows if that press never reached Gemini', async () => {
  const presses: boolean[] = [];
  let state: Run | null = null;
  const r = await run({ alwaysAllow: 'Gem Web Code Core' }, { hidden: true, stallMs: 8000,
    before: s => { state = s; },
    // The person looks at the tab after the first press (a hidden send waits about 6 s for its chat id first).
    onSend: doc => { hiddenCard(n => n === 2, presses, () => state!)(doc); setTimeout(() => { state!.shown = true; }, 9000); } });
  expect(presses).toEqual([false, true]);
  expect(r.results.at(-1)).toMatchObject({ stage: 'completed', answer: 'Allowed and done.' });
}, 30_000);

it('presses a card pressed on a shown tab only once, however long Gemini takes', async () => {
  const presses: boolean[] = [];
  let state: Run | null = null;
  const r = await run({ alwaysAllow: 'Gem Web Code Core' }, { stallMs: 8000, ms: 7000,
    before: s => { state = s; }, onSend: hiddenCard(() => false, presses, () => state!), until: () => false });
  expect(presses).toEqual([true]);
  expect(r.results.map(x => x.stage)).toEqual(['sending', 'sent']);
}, 30_000);
