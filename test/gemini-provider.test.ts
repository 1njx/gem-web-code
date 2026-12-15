import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { flushDurable, initDurableStore, readDurable, resetDurableForTests, writeDurableSoon } from '../src/main/durable.js';
import {
  AUTO_FILL_RETRY_MS, AUTO_FILL_TRIES, CONTINUE_PROMPT, LOST_SEND_GRACE_MS, MAX_RECOVERIES, RECOVERY_PROMPT, geminiAskedToContinue, TAB_GONE_MS, answerGeminiApproval, BUSY_OPEN_MS, FILL_OPEN_FALLBACK_MS, GEMINI_PLUGINS_NAME, followGeminiPluginsAddress, REACH_OK_MS, REACH_RETRY_MS, TUNNEL_WAIT_MS, cancelGeminiCommand, completeGeminiCommand, configureGemini, followGeminiAddress, geminiPagesToOpen, geminiStatus, noteGeminiTab, observeGeminiPage,
  queueGeminiFill, queueGeminiSend, requestGeminiModes, resetGeminiForTests, restoreGemini, saveGeminiSettings, sweep,
  QUIET_SHOW_EVERY_MS, QUIET_START_EVERY_MS, geminiUsesQuietBrowser,
} from '../src/main/gemini.js';
import { GEMINI_ERRORS, geminiUrlFingerprint } from '../src/shared/gemini.js';
import { flushRecorder, resetRecorderForTests } from '../src/main/session/recorder.js';
import { findSessionByConversation, flushSessions, initSessionStore, readEvents, resetSessionStoreForTests, unsetSessionRootForTests } from '../src/main/session/store.js';
import { geminiConversationKey, geminiNativeId, providerConversationUrl, providerOfConversation } from '../src/shared/providers.js';
import { chatUrl } from '../src/main/bridge.js';
import { recordedInputImage } from '../src/main/session/input-history.js';
import sharp from 'sharp';

let dir = '';
/** Gemini's picker wording for a reset `days` from now ("Dec 16, 12:22 PM"). */
const resetsIn = (days: number): string => {
  const at = new Date(Date.now() + days * 24 * 60 * 60_000);
  return `${at.toLocaleString('en-US', { month: 'short' })} ${at.getDate()}, ${at.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
};
const page = (fields: Record<string, unknown> = {}) => ({
  url: 'https://gemini.google.com/app', conversationId: null, signIn: 'signed-in', account: { name: 'Pat', plan: 'Pro' },
  selectedMode: 'Hydrogen', composerReady: true, generating: false, turnCount: 0, errors: [], localized: false, ...fields,
});
// Levels as read live on 2026-11-24: none for Auto, Low/Medium/High for Hydrogen and Neon, Carbon not readable.
const LEVELS = ['Low', 'Medium', 'High'];
const MODES = [
  { id: '8c46e95b1a07cecc', title: 'Auto', model: null, available: true, selected: false, reason: null, levels: [] },
  { id: '56fdd199312815e2', title: 'Everyday help', model: 'Gemini 4 Hydrogen', available: true, selected: true, reason: null, levels: LEVELS },
  { id: 'e6fa609c3fa255c0', title: 'Deeper analysis', model: 'Gemini 4 Neon', available: true, selected: false, reason: null, levels: LEVELS },
  { id: 'upsell_MODE_CATEGORY_ULTRA', title: 'Code & complex work', model: 'Gemini 4 Carbon', available: false, selected: false, reason: 'requires-upgrade', levels: null },
];

async function loadModes(tab = 1) {
  const { id } = requestGeminiModes();
  expect(observeGeminiPage({ tab, snapshot: page() }).commands.map(c => c.id)).toEqual([id]);
  expect(await completeGeminiCommand({ id, tab, stage: 'completed', modes: MODES, thinkingLevels: [{ label: 'Low', selected: true, available: true }] })).toEqual({ ok: true });
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cos-gemini-'));
  initConfigPath(dir); initSessionStore(dir); initDurableStore(dir);
  await saveConfig(defaultConfig());
  resetGeminiForTests();
});
afterEach(async () => {
  resetGeminiForTests();
  await flushRecorder(); await flushSessions(); await flushDurable();
  resetRecorderForTests(); resetSessionStoreForTests(); unsetSessionRootForTests(); resetDurableForTests();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('provider descriptors', () => {
  it('keeps Gemini conversation keys apart from ChatGPT ids and builds the right URLs', () => {
    expect(geminiConversationKey('0819834086544111')).toBe('gemini:0819834086544111');
    expect(geminiConversationKey('../evil')).toBeNull();
    expect(geminiNativeId('gemini:0819834086544111')).toBe('0819834086544111');
    expect(geminiNativeId('6820a1b2-0000-4000-8000-000000000000')).toBeNull();
    expect(providerOfConversation('gemini:0819834086544111')).toBe('gemini');
    expect(providerOfConversation('6820a1b2-0000-4000-8000-000000000000')).toBe('chatgpt');
    expect(providerConversationUrl('gemini:0819834086544111')).toBe('https://gemini.google.com/app/0819834086544111');
    expect(chatUrl('gemini:0819834086544111')).toBe('https://gemini.google.com/app/0819834086544111');
    expect(chatUrl('6820a1b2-0000-4000-8000-000000000000')).toBe('https://chatgpt.com/c/6820a1b2-0000-4000-8000-000000000000');
  });
});

describe('Gemini provider', () => {
  // A fresh saved model list, so pages here do not also read the models by themselves.
  beforeEach(async () => {
    writeDurableSoon('gemini', { catalog: { modes: MODES, thinkingLevels: [], observedAt: Date.now() } });
    await flushDurable();
    await restoreGemini();
  });

  it('reports page status without the Google address and drops pages that stop reporting', () => {
    expect(geminiStatus().pages).toBe(0);
    observeGeminiPage({ tab: 7, snapshot: page() }, 1_000);
    expect(geminiStatus(2_000)).toMatchObject({ pages: 1, signIn: 'signed-in', account: { name: 'Pat', plan: 'Pro' }, selectedMode: 'Hydrogen' });
    expect(geminiStatus(1_000 + 61_000).pages).toBe(0);
  });

  it('rejects malformed page reports instead of trusting them', () => {
    expect(observeGeminiPage({ tab: 'x', snapshot: {} }).ok).toBe(false);
    const report = observeGeminiPage({ tab: 3, snapshot: { conversationId: '../../etc', signIn: 'admin', errors: 'x' } });
    expect(report.ok).toBe(true);
    expect(geminiStatus()).toMatchObject({ signIn: 'unknown' });
  });

  it('stores the observed mode catalog durably, with the locked model unavailable', async () => {
    await loadModes();
    expect(geminiStatus().catalog?.modes.map(m => [m.model, m.available])).toEqual([
      [null, true], ['Gemini 4 Hydrogen', true], ['Gemini 4 Neon', true], ['Gemini 4 Carbon', false]]);
    await flushDurable();
    resetGeminiForTests();
    await restoreGemini();
    expect(geminiStatus().catalog?.modes).toHaveLength(4);
  });

  it('keeps following a send across a restart: its page, still open, reports the answer to the new run', async () => {
    // Live 2026-12-13: the app was restarted mid-turn and the turn was lost to it.
    configureGemini({ changed: () => {} });
    const red = { name: 'red.png', mimeType: 'image/png', base64: 'iVBORw0KGgo=' };
    const id = (queueGeminiSend({ prompt: 'Build the obby', connector: null }) as { id: string }).id;
    const unsent = (queueGeminiSend({ prompt: 'With a picture', files: [red], connector: null, conversation: 'gemini:1111111111111111' }) as { id: string }).id;
    observeGeminiPage({ tab: 7, snapshot: page() });
    expect(await completeGeminiCommand({ id, tab: 7, stage: 'sending' })).toEqual({ ok: true, authorized: true });
    expect(await completeGeminiCommand({ id, tab: 7, stage: 'sent', conversationId: '0819834086544111' })).toEqual({ ok: true });
    await flushDurable();
    resetGeminiForTests();
    await restoreGemini();
    // The sent one is back as it was; a queued one still holding files is not kept (its files are not saved).
    expect(geminiStatus().commands.map(c => [c.id, c.stage])).toEqual([[id, 'sent']]);
    expect(geminiStatus().commands.some(c => c.id === unsent)).toBe(false);
    configureGemini({ changed: () => {} });
    observeGeminiPage({ tab: 7, snapshot: page({ running: [id] }) });
    expect(await completeGeminiCommand({ id, tab: 7, stage: 'completed', conversationId: '0819834086544111', turnId: '4b3e398afa4ee324', answer: 'Done' })).toEqual({ ok: true });
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ stage: 'completed', answerChars: 4 });
    // Settled, it is no longer saved for the next start.
    await flushDurable();
    resetGeminiForTests();
    await restoreGemini();
    expect(geminiStatus().commands).toEqual([]);
  });

  it('refuses a model the account showed as unavailable, before any page is involved', async () => {
    await loadModes();
    expect(queueGeminiSend({ prompt: 'hi', modeId: 'upsell_MODE_CATEGORY_ULTRA' })).toEqual({ ok: false, error: 'requires-upgrade' });
    expect(queueGeminiSend({ prompt: '   ' })).toEqual({ ok: false, error: 'invalid-request' });
    expect(queueGeminiSend({ prompt: 'x', conversation: 'gemini:nothex!' })).toEqual({ ok: false, error: 'invalid-conversation' });
  });

  it('delivers a send at most once: one tab, authorized once, recorded as a Gemini session', async () => {
    await loadModes();
    const queued = queueGeminiSend({ prompt: 'List the files in my project', modeId: 'e6fa609c3fa255c0', connector: 'Gem Web Code Core' });
    expect(queued.ok).toBe(true);
    const id = (queued as { id: string }).id;
    // A signed-out page and a busy page are not offered it.
    expect(observeGeminiPage({ tab: 2, snapshot: page({ signIn: 'signed-out' }) }).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 3, snapshot: page({ generating: true }) }).commands).toEqual([]);
    const handed = observeGeminiPage({ tab: 1, snapshot: page() }).commands;
    expect(handed).toEqual([expect.objectContaining({ id, kind: 'send', modeId: 'e6fa609c3fa255c0', connector: 'Gem Web Code Core', conversationId: null })]);
    // No other tab can take it, and the owner gets it again only while it is still unsent.
    expect(observeGeminiPage({ tab: 4, snapshot: page() }).commands).toEqual([]);
    expect(await completeGeminiCommand({ id, tab: 4, stage: 'sending' })).toEqual({ ok: false });
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'sending' })).toEqual({ ok: true, authorized: true });
    // A second authorization request (e.g. a duplicate content script) is refused.
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'sending' })).toEqual({ ok: true, authorized: false });
    expect(observeGeminiPage({ tab: 1, snapshot: page({ generating: true }) }).commands).toEqual([]);
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: '0819834086544111' })).toEqual({ ok: true });
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'completed', conversationId: '0819834086544111', turnId: '4b3e398afa4ee324', answer: 'README.md, src/' })).toEqual({ ok: true });
    const summary = geminiStatus().commands.find(c => c.id === id)!;
    expect(summary).toMatchObject({ stage: 'completed', conversation: 'gemini:0819834086544111', answerChars: 15 });
    await flushRecorder();
    const session = await findSessionByConversation('gemini:0819834086544111');
    expect(session?.id).toBe(summary.sessionId);
    const events = await readEvents(session!.id);
    const kinds = events.map(e => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['user_message', 'assistant_message']));
    expect(JSON.stringify(events)).toContain('List the files in my project');
    expect(JSON.stringify(events)).toContain('Gemini 4 Neon');
    // Completed work never comes back.
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands).toEqual([]);
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'completed', answer: 'again' })).toEqual({ ok: false });
  });

  it("hands Full access with this app's name only, and shows Gemini's pending approval until it is answered", async () => {
    await loadModes();
    const first = (queueGeminiSend({ prompt: 'a', connector: 'My Core' }) as { id: string }).id;
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands[0]).not.toHaveProperty('alwaysAllow');
    expect(await completeGeminiCommand({ id: first, tab: 1, stage: 'failed', error: 'x' })).toEqual({ ok: true });
    expect(saveGeminiSettings({ fullAccess: true })).toEqual({ ok: true });
    expect(saveGeminiSettings({ fullAccess: 'yes' })).toEqual({ ok: false, error: 'invalid-settings' });
    const id = (queueGeminiSend({ prompt: 'b', connector: 'My Core' }) as { id: string }).id;
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands).toEqual([expect.objectContaining({ id, alwaysAllow: 'My Core' })]);
    // An approval is taken only once the prompt was sent, and cleared when the person answered it.
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'approval', approval: 'My Core: Let Gemini use exec command?' })).toEqual({ ok: false });
    await completeGeminiCommand({ id, tab: 1, stage: 'sending' });
    await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: '0819834086544111' });
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'approval', approval: 'My Core: Let Gemini use exec command?' })).toEqual({ ok: true });
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ stage: 'sent', approval: 'My Core: Let Gemini use exec command?' });
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'approval', approval: '' })).toEqual({ ok: true });
    expect(geminiStatus().commands.find(c => c.id === id)).not.toHaveProperty('approval');
    // Answered in the app: the page's next report of that card gets the choice, once; a new card starts clean.
    expect(answerGeminiApproval(id, 'once')).toEqual({ ok: false, error: 'no-approval' });
    const ask = 'My Core: Let Gemini use read file?';
    await completeGeminiCommand({ id, tab: 1, stage: 'approval', approval: ask });
    expect(answerGeminiApproval(id, 'deny')).toEqual({ ok: true });
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'approval', approval: ask })).toEqual({ ok: true, choice: 'deny' });
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'approval', approval: ask })).toEqual({ ok: true });
    answerGeminiApproval(id, 'once');
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'approval', approval: 'My Core: Let Gemini use other?' })).toEqual({ ok: true });
    await completeGeminiCommand({ id, tab: 1, stage: 'approval', approval: '' });
    // Thinking headlines while it works, each once, newest last.
    for (const thinking of ['Reading the files', 'Reading the files', 'Writing the answer']) await completeGeminiCommand({ id, tab: 1, stage: 'thinking', thinking });
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ thinking: ['Reading the files', 'Writing the answer'] });
    // A headline-less report only says the page still works: accepted, nothing shown changes.
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'thinking' })).toEqual({ ok: true });
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ thinking: ['Reading the files', 'Writing the answer'] });
  });

  it('hands a send its files until Gemini has the message, never after, and refuses bad or oversized ones', async () => {
    const red = { name: 'red.png', mimeType: 'image/png', base64: 'iVBORw0KGgo=' };
    expect(queueGeminiSend({ prompt: '', files: [] })).toEqual({ ok: false, error: 'invalid-request' });
    expect(queueGeminiSend({ prompt: 'x', files: [{ ...red, base64: 'not base64!' }] })).toEqual({ ok: false, error: 'invalid-request' });
    expect(queueGeminiSend({ prompt: 'x', files: Array.from({ length: 11 }, () => red) })).toEqual({ ok: false, error: 'invalid-request' });
    // A picture alone is a message too.
    const queued = queueGeminiSend({ prompt: '', files: [red], connector: null });
    expect(queued.ok).toBe(true);
    const id = (queued as { id: string }).id;
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands).toEqual([expect.objectContaining({ id, prompt: '', files: [red] })]);
    // A tab that navigated gets them again while unsent; none once Gemini has the message.
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands[0]).toMatchObject({ files: [red] });
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'sending' })).toEqual({ ok: true, authorized: true });
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: '0819834086544111' })).toEqual({ ok: true });
    expect(JSON.stringify(geminiStatus())).not.toContain(red.base64);
  });

  it('keeps the images and files of a sent message in the chat after Gemini answers', async () => {
    const png = (await sharp({ create: { width: 4, height: 3, channels: 3, background: '#c00' } }).png().toBuffer()).toString('base64');
    const picture = { name: 'shot.png', mimeType: 'image/png', base64: png };
    const notes = { name: 'notes.pdf', mimeType: 'application/pdf', base64: Buffer.from('%PDF-1.4').toString('base64') };
    const id = (queueGeminiSend({ prompt: 'Look at this', files: [picture, notes], connector: null }) as { id: string }).id;
    observeGeminiPage({ tab: 1, snapshot: page() });
    await completeGeminiCommand({ id, tab: 1, stage: 'sending' });
    await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: '0819834086544111' });
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'completed', conversationId: '0819834086544111', turnId: '4b3e398afa4ee324', answer: 'A red box' })).toEqual({ ok: true });
    await flushRecorder();
    const session = await findSessionByConversation('gemini:0819834086544111');
    const asked = (await readEvents(session!.id)).find(e => e.kind === 'user_message');
    expect(asked).toMatchObject({ message: { text: 'Look at this' }, assets: [expect.objectContaining({ mimeType: 'image/webp' })],
      attachments: [expect.objectContaining({ name: 'notes.pdf', mimeType: 'application/pdf', size: 8 })] });
    // The chat reads the picture back as one the message holds.
    expect(await recordedInputImage(session!.id, (asked as { assets: Array<{ id: string }> }).assets[0]!.id)).toMatch(/^data:image\/webp;base64,/);
  });

  it('re-hands a claimed send only to its own tab after that tab navigated for it', async () => {
    const id = (queueGeminiSend({ prompt: 'continue', conversation: 'gemini:abcdef0123456789', connector: null }) as { id: string }).id;
    expect(observeGeminiPage({ tab: 5, snapshot: page({ conversationId: '1111111111111111' }) }).commands.map(c => c.id)).toEqual([id]);
    expect(await completeGeminiCommand({ id, tab: 5, stage: 'navigating' })).toEqual({ ok: true });
    expect(observeGeminiPage({ tab: 6, snapshot: page({ conversationId: null }) }).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 5, snapshot: page({ conversationId: 'abcdef0123456789' }) }).commands.map(c => c.id)).toEqual([id]);
  });

  it('sends a new chat from a chat page while only custom apps pages are empty (no page waits for another)', async () => {
    await loadModes(4);
    // As live on 2026-11-25: custom apps tabs left by "Add it in Gemini for me", and one chat tab.
    const apps = page({ url: 'https://gemini.google.com/customize/connectors', composerReady: false });
    const chat = page({ url: 'https://gemini.google.com/app/abcdef0123456789', conversationId: 'abcdef0123456789' });
    observeGeminiPage({ tab: 2, snapshot: apps }); observeGeminiPage({ tab: 3, snapshot: apps }); observeGeminiPage({ tab: 4, snapshot: chat });
    const id = (queueGeminiSend({ prompt: 'x' }) as { id: string }).id;
    expect(observeGeminiPage({ tab: 2, snapshot: apps }).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 3, snapshot: apps }).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 4, snapshot: chat }).commands.map(c => c.id)).toEqual([id]);
  });

  it('sends a new chat from a custom apps page while the chat page is busy waiting on a tool approval', async () => {
    await loadModes(4);
    // As live on 2026-11-25: the chat tab's send waits on Gemini's approval card; the person starts a new chat.
    const chat = page({ url: 'https://gemini.google.com/app/4b6f067b00979549', conversationId: '4b6f067b00979549' });
    const apps = page({ url: 'https://gemini.google.com/customize/connectors', composerReady: false });
    const first = (queueGeminiSend({ prompt: 'make a website' }) as { id: string }).id;
    expect(observeGeminiPage({ tab: 4, snapshot: chat }).commands.map(c => c.id)).toEqual([first]);
    await completeGeminiCommand({ id: first, tab: 4, stage: 'sending' });
    await completeGeminiCommand({ id: first, tab: 4, stage: 'sent', conversationId: '4b6f067b00979549' });
    const id = (queueGeminiSend({ prompt: 'list some files' }) as { id: string }).id;
    expect(observeGeminiPage({ tab: 4, snapshot: chat }).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 2, snapshot: apps }).commands.map(c => c.id)).toEqual([id]);
  });

  it('opens a fresh Gemini page for a send when every signed-in page is busy, after a short wait', async () => {
    await loadModes(4);
    const chat = page({ url: 'https://gemini.google.com/app/4b6f067b00979549', conversationId: '4b6f067b00979549' });
    const first = (queueGeminiSend({ prompt: 'make a website' }) as { id: string }).id;
    observeGeminiPage({ tab: 4, snapshot: chat });
    await completeGeminiCommand({ id: first, tab: 4, stage: 'sending' });
    await completeGeminiCommand({ id: first, tab: 4, stage: 'sent', conversationId: '4b6f067b00979549' });
    queueGeminiSend({ prompt: 'list some files' });
    observeGeminiPage({ tab: 4, snapshot: chat });
    expect(geminiPagesToOpen()).toEqual([]);
    const later = Date.now() + BUSY_OPEN_MS;
    observeGeminiPage({ tab: 4, snapshot: chat }, later);
    expect(geminiPagesToOpen(later)).toEqual(['https://gemini.google.com/app']);
    // A free page reporting (the opened one) takes it, and nothing more is opened.
    const id = geminiStatus().commands.at(-1)!.id;
    expect(observeGeminiPage({ tab: 5, snapshot: page() }, later).commands.map(c => c.id)).toEqual([id]);
    expect(geminiPagesToOpen(later)).toEqual([]);
  });

  it('prefers the tab already showing the conversation', () => {
    const id = (queueGeminiSend({ prompt: 'x', conversation: 'abcdef0123456789' }) as { id: string }).id;
    observeGeminiPage({ tab: 9, snapshot: page({ conversationId: 'abcdef0123456789', generating: true }) });
    // Another idle tab may not take it while the right tab is open (it is only busy).
    expect(observeGeminiPage({ tab: 8, snapshot: page() }).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 9, snapshot: page({ conversationId: 'abcdef0123456789' }) }).commands.map(c => c.id)).toEqual([id]);
  });

  it('refuses a second send into the same conversation while one is on its way', () => {
    expect(queueGeminiSend({ prompt: 'a', conversation: 'abcdef0123456789' }).ok).toBe(true);
    expect(queueGeminiSend({ prompt: 'b', conversation: 'abcdef0123456789' })).toEqual({ ok: false, error: 'conversation-busy' });
  });

  it('ends an authorized but unconfirmed send as unknown, never completed and never resent', async () => {
    const id = (queueGeminiSend({ prompt: 'x' }) as { id: string }).id;
    observeGeminiPage({ tab: 1, snapshot: page() });
    await completeGeminiCommand({ id, tab: 1, stage: 'sending' });
    expect(sweep(Date.now() + 61_000)).toBe(true);
    expect(geminiStatus().commands[0]).toMatchObject({ stage: 'unknown', error: 'send-outcome-not-observed' });
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands).toEqual([]);
  });

  it('fails queued work that no page takes, naming whether any page is connected', () => {
    queueGeminiSend({ prompt: 'x' });
    expect(geminiPagesToOpen()).toEqual(['https://gemini.google.com/app']);
    sweep(Date.now() + 3 * 60_000 + 1);
    expect(geminiStatus().commands[0]).toMatchObject({ stage: 'failed', error: 'gemini-page-not-connected' });
    expect(geminiPagesToOpen()).toEqual([]);
  });

  it('opens nothing while a Gemini page reports, and the conversation URL for a continuation', () => {
    queueGeminiSend({ prompt: 'x', conversation: 'abcdef0123456789' });
    expect(geminiPagesToOpen()).toEqual(['https://gemini.google.com/app/abcdef0123456789']);
    observeGeminiPage({ tab: 1, snapshot: page({ signIn: 'signed-out' }) });
    expect(geminiPagesToOpen()).toEqual([]);
  });

  it('records a failure after sending as a failed turn, keeping that it was sent', async () => {
    const id = (queueGeminiSend({ prompt: 'big job' }) as { id: string }).id;
    observeGeminiPage({ tab: 1, snapshot: page() });
    await completeGeminiCommand({ id, tab: 1, stage: 'sending' });
    await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: 'abcdef0123456789' });
    await completeGeminiCommand({ id, tab: 1, stage: 'failed', error: "You've reached your limit", quota: true });
    expect(geminiStatus().commands[0]).toMatchObject({ stage: 'failed', error: "sent; You've reached your limit" });
    await flushRecorder();
    const session = await findSessionByConversation('gemini:abcdef0123456789');
    expect(JSON.stringify(await readEvents(session!.id))).toContain("You've reached your limit");
  });

  it("records a usage limit Gemini hit after sending as a sentence with Gemini's own words", async () => {
    const id = (queueGeminiSend({ prompt: 'big job' }) as { id: string }).id;
    observeGeminiPage({ tab: 1, snapshot: page() });
    await completeGeminiCommand({ id, tab: 1, stage: 'sending' });
    await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: 'abcdef0123456789' });
    await completeGeminiCommand({ id, tab: 1, stage: 'failed', error: "usage-limit: You've reached your limit for 2.5 Pro until 3:00 PM.", quota: true });
    expect(geminiStatus().commands[0]).toMatchObject({ stage: 'failed', error: "sent; usage-limit: You've reached your limit for 2.5 Pro until 3:00 PM." });
    await flushRecorder();
    const session = await findSessionByConversation('gemini:abcdef0123456789');
    expect(JSON.stringify(await readEvents(session!.id))).toContain(JSON.stringify(
      `${GEMINI_ERRORS['usage-limit']} Gemini says: "You've reached your limit for 2.5 Pro until 3:00 PM."`).slice(1, -1));
  });

  it('cancels only work that no page was authorized to send', async () => {
    const id = (queueGeminiSend({ prompt: 'x' }) as { id: string }).id;
    expect(cancelGeminiCommand(id)).toEqual({ ok: true });
    const other = (queueGeminiSend({ prompt: 'y' }) as { id: string }).id;
    observeGeminiPage({ tab: 1, snapshot: page() });
    await completeGeminiCommand({ id: other, tab: 1, stage: 'sending' });
    expect(cancelGeminiCommand(other)).toEqual({ ok: false, error: 'already-sending' });
    // A page holding a cancelled command is not allowed to send it.
    const third = (queueGeminiSend({ prompt: 'z' }) as { id: string }).id;
    observeGeminiPage({ tab: 2, snapshot: page() });
    cancelGeminiCommand(third);
    expect(await completeGeminiCommand({ id: third, tab: 2, stage: 'sending' })).toEqual({ ok: false });
  });

  it('applies saved defaults (connector, mode) and persists them; explicit null means no mention', async () => {
    const pushes: number[] = [];
    configureGemini({ changed: () => pushes.push(1) });
    expect(saveGeminiSettings({ connectorName: 'Gem Web Code Core', defaultModeId: 'e6fa609c3fa255c0' })).toEqual({ ok: true });
    expect(saveGeminiSettings({ defaultModeId: 'bad id!' })).toEqual({ ok: false, error: 'invalid-settings' });
    queueGeminiSend({ prompt: 'a' });
    queueGeminiSend({ prompt: 'b', connector: null, modeId: null });
    const handed = observeGeminiPage({ tab: 1, snapshot: page() }).commands;
    expect(handed[0]).toMatchObject({ connector: 'Gem Web Code Core', modeId: 'e6fa609c3fa255c0' });
    expect(pushes.length).toBeGreaterThan(0);
    await flushDurable();
    expect(await readDurable<{ settings: { connectorName: string } }>('gemini')).toMatchObject({ settings: { connectorName: 'Gem Web Code Core' } });
  });

  it('mentions Gem Web Code Core by default once the app was added in Gemini, and nothing before that', () => {
    queueGeminiSend({ prompt: 'before' });
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands[0]).toMatchObject({ prompt: 'before', connector: null });
    expect(saveGeminiSettings({ givenUrlHash: geminiUrlFingerprint(`https://x.trycloudflare.com/mcp/core/${'a'.repeat(43)}`) })).toEqual({ ok: true });
    queueGeminiSend({ prompt: 'after' });
    queueGeminiSend({ prompt: 'none', connector: null });
    expect(observeGeminiPage({ tab: 2, snapshot: page() }).commands[0]).toMatchObject({ prompt: 'after', connector: 'Gem Web Code Core' });
    expect(observeGeminiPage({ tab: 3, snapshot: page() }).commands[0]).toMatchObject({ prompt: 'none', connector: null });
  });

  it('hands a send to a page without a composer (custom apps) only when no chat page can take it', () => {
    const connectors = page({ url: 'https://gemini.google.com/customize/connectors', composerReady: false });
    // An idle chat page that reports takes it first.
    observeGeminiPage({ tab: 2, snapshot: page() });
    const { id } = queueGeminiSend({ prompt: 'hi' }) as { id: string };
    expect(observeGeminiPage({ tab: 1, snapshot: connectors }).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 2, snapshot: page() }).commands.map(c => c.id)).toEqual([id]);
    // Only custom apps open (as "Add it in Gemini for me" leaves it): it takes the send and opens /app (gemini-content.js).
    resetGeminiForTests();
    const second = (queueGeminiSend({ prompt: 'hi' }) as { id: string }).id;
    expect(observeGeminiPage({ tab: 1, snapshot: { ...connectors, generating: true } }).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 1, snapshot: connectors }).commands.map(c => c.id)).toEqual([second]);
    // Model reads still need a page with the picker.
    resetGeminiForTests();
    requestGeminiModes();
    expect(observeGeminiPage({ tab: 1, snapshot: connectors }).commands).toEqual([]);
  });

  it('says Gemini is signed out when the only pages that report are signed out', () => {
    const { id } = queueGeminiSend({ prompt: 'hi' }) as { id: string };
    const now = Date.now();
    // The page keeps reporting, signed out, the whole time.
    for (let t = now; t <= now + 3 * 60_000 + 1; t += 30_000) observeGeminiPage({ tab: 1, snapshot: page({ signIn: 'signed-out' }) }, t);
    sweep(now + 3 * 60_000 + 1);
    expect(geminiStatus(now).commands.find(c => c.id === id)).toMatchObject({ stage: 'failed', error: 'signed-out' });
  });

  it("sends a thinking level only with a model that offers it, so Gemini's own level stays otherwise", async () => {
    await loadModes();
    const levelOf = (modeId: string, thinkingLevel: string) => {
      const { id } = queueGeminiSend({ prompt: 'x', modeId, thinkingLevel }) as { id: string };
      const handed = observeGeminiPage({ tab: 1, snapshot: page() }).commands.find(c => c.id === id)!;
      cancelGeminiCommand(id);
      return handed.thinkingLevel;
    };
    expect(levelOf('e6fa609c3fa255c0', 'high')).toBe('High');
    expect(levelOf('8c46e95b1a07cecc', 'High')).toBeNull();
    expect(levelOf('e6fa609c3fa255c0', 'Ludicrous')).toBeNull();
  });

  it('hands a page one command at a time, so a model read never switches the model under a send', async () => {
    const { id: send } = queueGeminiSend({ prompt: 'x' }) as { id: string };
    // No saved list yet, but the read by itself waits while a send is pending: the send goes first.
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands.map(c => c.id)).toEqual([send]);
    expect(geminiStatus().commands.filter(c => c.kind === 'inspect-modes')).toEqual([]);
    // A requested read is not handed to the page running the send, at any stage of it.
    const { id: read } = requestGeminiModes({ openPage: false });
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands.map(c => c.id)).toEqual([send]);
    expect(await completeGeminiCommand({ id: send, tab: 1, stage: 'sending' })).toEqual({ ok: true, authorized: true });
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands).toEqual([]);
    // Another page takes it meanwhile.
    expect(observeGeminiPage({ tab: 2, snapshot: page() }).commands.map(c => c.id)).toEqual([read]);
  });

  it('reads the models again when the saved list has no levels per model (saved by 2.2.17 or older)', async () => {
    const { id } = requestGeminiModes();
    observeGeminiPage({ tab: 1, snapshot: page() });
    const old = MODES.map(({ levels: _levels, ...mode }) => mode);
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'completed', modes: old, thinkingLevels: [{ label: 'Low', selected: true, available: true }] })).toEqual({ ok: true });
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands.map(c => c.kind)).toEqual(['inspect-modes']);
  });

  it('bounds retained command history', () => {
    for (let i = 0; i < 60; i += 1) { const r = queueGeminiSend({ prompt: `p${i}` }) as { id: string }; cancelGeminiCommand(r.id); }
    sweep();
    expect(geminiStatus().commands.length).toBeLessThanOrEqual(20);
  });

  it('fills the custom app form through one page and keeps only a fingerprint of the address', async () => {
    const url = `https://merit-totally-iowa-billion.trycloudflare.com/mcp/core/${'a'.repeat(43)}`;
    const old = `https://old-name.trycloudflare.com/mcp/core/${'b'.repeat(43)}`;
    expect(queueGeminiFill('http://localhost:1234/mcp/core/x')).toEqual({ ok: false, error: 'invalid-url' });
    expect(geminiPagesToOpen()).toEqual([]);
    const opened: number[] = [];
    configureGemini({ changed: () => undefined, openCustomApps: () => opened.push(1) });
    const { id } = queueGeminiFill(url) as { id: string };
    // The default browser is asked to open custom apps, once; the opener is never given the address.
    expect(opened).toHaveLength(1);
    // With no Gemini page reporting after 15 s, the extension opens the custom apps page itself.
    expect(geminiPagesToOpen()).toEqual([]);
    expect(geminiPagesToOpen(Date.now() + FILL_OPEN_FALLBACK_MS)).toEqual(['https://gemini.google.com/customize/connectors']);
    // Any idle signed-in page takes it, composer or not; a busy one does not.
    expect(observeGeminiPage({ tab: 2, snapshot: page({ generating: true }) }).commands).toEqual([]);
    const handed = observeGeminiPage({ tab: 1, snapshot: page({ url: 'https://gemini.google.com/customize/connectors', composerReady: false }) }).commands;
    expect(handed).toEqual([expect.objectContaining({ id, kind: 'fill-app', url })]);
    // The page found the app with another address: remembered as that address, so the app can say it is old.
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'completed', outcome: 'old', existingUrl: old })).toEqual({ ok: true });
    const after = geminiStatus();
    expect(after.settings.givenUrlHash).toBe(geminiUrlFingerprint(old));
    expect(after.commands.at(-1)).toMatchObject({ kind: 'fill-app', stage: 'completed', outcome: 'old' });
    expect(JSON.stringify(after)).not.toContain('old-name');
    await flushDurable();
    expect(JSON.stringify(await readDurable('gemini'))).not.toContain('trycloudflare');

    // Filled in: the address given is the new one.
    const second = queueGeminiFill(url) as { id: string };
    observeGeminiPage({ tab: 1, snapshot: page({ composerReady: false }) });
    expect(await completeGeminiCommand({ id: second.id, tab: 1, stage: 'completed', outcome: 'filled' })).toEqual({ ok: true });
    expect(geminiStatus().settings.givenUrlHash).toBe(geminiUrlFingerprint(url));

    // A page that reports no outcome filled nothing: that is the layout fallback, never a success.
    const third = queueGeminiFill(url) as { id: string };
    observeGeminiPage({ tab: 1, snapshot: page() });
    await completeGeminiCommand({ id: third.id, tab: 1, stage: 'completed' });
    expect(geminiStatus().commands.at(-1)).toMatchObject({ stage: 'failed', error: 'custom-apps-layout-unknown' });
  });

  it('keeps one fill request at a time and refuses a bad fingerprint or hostname', () => {
    const url = `https://gemini.example.com/mcp/core/${'c'.repeat(43)}`;
    const first = queueGeminiFill(url) as { id: string };
    queueGeminiFill(url);
    expect(geminiStatus().commands.find(c => c.id === first.id)?.stage).toBe('cancelled');
    expect(saveGeminiSettings({ givenUrlHash: url })).toEqual({ ok: false, error: 'invalid-settings' });
    expect(saveGeminiSettings({ namedTunnelHost: 'https://x' })).toEqual({ ok: false, error: 'invalid-settings' });
    expect(saveGeminiSettings({ namedTunnelHost: 'Gemini.Example.com' })).toEqual({ ok: true });
    expect(geminiStatus().settings.namedTunnelHost).toBe('gemini.example.com');
  });

  it('keeps an app add its page still runs past the claim limit, and hands it back after each reload to try again', async () => {
    const url = `https://gemini.example.com/mcp/core/${'d'.repeat(43)}`;
    const { id } = queueGeminiFill(url) as { id: string };
    const t0 = Date.now();
    const apps = page({ url: 'https://gemini.google.com/customize/connectors', composerReady: false });
    expect(observeGeminiPage({ tab: 1, snapshot: apps }, t0).commands.map(c => c.id)).toEqual([id]);
    // Gemini is slow to connect: the page keeps listing the add as running, so it never "did not respond".
    for (let t = t0; t <= t0 + 5 * 60_000; t += 30_000) observeGeminiPage({ tab: 1, snapshot: { ...apps, running: [id] } }, t);
    expect(sweep(t0 + 5 * 60_000 + 1000)).toBe(false);
    // The opening navigation and two reloads to try again: each hands the add back to the same tab.
    for (let n = 0; n < 3; n += 1) {
      expect(await completeGeminiCommand({ id, tab: 1, stage: 'navigating' }, t0 + 6 * 60_000)).toEqual({ ok: true });
      expect(observeGeminiPage({ tab: 1, snapshot: apps }, t0 + 6 * 60_000).commands.map(c => c.id)).toEqual([id]);
    }
    expect(geminiStatus().commands.find(c => c.id === id)?.stage).toBe('claimed');
    // A page that went silent still expires.
    sweep(t0 + 6 * 60_000 + 3 * 60_000);
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ stage: 'failed', error: 'page-did-not-respond' });
  });
});

describe('Gemini models read by themselves', () => {
  const reads = () => geminiStatus().commands.filter(c => c.kind === 'inspect-modes' && !['completed', 'failed', 'cancelled'].includes(c.stage));
  const fail = (id: string, tab = 1) => completeGeminiCommand({ id, tab, stage: 'completed', modes: [], thinkingLevels: [] });

  it('queues one read when a signed-in idle page reports with no saved list, never while it generates or signed out', async () => {
    expect(observeGeminiPage({ tab: 1, snapshot: page({ generating: true }) }).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 1, snapshot: page({ signIn: 'signed-out' }) }).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 1, snapshot: page({ composerReady: false }) }).commands).toEqual([]);
    expect(reads()).toEqual([]);
    const handed = observeGeminiPage({ tab: 1, snapshot: page() }).commands;
    expect(handed).toEqual([expect.objectContaining({ kind: 'inspect-modes' })]);
    // Further reports and a second page reuse the pending read.
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands.map(c => c.id)).toEqual([handed[0]!.id]);
    observeGeminiPage({ tab: 2, snapshot: page() });
    expect(reads()).toHaveLength(1);
    // Reading never opens a page by itself.
    resetGeminiForTests();
    observeGeminiPage({ tab: 1, snapshot: page() }, Date.now() - 2 * 60_000);
    expect(geminiPagesToOpen()).toEqual([]);
  });

  it('queues none while the saved list is under 24 h old, and one when it is older', async () => {
    await loadModes();
    observeGeminiPage({ tab: 1, snapshot: page() });
    expect(reads()).toEqual([]);
    const later = Date.now() + 24 * 60 * 60_000 + 1;
    expect(observeGeminiPage({ tab: 1, snapshot: page() }, later).commands).toEqual([expect.objectContaining({ kind: 'inspect-modes' })]);
  });

  it('reads again after a send could not switch models, keeps a limited model named, and looks again in 15 min', async () => {
    await loadModes();
    const { id } = queueGeminiSend({ prompt: 'hi', modeId: '56fdd199312815e2' }) as { id: string };
    observeGeminiPage({ tab: 1, snapshot: page() });
    await completeGeminiCommand({ id, tab: 1, stage: 'failed', error: 'mode-unavailable', detail: 'mode disabled' });
    const [read] = observeGeminiPage({ tab: 1, snapshot: page() }).commands;
    expect(read).toMatchObject({ kind: 'inspect-modes' });
    // Live 2026-11-26: Gemini greys a used-up model out and names the time it is back instead of the model.
    const note = `Limit resets ${resetsIn(2)}`;
    const limited = MODES.map(m => m.id === '56fdd199312815e2' ? { ...m, model: null, available: false, note } : m);
    await completeGeminiCommand({ id: read!.id, tab: 1, stage: 'completed', modes: limited, thinkingLevels: [] });
    expect(geminiStatus().catalog!.modes[1]).toMatchObject({ model: 'Gemini 4 Hydrogen', available: false, note });
    expect(queueGeminiSend({ prompt: 'hi', modeId: '56fdd199312815e2' })).toEqual({ ok: false, error: 'mode-unavailable' });
    const at = geminiStatus().catalog!.observedAt;
    expect(observeGeminiPage({ tab: 1, snapshot: page() }, at + 14 * 60_000).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 1, snapshot: page() }, at + 15 * 60_000).commands).toEqual([expect.objectContaining({ kind: 'inspect-modes' })]);
  });

  it('reloads the page to read again once a usage limit should have reset, at most every 15 min', async () => {
    await loadModes();
    const [read] = observeGeminiPage({ tab: 1, snapshot: page() }, Date.now() + 24 * 60 * 60_000 + 1).commands;
    // Live 2026-12-14: Gemini's open page still greyed both models out 50 min after their reset.
    const limited = MODES.map(m => m.id === '56fdd199312815e2' ? { ...m, available: false, note: `Limit resets ${resetsIn(-1)}` } : m);
    await completeGeminiCommand({ id: read!.id, tab: 1, stage: 'completed', modes: limited, thinkingLevels: [] });
    const [reread] = observeGeminiPage({ tab: 1, snapshot: page() }).commands;
    expect(reread).toMatchObject({ kind: 'inspect-modes', reload: true });
    await completeGeminiCommand({ id: reread!.id, tab: 1, stage: 'completed', modes: limited, thinkingLevels: [] });
    // Gemini still shows it after the reload: not again until 15 min later.
    expect(observeGeminiPage({ tab: 1, snapshot: page() }, Date.now() + 14 * 60_000).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 1, snapshot: page() }, Date.now() + 15 * 60_000 + 1000).commands).toEqual([expect.objectContaining({ kind: 'inspect-modes', reload: true })]);
  });

  it('backs off 10 min after a failed read, shows the failure, and a successful read clears it', async () => {
    const [first] = observeGeminiPage({ tab: 1, snapshot: page() }).commands;
    await fail(first!.id as string);
    const failure = geminiStatus().modesFailure!;
    expect(failure).toMatchObject({ error: 'mode-list-invalid' });
    expect(failure.retryAt - failure.at).toBe(10 * 60_000);
    // No retry loop: reports inside the backoff queue nothing.
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands).toEqual([]);
    expect(observeGeminiPage({ tab: 1, snapshot: page() }, failure.at + 9 * 60_000).commands).toEqual([]);
    expect(reads()).toEqual([]);
    const [retry] = observeGeminiPage({ tab: 1, snapshot: page() }, failure.at + 10 * 60_000).commands;
    expect(retry).toMatchObject({ kind: 'inspect-modes' });
    expect(await completeGeminiCommand({ id: retry!.id, tab: 1, stage: 'completed', modes: MODES, thinkingLevels: [] })).toEqual({ ok: true });
    expect(geminiStatus().modesFailure).toBeNull();
    expect(geminiStatus().catalog?.modes).toHaveLength(4);
  });

  it('lets Refresh read during the backoff; a queue timeout is not a read failure', async () => {
    const [first] = observeGeminiPage({ tab: 1, snapshot: page({ generating: false }) }).commands;
    await completeGeminiCommand({ id: first!.id, tab: 1, stage: 'failed', error: 'mode-picker-unreadable' });
    expect(geminiStatus().modesFailure).toMatchObject({ error: 'mode-picker-unreadable' });
    const { id } = requestGeminiModes();
    expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands.map(c => c.id)).toEqual([id]);
    resetGeminiForTests();
    requestGeminiModes({ openPage: false });
    sweep(Date.now() + 4 * 60_000);
    expect(geminiStatus().modesFailure).toBeNull();
  });

  it('opens a Gemini page for Settings â†’ Refresh, but not for the composer\'s Reload', () => {
    const { id } = requestGeminiModes({ openPage: false });
    expect(geminiPagesToOpen()).toEqual([]);
    expect(requestGeminiModes().id).toBe(id);
    expect(geminiPagesToOpen()).toEqual(['https://gemini.google.com/app']);
  });
});

describe('Gemini app added again when the tunnel address changes', () => {
  const address = (host: string) => `https://${host}.trycloudflare.com/mcp/core/${'a'.repeat(43)}`;
  const fills = () => geminiStatus().commands.filter(c => c.kind === 'fill-app');
  // The tunnel answers from outside (checked once the address is followed): an add waits for that.
  beforeEach(() => configureGemini({ changed: () => undefined, probeAddress: () => true }));
  const reached = async (url: string) => {
    // A check still running for an earlier address goes first (one check at a time).
    await new Promise(resolve => setTimeout(resolve, 0));
    followGeminiAddress(url);
    await vi.waitFor(() => expect(geminiStatus().reach).toMatchObject({ urlHash: geminiUrlFingerprint(url), ok: true }));
  };

  it('waits to re-add the app until the new tunnel answers from outside, at most TUNNEL_WAIT_MS', async () => {
    expect(saveGeminiSettings({ givenUrlHash: geminiUrlFingerprint(address('old-name')) })).toEqual({ ok: true });
    let up = false;
    configureGemini({ changed: () => undefined, probeAddress: () => up });
    const start = Date.now();
    expect(followGeminiAddress(address('new-name'), start)).toBe(false);
    await vi.waitFor(() => expect(geminiStatus().reach).toMatchObject({ ok: false }));
    expect(followGeminiAddress(address('new-name'), start + 10_000)).toBe(false);
    expect(fills()).toEqual([]);
    // It answers (checked again REACH_RETRY_MS later): the add is queued on the next follow.
    up = true;
    followGeminiAddress(address('new-name'), Date.now() + REACH_RETRY_MS);
    await vi.waitFor(() => expect(geminiStatus().reach).toMatchObject({ ok: true }));
    expect(followGeminiAddress(address('new-name'))).toBe(true);
    // One that never answers is added anyway once TUNNEL_WAIT_MS passed.
    up = false;
    expect(followGeminiAddress(address('dead-name'), start)).toBe(false);
    cancelGeminiCommand(fills()[0]!.id);
    expect(followGeminiAddress(address('dead-name'), start + 1000)).toBe(false);
    expect(followGeminiAddress(address('dead-name'), start + TUNNEL_WAIT_MS)).toBe(true);
  });

  it('queues one fill for a new address, none for the same one or while one is pending, and retries a failed one', async () => {
    // Gemini on the Core quick tunnel itself (no tunnel of its own beside OpenAI's) is followed too.
    expect(saveGeminiSettings({ httpsTunnel: false, givenUrlHash: geminiUrlFingerprint(address('old-name')) })).toEqual({ ok: true });
    expect(followGeminiAddress(address('old-name'))).toBe(false);
    expect(followGeminiAddress(null)).toBe(false);
    expect(fills()).toEqual([]);

    await reached(address('new-name'));
    expect(followGeminiAddress(address('new-name'))).toBe(true);
    const [queued] = fills();
    expect(queued).toMatchObject({ stage: 'queued' });
    expect(geminiStatus().autoFill?.id).toBe(queued!.id);
    // The custom apps page is opened for it, in front (the extension focuses setup pages).
    expect(geminiPagesToOpen(Date.now() + FILL_OPEN_FALLBACK_MS)).toEqual(['https://gemini.google.com/customize/connectors']);
    expect(followGeminiAddress(address('new-name'))).toBe(false);
    expect(fills()).toHaveLength(1);

    const handed = observeGeminiPage({ tab: 1, snapshot: page({ url: 'https://gemini.google.com/customize/connectors', composerReady: false }) }).commands;
    expect(handed).toEqual([expect.objectContaining({ id: queued!.id, kind: 'fill-app', url: address('new-name') })]);
    expect(await completeGeminiCommand({ id: queued!.id, tab: 1, stage: 'failed', error: 'delete-failed' })).toEqual({ ok: true });
    // Failed for this address: tried again by itself after AUTO_FILL_RETRY_MS, AUTO_FILL_TRIES in all.
    const failedAt = fills()[0]!.updatedAt;
    expect(geminiStatus().autoFill?.retryAt).toBe(failedAt + AUTO_FILL_RETRY_MS);
    expect(followGeminiAddress(address('new-name'), failedAt + AUTO_FILL_RETRY_MS - 1)).toBe(false);
    expect(fills()).toHaveLength(1);
    let at = failedAt + AUTO_FILL_RETRY_MS;
    for (let tries = 2; tries <= AUTO_FILL_TRIES; tries++) {
      expect(followGeminiAddress(address('new-name'), at)).toBe(true);
      const retry = fills().at(-1)!;
      expect(retry).toMatchObject({ stage: 'queued' });
      observeGeminiPage({ tab: 1, snapshot: page({ url: 'https://gemini.google.com/customize/connectors', composerReady: false }) });
      expect(await completeGeminiCommand({ id: retry.id, tab: 1, stage: 'failed', error: 'gemini-page-not-connected' })).toEqual({ ok: true });
      at = fills().at(-1)!.updatedAt + AUTO_FILL_RETRY_MS;
    }
    expect(fills()).toHaveLength(AUTO_FILL_TRIES);
    expect(geminiStatus().autoFill?.retryAt).toBeNull();
    expect(followGeminiAddress(address('new-name'), at + 3_600_000)).toBe(false);
    // A later address starts over.
    await reached(address('newer-name'));
    expect(followGeminiAddress(address('newer-name'))).toBe(true);
    expect(fills()).toHaveLength(AUTO_FILL_TRIES + 1);
  });

  it('checks from outside that the address answers, once the app was given to Gemini, and says since when it is live', async () => {
    const probe = vi.fn(async (url: string) => url.includes('new-name'));
    configureGemini({ changed: () => undefined, probeAddress: probe });
    // Not given to Gemini yet: no probe, but the address is tracked.
    followGeminiAddress(address('new-name'), 1_000);
    expect(probe).not.toHaveBeenCalled();
    expect(geminiStatus().address).toEqual({ urlHash: geminiUrlFingerprint(address('new-name')), since: 1_000 });
    expect(saveGeminiSettings({ givenUrlHash: geminiUrlFingerprint(address('new-name')) })).toEqual({ ok: true });
    followGeminiAddress(address('new-name'), 2_000);
    await vi.waitFor(() => expect(geminiStatus().reach).toMatchObject({ urlHash: geminiUrlFingerprint(address('new-name')), ok: true }));
    expect(geminiStatus().address?.since).toBe(1_000);
    // Not asked again before REACH_OK_MS.
    followGeminiAddress(address('new-name'), Date.now() + 1_000);
    expect(probe).toHaveBeenCalledTimes(1);
    // A new address starts over: no result until it is checked; a failure is asked again after REACH_RETRY_MS.
    followGeminiAddress(address('dead-name'), 3_000);
    expect(geminiStatus().reach).toBeNull();
    await vi.waitFor(() => expect(geminiStatus().reach).toMatchObject({ ok: false }));
    followGeminiAddress(address('dead-name'), Date.now() + 1_000);
    expect(probe).toHaveBeenCalledTimes(2);
    followGeminiAddress(address('dead-name'), Date.now() + REACH_RETRY_MS);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(REACH_OK_MS).toBeGreaterThan(REACH_RETRY_MS);
  });

  it('remembers a verified add for its address only, and forgets it after an unverified one', async () => {
    const fill = async (url: string, extra: Record<string, unknown>) => {
      const { id } = queueGeminiFill(url) as { id: string };
      observeGeminiPage({ tab: 7, snapshot: page({ url: 'https://gemini.google.com/customize/connectors', composerReady: false }) });
      expect(await completeGeminiCommand({ id, tab: 7, stage: 'completed', ...extra })).toEqual({ ok: true });
    };
    await fill(address('new-name'), { outcome: 'connected', verified: true });
    expect(geminiStatus().settings.verifiedUrlHash).toBe(geminiUrlFingerprint(address('new-name')));
    await fill(address('new-name'), { outcome: 'current', existingUrl: address('new-name'), verified: true });
    expect(geminiStatus().settings.verifiedUrlHash).toBe(geminiUrlFingerprint(address('new-name')));
    await fill(address('newer-name'), { outcome: 'connected' });
    expect(geminiStatus().settings.verifiedUrlHash).toBeNull();
    // Not settable from the renderer.
    expect(saveGeminiSettings({ verifiedUrlHash: geminiUrlFingerprint(address('x')) })).toMatchObject({ ok: false });
  });

  it('does not retry a re-add the person cancelled', async () => {
    expect(saveGeminiSettings({ givenUrlHash: geminiUrlFingerprint(address('old-name')) })).toEqual({ ok: true });
    await reached(address('new-name'));
    expect(followGeminiAddress(address('new-name'))).toBe(true);
    expect(cancelGeminiCommand(fills()[0]!.id)).toMatchObject({ ok: true });
    expect(geminiStatus().autoFill?.retryAt).toBeNull();
    expect(followGeminiAddress(address('new-name'), Date.now() + AUTO_FILL_RETRY_MS)).toBe(false);
    expect(fills()).toHaveLength(1);
  });

  it('adds the Plugins connector under its own name and address once Core is in Gemini, and again when its address changes', async () => {
    const plugins = (host: string) => `https://${host}.trycloudflare.com/mcp/plugins/${'b'.repeat(43)}`;
    // Not before Core was added in Gemini.
    expect(followGeminiPluginsAddress(plugins('one'))).toBe(false);
    expect(saveGeminiSettings({ givenUrlHash: geminiUrlFingerprint(address('one')) })).toEqual({ ok: true });
    expect(followGeminiPluginsAddress(null)).toBe(false);
    expect(followGeminiPluginsAddress(plugins('one'))).toBe(true);
    const [first] = fills();
    expect(first).toMatchObject({ stage: 'queued', app: 'plugins' });
    expect(geminiStatus().pluginsAutoFill?.id).toBe(first!.id);
    expect(geminiStatus().autoFill).toBeNull();
    const handed = observeGeminiPage({ tab: 2, snapshot: page({ url: 'https://gemini.google.com/customize/connectors', composerReady: false }) }).commands;
    expect(handed).toEqual([expect.objectContaining({ id: first!.id, kind: 'fill-app', url: plugins('one'), connector: GEMINI_PLUGINS_NAME })]);
    // Gemini already had it at this address: kept, and Core's addresses stay as they were.
    expect(await completeGeminiCommand({ id: first!.id, tab: 2, stage: 'completed', outcome: 'current', existingUrl: plugins('one'), verified: true })).toEqual({ ok: true });
    expect(geminiStatus().settings).toMatchObject({ givenPluginsUrlHash: geminiUrlFingerprint(plugins('one')), givenUrlHash: geminiUrlFingerprint(address('one')), verifiedUrlHash: null });
    expect(followGeminiPluginsAddress(plugins('one'))).toBe(false);
    // A new tunnel address: Core goes first, Plugins waits for it, then follows.
    await reached(address('two'));
    expect(followGeminiAddress(address('two'))).toBe(true);
    expect(followGeminiPluginsAddress(plugins('two'))).toBe(false);
    const core = fills().at(-1)!;
    observeGeminiPage({ tab: 2, snapshot: page({ url: 'https://gemini.google.com/customize/connectors', composerReady: false }) });
    expect(await completeGeminiCommand({ id: core.id, tab: 2, stage: 'completed', outcome: 'connected', verified: true })).toEqual({ ok: true });
    expect(followGeminiPluginsAddress(plugins('two'))).toBe(true);
    expect(fills().at(-1)).toMatchObject({ stage: 'queued', app: 'plugins' });
  });

  it('continues a stuck reply by itself: reloads the tab and says what went wrong, at most MAX_RECOVERIES times in a row', async () => {
    const queued = queueGeminiSend({ prompt: 'build it' });
    let id = (queued as { id: string }).id;
    const ids = [id];
    for (let round = 0; round <= MAX_RECOVERIES; round++) {
      const [handed] = observeGeminiPage({ tab: 1, snapshot: page() }).commands;
      expect(handed).toMatchObject({ id, ...(round ? { prompt: RECOVERY_PROMPT, reload: true, conversationId: '0819834086544111' } : {}) });
      await completeGeminiCommand({ id, tab: 1, stage: 'sending' });
      await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: '0819834086544111' });
      expect(await completeGeminiCommand({ id, tab: 1, stage: 'failed', error: 'stalled', conversationId: '0819834086544111' })).toEqual({ ok: true });
      const next = geminiStatus().commands.find(c => c.recoveryOf === id);
      if (round < MAX_RECOVERIES) { expect(next).toMatchObject({ stage: 'queued' }); id = next!.id; ids.push(id); }
      else expect(next).toBeUndefined();
    }
    expect(ids).toHaveLength(MAX_RECOVERIES + 1);
    // It names the likely cause, so Gemini checks what is done instead of redoing a long step.
    expect(RECOVERY_PROMPT).toContain('check what is already done');
  });

  it('says continue by itself when Gemini stops at its tool-call limit, at most MAX_RECOVERIES times in a row', async () => {
    // Gemini's own words from live replies, and finished ones that must not be continued.
    expect(geminiAskedToContinue('### Remaining\n\nReply **continue** and I will wire the views.')).toBe(true);
    expect(geminiAskedToContinue('I hit the tool-call cap right before writing the Luau edits.')).toBe(true);
    expect(geminiAskedToContinue('It was still publishing when I hit the tool-call limit.')).toBe(true);
    expect(geminiAskedToContinue('so PlayingDanceId stayed nil before tool calls ran out.')).toBe(true);
    expect(geminiAskedToContinue('All four updates are applied. Play mode will continue running.')).toBe(false);
    expect(geminiAskedToContinue('Your ForgeGUI credit balance ran out before the icons queued.')).toBe(false);
    const queued = queueGeminiSend({ prompt: 'build it' });
    let id = (queued as { id: string }).id;
    for (let round = 0; round <= MAX_RECOVERIES; round++) {
      const [handed] = observeGeminiPage({ tab: 1, snapshot: page() }).commands;
      expect(handed).toMatchObject({ id, ...(round ? { prompt: CONTINUE_PROMPT, conversationId: '0819834086544111' } : {}) });
      expect(handed!.reload).toBeUndefined();
      await completeGeminiCommand({ id, tab: 1, stage: 'sending' });
      await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: '0819834086544111' });
      await completeGeminiCommand({ id, tab: 1, stage: 'completed', conversationId: '0819834086544111', answer: 'Done part. Reply **continue** and I will finish.' });
      const next = geminiStatus().commands.find(c => c.recoveryOf === id);
      if (round < MAX_RECOVERIES) { expect(next).toMatchObject({ stage: 'queued' }); id = next!.id; }
      else expect(next).toBeUndefined();
    }
    // A reply that finished asks for nothing more.
    const done = (queueGeminiSend({ prompt: 'small fix' }) as { id: string }).id;
    observeGeminiPage({ tab: 1, snapshot: page() });
    await completeGeminiCommand({ id: done, tab: 1, stage: 'sending' });
    await completeGeminiCommand({ id: done, tab: 1, stage: 'sent', conversationId: '0819834086544111' });
    await completeGeminiCommand({ id: done, tab: 1, stage: 'completed', conversationId: '0819834086544111', answer: 'All done.' });
    expect(geminiStatus().commands.find(c => c.recoveryOf === done)).toBeUndefined();
    expect(CONTINUE_PROMPT).toContain('never ask me to say continue');
  });

  it('holds a send while the new tunnel address does not answer from outside yet', () => {
    expect(saveGeminiSettings({ givenUrlHash: geminiUrlFingerprint(address('one')) })).toEqual({ ok: true });
    configureGemini({ changed: () => undefined, probeAddress: () => false });
    followGeminiAddress(address('one'));
    return new Promise<void>(done => setTimeout(() => {
      const queued = queueGeminiSend({ prompt: 'hi' });
      expect(queued.ok).toBe(true);
      expect(observeGeminiPage({ tab: 1, snapshot: page() }).commands.filter(c => c.kind === 'send')).toEqual([]);
      done();
    }, 0));
  });

  it('holds a send while an app is re-added at a new address, then hands it over', async () => {
    const plugins = `https://two.trycloudflare.com/mcp/plugins/${'b'.repeat(43)}`;
    expect(saveGeminiSettings({ givenUrlHash: geminiUrlFingerprint(address('one')) })).toEqual({ ok: true });
    // The address changed but the follower has not queued the add yet: the send already waits.
    await reached(address('one'));
    followGeminiPluginsAddress(null);
    const queued = queueGeminiSend({ prompt: 'continue' });
    expect(queued.ok).toBe(true);
    const id = (queued as { id: string }).id;
    expect(followGeminiPluginsAddress(plugins)).toBe(true);
    const chat = () => observeGeminiPage({ tab: 1, snapshot: page() }).commands.filter(c => c.kind === 'send');
    const fill = fills().at(-1)!;
    observeGeminiPage({ tab: 2, snapshot: page({ url: 'https://gemini.google.com/customize/connectors', composerReady: false }) });
    expect(chat()).toEqual([]);
    expect(await completeGeminiCommand({ id: fill.id, tab: 2, stage: 'completed', outcome: 'connected', verified: true })).toEqual({ ok: true });
    expect(chat()).toEqual([expect.objectContaining({ id })]);
  });

  it('waits for a fill the person started, and does nothing before the app was ever added', () => {
    expect(saveGeminiSettings({ httpsTunnel: true, givenUrlHash: geminiUrlFingerprint(address('old-name')) })).toEqual({ ok: true });
    queueGeminiFill(address('by-hand'));
    expect(followGeminiAddress(address('new-name'))).toBe(false);
    expect(fills()).toHaveLength(1);

    resetGeminiForTests();
    expect(saveGeminiSettings({ httpsTunnel: true, givenUrlHash: null })).toEqual({ ok: true });
    expect(followGeminiAddress(address('new-name'))).toBe(false);
    expect(fills()).toEqual([]);
  });
});

describe('Gemini sends that lose their page or meet a busy chat', () => {
  const CHAT = '0819834086544111';
  const sends = (tab: number, fields: Record<string, unknown> = {}, now?: number) =>
    observeGeminiPage({ tab, snapshot: page({ conversationId: CHAT, ...fields }) }, now).commands.filter(c => c.kind === 'send');
  beforeEach(async () => {
    writeDurableSoon('gemini', { catalog: { modes: MODES, thinkingLevels: [], observedAt: Date.now() } });
    await flushDurable();
    await restoreGemini();
  });

  it('hands a sent reply back to follow once its page no longer runs it, never to send it again', async () => {
    const { id } = queueGeminiSend({ prompt: 'build it', conversation: CHAT }) as { id: string };
    const start = Date.now();
    expect(sends(1, { running: [] }, start)).toEqual([expect.objectContaining({ id })]);
    await completeGeminiCommand({ id, tab: 1, stage: 'sending' }, start);
    await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: CHAT }, start);
    // Still listed, or within the grace after "sent": it stays with the page.
    expect(sends(1, { running: [id] }, start + LOST_SEND_GRACE_MS + 1)).toEqual([]);
    expect(sends(1, { running: [] }, start + 1000)).toEqual([]);
    // A page from before 2.3.4 lists nothing: nothing is taken back.
    expect(sends(1, {}, start + LOST_SEND_GRACE_MS + 1)).toEqual([]);
    // The page reloaded (or the extension did): the send goes back to that tab, only to follow the reply.
    sends(2, { running: [] }, start + LOST_SEND_GRACE_MS + 2);
    expect(sends(1, { running: [] }, start + LOST_SEND_GRACE_MS + 3)).toEqual([expect.objectContaining({ id, watch: true, prompt: 'build it' })]);
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ stage: 'claimed' });
    // Following needs no go-ahead to send: from claimed straight to sent, then the answer.
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: CHAT, watch: true })).toEqual({ ok: true });
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'completed', conversationId: CHAT, answer: 'Built.' })).toEqual({ ok: true });
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ stage: 'completed', answerChars: 6 });
  });

  it('follows a reply whose tab was closed mid-answer in a page opened on that chat, never moving another tab, and stops the old tab if it wakes', async () => {
    const { id } = queueGeminiSend({ prompt: 'build it', conversation: CHAT }) as { id: string };
    const start = Date.now();
    expect(sends(1, { running: [] }, start)).toEqual([expect.objectContaining({ id })]);
    await completeGeminiCommand({ id, tab: 1, stage: 'sending' }, start);
    await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: CHAT }, start);
    // Tab 1 is closed; the person's own chat in tab 2 keeps reporting.
    const other = () => observeGeminiPage({ tab: 2, snapshot: page({ conversationId: 'aaaaaaaaaaaaaaaa' }) }, start + TAB_GONE_MS + 1000).commands;
    other();
    sweep(start + TAB_GONE_MS - 1000);
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ stage: 'sent' });
    sweep(start + TAB_GONE_MS + 1000);
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ stage: 'queued' });
    // The person's tab is never moved for it: the chat opens in a tab of its own.
    expect(other()).toEqual([]);
    expect(geminiPagesToOpen(start + TAB_GONE_MS + 1000)).toEqual([`https://gemini.google.com/app/${CHAT}`]);
    expect(sends(3, { running: [], generating: true }, start + TAB_GONE_MS + 2000)).toEqual([expect.objectContaining({ id, watch: true })]);
    expect(geminiPagesToOpen(start + TAB_GONE_MS + 2000)).toEqual([]);
    // Tab 1 was only frozen and wakes up still following: it is told to stop, so cards are not pressed twice.
    expect(observeGeminiPage({ tab: 1, snapshot: page({ conversationId: CHAT, running: [id] }) }, start + TAB_GONE_MS + 3000)).toMatchObject({ stop: [id] });
    expect(observeGeminiPage({ tab: 3, snapshot: page({ conversationId: CHAT, running: [id] }) }, start + TAB_GONE_MS + 3000).stop).toBeUndefined();
  });

  it('follows a reply at once in another page when the browser discards its tab, and only records a focus or freeze', async () => {
    const { id } = queueGeminiSend({ prompt: 'build it', conversation: CHAT }) as { id: string };
    const start = Date.now();
    sends(1, { running: [] }, start);
    await completeGeminiCommand({ id, tab: 1, stage: 'sending' }, start);
    await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: CHAT }, start);
    const state = (event: string, fields: Record<string, unknown> = {}) => noteGeminiTab({ tab: 1, event, discarded: false, frozen: false,
      active: false, resident: true, windowFocused: false, windowState: 'normal', ...fields }, start + 1000);
    expect(noteGeminiTab({ tab: 1, event: 'eaten' })).toEqual({ ok: false });
    expect(state('focus')).toEqual({ ok: true });
    expect(state('frozen', { frozen: true })).toEqual({ ok: true });
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ stage: 'sent' });
    expect(state('discarded', { discarded: true })).toEqual({ ok: true });
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ stage: 'queued' });
    expect(geminiPagesToOpen(start + 1000)).toEqual([`https://gemini.google.com/app/${CHAT}`]);
  });

  it('never lets a send skip the go-ahead: "sent" from claimed is taken only to follow a reply', async () => {
    const { id } = queueGeminiSend({ prompt: 'hi', conversation: CHAT }) as { id: string };
    sends(1);
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: CHAT })).toEqual({ ok: false });
  });

  it('waits while Gemini still writes in that chat, and takes a "busy" page back as waiting, not failed', async () => {
    const { id } = queueGeminiSend({ prompt: 'and then?', conversation: CHAT }) as { id: string };
    const start = Date.now();
    // The chat's tab is writing: no page takes it, and it does not expire meanwhile.
    expect(sends(1, { generating: true }, start)).toEqual([]);
    expect(sends(1, { generating: true }, start + 10 * 60_000)).toEqual([]);
    sweep(start + 10 * 60_000);
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ stage: 'queued' });
    // Handed as Gemini went quiet, then the page found it writing again: back in the queue for that tab.
    expect(sends(1, {}, start + 10 * 60_000)).toEqual([expect.objectContaining({ id })]);
    expect(await completeGeminiCommand({ id, tab: 1, stage: 'failed', error: 'busy' })).toEqual({ ok: true });
    expect(geminiStatus().commands.find(c => c.id === id)).toMatchObject({ stage: 'queued', error: null });
    expect(sends(2, {})).toEqual([]);
    expect(sends(1, {})).toEqual([expect.objectContaining({ id })]);
  });

  it('continues a stuck reply in its own tab when another tab shows the same chat', async () => {
    const { id } = queueGeminiSend({ prompt: 'build it', conversation: CHAT }) as { id: string };
    expect(sends(1)).toEqual([expect.objectContaining({ id })]);
    await completeGeminiCommand({ id, tab: 1, stage: 'sending' });
    await completeGeminiCommand({ id, tab: 1, stage: 'sent', conversationId: CHAT });
    await completeGeminiCommand({ id, tab: 1, stage: 'failed', error: 'stalled', conversationId: CHAT });
    expect(sends(2)).toEqual([]);
    expect(sends(1)).toEqual([expect.objectContaining({ prompt: RECOVERY_PROMPT, reload: true })]);
  });
});

describe("Gemini's own quiet Edge window", () => {
  const url = `https://merit-totally-iowa-billion.trycloudflare.com/mcp/core/${'a'.repeat(43)}`;
  it('starts the quiet window instead of opening the default browser, at most every 90 s, and shows it only to sign in', () => {
    const opened: number[] = [], started: number[] = [], shown: number[] = [], hidden: number[] = [];
    configureGemini({ changed: () => undefined, openCustomApps: () => opened.push(1),
      quietBrowser: { start: () => started.push(1), show: () => shown.push(1), hide: () => hidden.push(1) } });
    saveGeminiSettings({ quietBrowser: true });
    expect(geminiUsesQuietBrowser()).toBe(true);
    queueGeminiFill(url);
    expect(opened).toEqual([]);
    expect(started).toHaveLength(1);
    // Still no page: started again only after QUIET_START_EVERY_MS.
    sweep(Date.now() + 1000);
    expect(started).toHaveLength(1);
    sweep(Date.now() + QUIET_START_EVERY_MS + 1000);
    expect(started).toHaveLength(2);
    // Its page signed out of Google: shown once, then not again within QUIET_SHOW_EVERY_MS.
    const now = Date.now();
    observeGeminiPage({ tab: 1, snapshot: page({ signIn: 'signed-out', account: null }) }, now);
    observeGeminiPage({ tab: 1, snapshot: page({ signIn: 'signed-out', account: null }) }, now + 1000);
    expect(shown).toHaveLength(1);
    observeGeminiPage({ tab: 1, snapshot: page({ signIn: 'signed-out', account: null }) }, now + QUIET_SHOW_EVERY_MS);
    expect(shown).toHaveLength(2);
    // Signed in there: sent behind once, not on every later report.
    expect(hidden).toEqual([]);
    observeGeminiPage({ tab: 1, snapshot: page() }, now + QUIET_SHOW_EVERY_MS + 1000);
    observeGeminiPage({ tab: 1, snapshot: page() }, now + QUIET_SHOW_EVERY_MS + 2000);
    expect(hidden).toHaveLength(1);
    expect(geminiStatus().quietAvailable).toBe(true);
  });

  it('opens the default browser as before when the setting is off or there is no quiet window', () => {
    const opened: number[] = [], started: number[] = [];
    configureGemini({ changed: () => undefined, openCustomApps: () => opened.push(1), quietBrowser: { start: () => started.push(1), show: () => undefined, hide: () => undefined } });
    saveGeminiSettings({ quietBrowser: false });
    expect(geminiUsesQuietBrowser()).toBe(false);
    queueGeminiFill(url);
    sweep(Date.now() + QUIET_START_EVERY_MS + 1000);
    expect(opened).toHaveLength(1);
    expect(started).toEqual([]);
    resetGeminiForTests();
    configureGemini({ changed: () => undefined, openCustomApps: () => opened.push(1) });
    saveGeminiSettings({ quietBrowser: true });
    expect(geminiUsesQuietBrowser()).toBe(false);
    expect(geminiStatus().quietAvailable).toBe(false);
  });
});

