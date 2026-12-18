import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, expect, it } from 'vitest';

const domSource = readFileSync(new URL('../extension/gemini-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/gemini-content.js', import.meta.url), 'utf8');

let dom: JSDOM | null = null;
afterEach(() => { dom?.window.close(); dom = null; });

/** The content script on a Gemini page at `url`, handed one new-chat send; returns what it reported. */
async function sendFrom(url: string, { composerAfterMs = -1 } = {}) {
  dom = new JSDOM('<a aria-label="Google Account: Pat (pat@example.com)" href="#"></a><main id="main"></main>',
    { url, runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const { window } = dom;
  window.document.documentElement.lang = 'en';
  if (composerAfterMs >= 0) {
    setTimeout(() => {
      window.document.getElementById('main')!.innerHTML = '<rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>';
    }, composerAfterMs);
  }
  const results: Array<Record<string, unknown>> = [];
  let handed = false;
  (window as unknown as { chrome: unknown }).chrome = { runtime: { id: 'test', lastError: undefined, sendMessage(payload: Record<string, unknown>, reply: (value: unknown) => void) {
    if (payload.type === 'gemini_result') results.push(payload);
    const commands = payload.type === 'gemini_state' && !handed ? [{ id: 'send-1', kind: 'send', prompt: 'hi', conversationId: null, connector: null }] : [];
    if (commands.length) handed = true;
    // Withholding the go-ahead keeps the test from pressing Send.
    setTimeout(() => reply(payload.type === 'gemini_result' && payload.stage === 'sending' ? { ok: true, authorized: false } : { ok: true, commands }), 0);
  } } };
  window.eval(domSource);
  window.eval(contentSource);
  for (const end = Date.now() + 5000; Date.now() < end && !results.some(r => ['navigating', 'failed'].includes(String(r.stage))); ) await new Promise(r => setTimeout(r, 50));
  return results;
}

it('opens /app for a new chat when handed a send on a page without a composer (custom apps)', async () => {
  const results = await sendFrom('https://gemini.google.com/customize/connectors');
  expect(results[0]).toMatchObject({ id: 'send-1', stage: 'navigating' });
});

it('waits on /app for a composer drawn late, then fills it and asks the app before sending', async () => {
  const results = await sendFrom('https://gemini.google.com/app', { composerAfterMs: 500 });
  expect(results.map(r => r.stage)).toEqual(['sending', 'failed']);
  expect(results[1]).toMatchObject({ error: 'withdrawn' });
});

/** One authorized new-chat send that Gemini answers with `answerHtml` (inside its model-response); returns what was reported. */
async function sendAnswered(answerHtml: string, { appAwayOnce = false, hidden = false, log = [] as string[] } = {}) {
  dom = new JSDOM(`<a aria-label="Google Account: Pat (pat@example.com)" href="#"></a>
    <infinite-scroller data-test-id="chat-history-container"></infinite-scroller>
    <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea><button aria-label="Send message">send</button>`,
  { url: 'https://gemini.google.com/app', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const { window } = dom;
  const doc = window.document;
  doc.documentElement.lang = 'en';
  Object.defineProperty(window.HTMLElement.prototype, 'getClientRects', { value() { return [{ width: 10, height: 10 }]; } });
  if (hidden) Object.defineProperty(window.Document.prototype, 'visibilityState', { configurable: true, get: () => hidden ? 'hidden' : 'visible' });
  // Gemini takes the message, draws the answer and drops Stop, but leaves aria-busy on (as live in a covered tab).
  doc.querySelector('button[aria-label="Send message"]')!.addEventListener('click', () => {
    doc.querySelector('.ql-editor')!.textContent = '';
    doc.querySelector('infinite-scroller')!.innerHTML = '<div class="conversation-container" id="turn1"><user-query><div class="query-text">hi</div></user-query>' +
      `<model-response>${answerHtml}</model-response></div>`;
  });
  const results: Array<Record<string, unknown>> = [];
  let handed = false;
  (window as unknown as { chrome: unknown }).chrome = { runtime: { id: 'test', lastError: undefined, sendMessage(payload: Record<string, unknown>, reply: (value: unknown) => void) {
    if (payload.type === 'gemini_result') results.push(payload);
    const commands = payload.type === 'gemini_state' && !handed ? [{ id: 'send-1', kind: 'send', prompt: 'hi', conversationId: null, connector: null }] : [];
    if (commands.length) handed = true;
    if (payload.type === 'gemini_draw') { log.push(`draw:${payload.on}`); hidden = hidden && !payload.on; }
    if (payload.type === 'gemini_result') log.push(`${payload.stage}${hidden ? ' (hidden)' : ''}`);
    const away = appAwayOnce && payload.type === 'gemini_result' && payload.stage === 'sending' && results.filter(r => r.stage === 'sending').length === 1;
    setTimeout(() => reply(away ? { ok: false, unreachable: true } : payload.type === 'gemini_result' && payload.stage === 'sending' ? { ok: true, authorized: true } : { ok: true, commands }), 0);
  } } };
  window.eval(domSource);
  window.eval(contentSource);
  for (const end = Date.now() + 20_000; Date.now() < end && !results.some(r => ['completed', 'failed'].includes(String(r.stage))); ) await new Promise(r => setTimeout(r, 100));
  return results;
}

it('asks again to send when the app was restarting, instead of dropping the typed message (live 2026-12-15)', async () => {
  const results = await sendAnswered('<div class="markdown">Hello there.</div>', { appAwayOnce: true });
  expect(results.map(r => r.stage)).toEqual(['sending', 'sending', 'sent', 'completed']);
}, 25_000);

it("takes a finished answer whose busy marker a covered tab never cleared, once its text held still", async () => {
  const results = await sendAnswered('<div aria-busy="true"><message-content><div class="markdown"><p>I can see one folder.</p></div></message-content></div>');
  expect(results.map(r => r.stage)).toEqual(['sending', 'sent', 'completed']);
  expect(results[2]).toMatchObject({ answer: 'I can see one folder.' });
}, 30_000);

it("reports Gemini's usage-limit notice given as the reply as a usage-limit failure, keeping Gemini's words", async () => {
  const notice = "You've reached your limit for 2.5 Pro until Nov 29, 3:00 PM. Upgrade to Google AI Pro for higher limits.";
  const results = await sendAnswered(`<message-content><div class="markdown"><p>${notice}</p></div></message-content>`);
  expect(results.map(r => r.stage)).toEqual(['sending', 'sent', 'failed']);
  expect(results[2]).toMatchObject({ error: `usage-limit: ${notice}`, quota: true });
}, 30_000);

it('takes an answer that only talks about limits as an answer', async () => {
  const results = await sendAnswered('<message-content><div class="markdown"><p>The free plan has a daily limit on 2.5 Pro.</p></div></message-content>');
  expect(results.map(r => r.stage)).toEqual(['sending', 'sent', 'completed']);
}, 30_000);

it('has a page in a minimized window drawn before it types, and lets it go once answered (live 2026-12-17)', async () => {
  const log: string[] = [];
  await sendAnswered('<message-content><div class="markdown"><p>OK</p></div></message-content>', { hidden: true, log });
  await new Promise(r => setTimeout(r, 100));
  expect(log).toEqual(['draw:true', 'sending', 'sent', 'completed', 'draw:false']);
}, 25_000);

/** Gemini's tool approval card as drawn inside an answer (live markup 2026-11-25, trimmed). */
const CARD = '<div class="attachment-container action-card"><response-element class="no-md"><action-card><div class="container"><remy-confirmation-card-v2>' +
  '<h3 class="header-text"> Gem Web Code Core </h3><div class="body-text"><div class="v2-body-content"><div class="body-row"><div class="body-text body-text--collapsed">' +
  '<p>Let Gemini use <strong>exec command</strong>?</p></div></div><div class="disclaimer-text"><p>Choose to let Gemini take action on this app without asking again.</p></div>' +
  '<div class="button-row"><button>Don\'t allow</button><button>Allow once</button><button aria-disabled="false"><span>Always allow</span></button></div></div></div>' +
  '</remy-confirmation-card-v2></div></action-card></response-element></div>';

/** One authorized send on a page whose answer first asks for approval; `answer()` draws the real answer. */
async function sendWithApproval(alwaysAllow: string | null, until: (results: Array<Record<string, unknown>>) => boolean,
  { connector = null as string | null, cardApp = 'Gem Web Code Core', offered = [] as string[], choice = null as (() => string | null) | null, thinking = '', slow = false } = {}) {
  dom = new JSDOM(`<a aria-label="Google Account: Pat (pat@example.com)" href="#"></a>
    <infinite-scroller data-test-id="chat-history-container"></infinite-scroller>
    <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea><button aria-label="Send message">send</button>`,
  { url: 'https://gemini.google.com/app', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const { window } = dom;
  const doc = window.document;
  doc.documentElement.lang = 'en';
  Object.defineProperty(window.HTMLElement.prototype, 'getClientRects', { value() { return [{ width: 10, height: 10 }]; } });
  const answer = () => { doc.querySelector('.markdown')!.innerHTML = '<p>Your folder has 3 files.</p>'; };
  doc.querySelector('button[aria-label="Send message"]')!.addEventListener('click', () => {
    doc.querySelector('.ql-editor')!.textContent = '';
    doc.querySelector('infinite-scroller')!.innerHTML = '<div class="conversation-container" id="turn1"><user-query><div class="query-text">list my files</div></user-query>' +
      `<model-response>${thinking ? `<thinking-overlay><div class="thinking-container"><div class="animated-thinking-content"><span>${thinking}</span></div></div></thinking-overlay>` : ''}` +
      `<message-content><div class="markdown">${CARD.replace('Gem Web Code Core', cardApp)}</div></message-content></model-response></div>`;
    const buttons = [...doc.querySelectorAll('remy-confirmation-card-v2 button')];
    // A slow Gemini takes the press but draws nothing for a while.
    buttons.find(b => b.textContent === 'Always allow')!.addEventListener('click', () => { pressed.push('Always allow'); if (!slow) answer(); });
    buttons.find(b => b.textContent === 'Allow once')!.addEventListener('click', () => { pressed.push('Allow once'); answer(); });
    buttons.find(b => b.textContent === "Don't allow")!.addEventListener('click', () => { pressed.push("Don't allow"); answer(); });
  });
  const results: Array<Record<string, unknown>> = [];
  const focused: unknown[] = [];
  const pressed: string[] = [];
  let handed = false;
  (window as unknown as { chrome: unknown }).chrome = { runtime: { id: 'test', lastError: undefined, sendMessage(payload: Record<string, unknown>, reply: (value: unknown) => void) {
    if (payload.type === 'gemini_result') results.push(payload);
    if (payload.type === 'gemini_focus') focused.push(payload);
    const commands = payload.type === 'gemini_state' && !handed ? [{ id: 'send-1', kind: 'send', prompt: 'list my files', conversationId: null, connector, alwaysAllow }] : [];
    if (commands.length) handed = true;
    const picked = payload.type === 'gemini_result' && payload.stage === 'approval' && payload.approval ? choice?.() : null;
    setTimeout(() => reply(payload.type === 'gemini_result' && payload.stage === 'sending' ? { ok: true, authorized: true } : { ok: true, commands, ...(picked ? { choice: picked } : {}) }), 0);
  } } };
  window.eval(domSource);
  // Gemini's @ menu offers only these app names; the chip itself is not drawn here.
  const mentioned: string[] = [];
  const api = (window as unknown as { CLF_GEMINI_DOM: { mentionConnector: (name: string) => Promise<boolean>; appendPrompt: (text: string) => boolean } }).CLF_GEMINI_DOM;
  api.mentionConnector = async name => { mentioned.push(name); return offered.includes(name); };
  // jsdom has no execCommand; the prompt after a mention is typed into the box directly.
  api.appendPrompt = text => { doc.querySelector('.ql-editor')!.textContent += text; return true; };
  window.eval(contentSource);
  for (const end = Date.now() + 20_000; Date.now() < end && !until(results); ) await new Promise(r => setTimeout(r, 100));
  return { results, focused, answer, mentioned, pressed };
}

it("never reports Gemini's tool approval card as the answer; Full access presses Always allow on this app's card", async () => {
  const { results, focused } = await sendWithApproval('Gem Web Code Core', r => r.some(x => ['completed', 'failed'].includes(String(x.stage))));
  expect(results.map(r => r.stage)).toEqual(['sending', 'sent', 'completed']);
  expect(results[2]).toMatchObject({ answer: 'Your folder has 3 files.' });
  expect(focused).toEqual([]);
}, 30_000);

it('mentions Core under the name Gemini gives it, "Chat On Steroids Core", first, and Full access answers its card', async () => {
  const done = (r: Array<Record<string, unknown>>) => r.some(x => ['completed', 'failed'].includes(String(x.stage)));
  const { results, mentioned } = await sendWithApproval('Gem Web Code Core', done,
    { connector: 'Gem Web Code Core', cardApp: 'Chat On Steroids Core', offered: ['Chat On Steroids Core'] });
  expect(mentioned).toEqual(['Chat On Steroids Core']);
  expect(results.map(r => r.stage)).toEqual(['sending', 'sent', 'completed']);
  dom!.window.close(); dom = null;
  const missing = await sendWithApproval(null, done, { connector: 'Gem Web Code Core', offered: [] });
  expect(missing.results.at(-1)).toMatchObject({ stage: 'failed', error: 'connector-not-offered', connector: 'Gem Web Code Core' });
}, 60_000);

it("without Full access it waits on the card, reports it to the app while it waits, then takes the real answer", async () => {
  let answered = false;
  const run = await sendWithApproval(null, r => {
    if (!answered && r.some(x => x.stage === 'approval')) { answered = true; setTimeout(() => drawAnswer(), 1500); }
    return r.some(x => ['completed', 'failed'].includes(String(x.stage)));
  });
  function drawAnswer() { (dom!.window.document.querySelector('.markdown') as HTMLElement).innerHTML = '<p>Your folder has 3 files.</p>'; }
  const stages = run.results.map(r => r.stage);
  // The waiting card is reported again every 1.5 s (each reply may carry an answer from the app), then cleared once.
  expect(stages.slice(0, 3)).toEqual(['sending', 'sent', 'approval']);
  expect(stages.slice(-2)).toEqual(['approval', 'completed']);
  expect(run.results[2]).toMatchObject({ approval: 'Gem Web Code Core: Let Gemini use exec command?' });
  expect(run.results.at(-2)).toMatchObject({ approval: '' });
  expect(run.results.at(-1)).toMatchObject({ answer: 'Your folder has 3 files.' });
  // The app shows the card itself now, so Gemini's tab is not pulled to the front.
  expect(run.focused).toHaveLength(0);
}, 30_000);

it.each([['once', 'Allow once'], ['deny', "Don't allow"]])("presses Gemini's button when the person chose %s in the app", async (choice, button) => {
  const run = await sendWithApproval(null, r => r.some(x => ['completed', 'failed'].includes(String(x.stage))), { choice: () => choice });
  expect(run.pressed).toEqual([button]);
  expect(run.results.at(-1)).toMatchObject({ stage: 'completed', answer: 'Your folder has 3 files.' });
}, 30_000);

it("reports Gemini's thinking headline while it works", async () => {
  const run = await sendWithApproval('Gem Web Code Core', r => r.some(x => ['completed', 'failed'].includes(String(x.stage))), { thinking: 'Calculating prime numbers' });
  expect(run.results.filter(r => r.stage === 'thinking')).toEqual([expect.objectContaining({ thinking: 'Calculating prime numbers' })]);
}, 30_000);

it("Full access also presses Always allow on this app's Plugins card", async () => {
  const { results } = await sendWithApproval('Gem Web Code Core', r => r.some(x => ['completed', 'failed'].includes(String(x.stage))),
    { cardApp: 'Chat On Steroids Plugins' });
  expect(results.map(r => r.stage)).toEqual(['sending', 'sent', 'completed']);
}, 30_000);

it('presses a card once, even when Gemini is slow to take it (each press adds a turn in Gemini)', async () => {
  const slowStart = Date.now();
  const slow = await sendWithApproval('Gem Web Code Core', () => Date.now() - slowStart > 12_000, { slow: true });
  expect(slow.pressed).toEqual(['Always allow']);
  expect(slow.results.map(r => r.stage)).toEqual(['sending', 'sent']);
}, 40_000);

it("Full access leaves another app's approval card to the person", async () => {
  const { results } = await sendWithApproval('Gem Web Code Core', r => r.some(x => x.stage === 'approval'), { cardApp: 'Some Other App' });
  expect(results.map(r => r.stage)).toEqual(['sending', 'sent', 'approval']);
  expect(dom!.window.document.querySelector('remy-confirmation-card-v2')).not.toBeNull();
}, 30_000);

/** A chat whose last answer still waits on Gemini's approval card when the next message is handed over. */
async function sendIntoWaitingCard(alwaysAllow: string | null, until: (results: Array<Record<string, unknown>>) => boolean, choice: string | null = null) {
  dom = new JSDOM(`<a aria-label="Google Account: Pat (pat@example.com)" href="#"></a>
    <infinite-scroller data-test-id="chat-history-container"><div class="conversation-container" id="turn0"><user-query><div class="query-text">build it</div></user-query>
    <model-response><message-content><div class="markdown">${CARD}</div></message-content></model-response></div></infinite-scroller>
    <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea><button aria-label="Send message">send</button>`,
  { url: 'https://gemini.google.com/app', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const { window } = dom;
  const doc = window.document;
  doc.documentElement.lang = 'en';
  Object.defineProperty(window.HTMLElement.prototype, 'getClientRects', { value() { return [{ width: 10, height: 10 }]; } });
  const events: string[] = [];
  // Answering the card lets Gemini finish that turn; only then does a message start a new one.
  const finishTurn = (button: string) => () => { events.push(button); doc.querySelector('#turn0 .markdown')!.innerHTML = '<p>Built it.</p>'; };
  const buttons = [...doc.querySelectorAll('remy-confirmation-card-v2 button')];
  buttons.find(b => b.textContent === 'Always allow')!.addEventListener('click', finishTurn('Always allow'));
  buttons.find(b => b.textContent === 'Allow once')!.addEventListener('click', finishTurn('Allow once'));
  doc.querySelector('button[aria-label="Send message"]')!.addEventListener('click', () => {
    events.push(`send ${doc.querySelector('.ql-editor')!.textContent}`);
    doc.querySelector('.ql-editor')!.textContent = '';
    doc.querySelector('infinite-scroller')!.insertAdjacentHTML('beforeend', '<div class="conversation-container" id="turn1"><user-query><div class="query-text">continue</div></user-query>' +
      '<model-response><message-content><div class="markdown"><p>Continued.</p></div></message-content></model-response></div>');
  });
  const results: Array<Record<string, unknown>> = [];
  let handed = false;
  (window as unknown as { chrome: unknown }).chrome = { runtime: { id: 'test', lastError: undefined, sendMessage(payload: Record<string, unknown>, reply: (value: unknown) => void) {
    if (payload.type === 'gemini_result') results.push(payload);
    const commands = payload.type === 'gemini_state' && !handed ? [{ id: 'send-1', kind: 'send', prompt: 'continue', conversationId: null, connector: null, alwaysAllow }] : [];
    if (commands.length) handed = true;
    const picked = payload.type === 'gemini_result' && payload.stage === 'approval' && payload.approval ? choice : null;
    setTimeout(() => reply(payload.type === 'gemini_result' && payload.stage === 'sending' ? { ok: true, authorized: true } : { ok: true, commands, ...(picked ? { choice: picked } : {}) }), 0);
  } } };
  window.eval(domSource);
  window.eval(contentSource);
  for (const end = Date.now() + 25_000; Date.now() < end && !until(results); ) await new Promise(r => setTimeout(r, 100));
  return { results, events };
}

const ended = (r: Array<Record<string, unknown>>) => r.some(x => ['completed', 'failed'].includes(String(x.stage)));

it('answers the card the last answer waits on first (Full access), then sends the message once and takes its answer', async () => {
  const { results, events } = await sendIntoWaitingCard('Gem Web Code Core', ended);
  expect(events).toEqual(['Always allow', 'send continue']);
  expect(results.map(r => r.stage)).toEqual(['sending', 'sent', 'completed']);
  expect(results.at(-1)).toMatchObject({ answer: 'Continued.' });
}, 30_000);

it('without Full access shows that waiting card in the app and sends the message after the person answers it there', async () => {
  const { results, events } = await sendIntoWaitingCard(null, ended, 'once');
  expect(events).toEqual(['Allow once', 'send continue']);
  expect(results.filter(r => r.stage === 'approval')[0]).toMatchObject({ approval: 'Gem Web Code Core: Let Gemini use exec command?' });
  expect(results.at(-1)).toMatchObject({ stage: 'completed', answer: 'Continued.' });
}, 30_000);
