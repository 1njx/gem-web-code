/**
 * Gemini page companion (gemini.google.com).
 *
 * Reports what this page shows (sign-in, plan, selected mode, conversation, whether Gemini is
 * answering) and runs the app's Gemini commands that the app handed to exactly this tab:
 *   · inspect-modes: read the account's mode picker without changing it
 *   · send: select a mode/thinking level, optionally @-mention a connected app, send one prompt,
 *     then wait for Gemini's answer and report it
 *   · stop: press Stop on the running answer
 *   · fill-app: on the custom apps page, find every app already there under the connector's name,
 *     delete each with an old address and each duplicate, then add the app with the new address
 *     (Next, Google's notice, Connect, and Connect under "Save your custom app"), as the app's "Add it in Gemini for me" button says.
 *
 * The page never executes a local tool; Gemini calls CoS's MCP connector itself. Every result is
 * reported as observed: a send is "sent" only once Gemini accepted it, and "completed" only once
 * the answer settled. A command interrupted by a reload after it was sent is never sent again.
 */
(() => {
  // After an extension reload the previous copy's runtime is gone; only a live copy blocks a second one.
  if (typeof window.__clfGeminiAlive === 'function' && window.__clfGeminiAlive()) return;
  window.__clfGeminiAlive = () => { try { return !!chrome.runtime?.id; } catch { return false; } };
  // This copy, until the extension reloads or a newer copy is injected over it.
  const instance = {};
  window.__clfGeminiInstance = instance;
  const current = () => window.__clfGeminiInstance === instance && window.__clfGeminiAlive();
  const dom = CLF_GEMINI_DOM;
  const REPORT_MS = 4000;
  const ANSWER_IDLE_MS = 30 * 60_000;
  const ANSWER_LIMIT_MS = 4 * 60 * 60_000;
  // Tests shorten these through CLF_GEMINI_TIMINGS; the page itself cannot reach this isolated world.
  const TIMINGS = { stallMs: 2 * 60_000, pressWaitMs: 60_000, connectMs: 20_000, connectExtraMs: 60_000, fillReloads: 2,
    focusWaitMs: 5000, settleMs: 500, allowMs: 8000, ...globalThis.CLF_GEMINI_TIMINGS };
  /** How long a reply may sit stuck (no Stop, nothing written, nothing to answer) before the app recovers it. */
  const STALL_MS = TIMINGS.stallMs;
  /** How long a stuck reply in a hidden tab, brought forward in vain, waits before it is recovered anyway. */
  const HIDDEN_STALL_MS = TIMINGS.hiddenStallMs ?? 5 * STALL_MS;
  /** How long a pressed approval card may still show before it is left to the person. */
  const PRESS_WAIT_MS = TIMINGS.pressWaitMs;
  const running = new Set();
  const stopped = new Set();
  let reportTimer = null;
  let lastSent = '';

  const sleep = dom.sleep;
  // The real state: gemini-awake.js makes the page itself believe it is always shown.
  const shownState = () => Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')?.get?.call(document) ?? document.visibilityState;
  const message = payload => new Promise(resolve => {
    try { chrome.runtime.sendMessage(payload, reply => { void chrome.runtime.lastError; resolve(reply || null); }); }
    catch { resolve(null); }
  });

  async function report(force = false) {
    // The commands this copy runs: the app takes back a sent one this page no longer runs.
    const snapshot = { ...dom.snapshot(), running: [...running] };
    const key = JSON.stringify(snapshot);
    if (!force && key === lastSent && !running.size) return;
    lastSent = key;
    const reply = await message({ type: 'gemini_state', snapshot });
    // Sends this tab still follows that the app gave to another page meanwhile (this tab went silent).
    for (const id of Array.isArray(reply?.stop) ? reply.stop : []) if (running.has(id)) stopped.add(id);
    for (const command of Array.isArray(reply?.commands) ? reply.commands : []) void run(command);
  }

  function schedule(delay = 1500) {
    if (reportTimer) return;
    reportTimer = true;
    void sleep(delay).then(() => { reportTimer = null; void report(); });
  }

  /**
   * Reports a step to the app. Sending, sent, completed and failed are reported again every 3 s for up
   * to 3 minutes while the app is not there: a restart or an update otherwise lost the answer (2026-12-13),
   * and a message typed while the app restarted was withdrawn unsent instead of asking again (live 2026-12-15).
   */
  const result = async (command, fields) => {
    let reply = await message({ type: 'gemini_result', id: command.id, ...fields });
    const last = ['sending', 'sent', 'completed', 'failed'].includes(fields.stage);
    for (const end = Date.now() + 180_000; last && reply?.unreachable && Date.now() < end;) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      reply = await message({ type: 'gemini_result', id: command.id, ...fields });
    }
    return reply;
  };

  // Gemini's usage-limit notice when it is the whole reply ("You've reached your limit for 2.5 Pro until …").
  // shortcut: matched on Gemini's English wording, not seen live on a limited account; widen it once it is.
  const USAGE_LIMIT = /^\s*(?:you['’]ve|you have) (?:reached|hit) (?:your|the)\b[^\n]{0,80}\blimit\b[^]{0,500}$/i;

  /** Gemini's apps compared loosely, as on the custom apps page. */
  // Gemini's custom app was named "Chat On Steroids Core" before 2.3.0. An account that still has it keeps
  // working: it is mentioned when the new name is not offered, and "Add it in Gemini for me" deletes it.
  const CORE = 'Gem Web Code Core', LEGACY_CORE = 'Chat On Steroids Core';
  const sameApp = (a, b) => String(a || '').toLowerCase().replace(/[-_\s]+/g, ' ').trim() === String(b || '').toLowerCase().replace(/[-_\s]+/g, ' ').trim();
  // Gemini names each app from its server name, so this app's cards carry any of these.
  const PLUGINS = 'Chat On Steroids Plugins';
  const ownApp = (app, named) => [named, CORE, LEGACY_CORE, PLUGINS].some(each => sameApp(app, each));

  async function waitForAnswer(command, before) {
    // A long task (many tool calls, each a new turn) may take hours: only ANSWER_IDLE_MS without any
    // progress ends the wait, and ANSWER_LIMIT_MS in all.
    const started = Date.now();
    let stuckSince = 0, hiddenSince = 0, focusedAt = 0, quietSince = 0, quietKey = '', askedKey = '', askedAt = 0, thought = '', progressKey = '', progressAt = started, toldAt = started;
    // Cards already pressed, by turn and question: Gemini redraws a card's element, never its turn id.
    const pressed = new Map();
    /**
     * Presses a card's button on a shown page when it can: a hidden tab is brought to the front and
     * given focusWaitMs to show (then settleMs to draw), and the button is looked up again after that
     * wait. Windows may refuse to raise the window, so a still-hidden tab is pressed anyway, noted
     * as such so it can be pressed once more when it shows.
     */
    const press = async (cardKey, ask, pick) => {
      if (shownState() !== 'visible') {
        await message({ type: 'gemini_focus' });
        for (const end = Date.now() + TIMINGS.focusWaitMs; Date.now() < end && shownState() !== 'visible'; ) await sleep(200);
        if (shownState() === 'visible') await sleep(TIMINGS.settleMs);
      }
      const card = dom.turns().at(-1)?.approval;
      const button = card?.ask === ask ? pick(card) : null;
      if (!button) return;
      button.click();
      pressed.set(cardKey, { at: Date.now(), hidden: shownState() !== 'visible', tries: (pressed.get(cardKey)?.tries ?? 0) + 1 });
    };
    while (Date.now() - progressAt < ANSWER_IDLE_MS && Date.now() - started < ANSWER_LIMIT_MS) {
      await sleep(700);
      // Lost when the new chat got its address, or when the app restarted.
      if (shownState() !== 'visible' && Date.now() - drawAskedAt > 5000) { drawAskedAt = Date.now(); void message({ type: 'gemini_draw', on: true }); }
      // After an extension reload this copy can no longer report, and the new copy takes the send over
      // (the app hands it back to watch): stop here, or both would press the same cards.
      if (!current()) return { stage: 'failed', error: 'extension-reloaded' };
      // A tab that went silent (frozen) and woke up after the app gave its send to another page.
      if (stopped.delete(command.id)) return { stage: 'failed', error: 'taken-over' };
      const errors = dom.errors();
      const all = dom.turns();
      const last = all[all.length - 1];
      const approval = all.length > before ? last?.approval : null;
      // Gemini's thinking headline, shown in the app while it works.
      const thinking = all.length > before ? last?.thinking || '' : '';
      if (thinking && thinking !== thought) { thought = thinking; toldAt = Date.now(); void result(command, { stage: 'thinking', thinking }); }
      // Progress: a new turn, more answer, a new headline or card, or Gemini still generating.
      const key = `${all.length}|${last?.id}|${last?.answer.length}|${thinking}|${approval?.ask || ''}`;
      if (key !== progressKey || dom.generating()) { progressKey = key; progressAt = Date.now(); }
      // Stuck: Gemini stopped generating with nothing written and nothing to answer (live 2026-11-28,
      // after it could not reach an app). It never moves again; the app reloads the tab and continues.
      // A card already answered with no text is stuck too once Gemini never adds its next turn.
      // A hidden tab draws nothing (Gemini renders in animation frames), so its stuck look may be only
      // undrawn: it is brought to the front instead, again every STALL_MS (Windows often keeps another
      // window in front). Gemini's page also stops going on to its next step while hidden (live
      // 2026-11-30), so a reply still stuck and hidden after HIDDEN_STALL_MS is recovered all the same.
      const stuck = !dom.generating() && last && all.length > before && !approval && (last.card || (!last.final && !last.answer));
      if (!stuck) { stuckSince = 0; hiddenSince = 0; }
      else if (shownState() !== 'visible') {
        if (!hiddenSince) hiddenSince = Date.now();
        if (Date.now() - focusedAt > STALL_MS) { focusedAt = Date.now(); void message({ type: 'gemini_focus' }); }
        if (Date.now() - hiddenSince > HIDDEN_STALL_MS) return { stage: 'failed', conversationId: dom.conversationId(), error: 'stalled' };
        stuckSince = 0;
      }
      else if (stuckSince <= 0) stuckSince = Date.now();
      else if (Date.now() - stuckSince > STALL_MS) return { stage: 'failed', conversationId: dom.conversationId(), error: 'stalled' };
      // The app expires a send it has not heard of for a while: tell it the page is still working.
      if (progressAt - toldAt > 60_000) { toldAt = progressAt; void result(command, { stage: 'thinking' }); }
      if (approval) {
        // Each press makes Gemini add a turn of its own ("Always allow"). Pressed again while Gemini was
        // slow to draw it, the page ended on turns Gemini's server never got and stalled (live
        // 2026-11-28), so a card is pressed once. Full access: Always allow on this app's own cards
        // (Core or Plugins); one still waiting a minute later is left to the person, as without it.
        // The one exception: a press made while the tab was hidden may never have reached Gemini, so
        // once the tab shows, a card still waiting is pressed one more time (2 presses at most).
        const cardKey = `${last.id}|${approval.ask}`;
        const done = pressed.get(cardKey);
        const waiting = done && Date.now() - done.at < PRESS_WAIT_MS;
        const again = done && !waiting && done.hidden && done.tries < 2 && shownState() === 'visible';
        if (command.alwaysAllow && approval.always && ownApp(approval.app, command.alwaysAllow) && (!done || waiting || again)) {
          if (!done || again) await press(cardKey, approval.ask, card => card.always);
        } else if (waiting) {
          // A choice from the app was pressed: give Gemini time to take it.
        } else if (askedKey !== `${approval.app}|${approval.ask}` || Date.now() - askedAt > 1500) {
          // Otherwise the person answers it, in Gemini or in the app: the app shows the card, and its
          // reply to this report (repeated while the card waits) carries a choice made there.
          askedKey = `${approval.app}|${approval.ask}`; askedAt = Date.now();
          const reply = await result(command, { stage: 'approval', approval: `${approval.app}: ${approval.ask}`.slice(0, 300) });
          const choice = reply?.choice === 'once' ? 'once' : reply?.choice === 'deny' ? 'deny' : null;
          if (choice && (!done || again)) await press(cardKey, approval.ask, card => card[choice]);
        }
        quietSince = 0; quietKey = '';
        continue;
      }
      if (askedKey) { askedKey = ''; await result(command, { stage: 'approval', approval: '' }); }
      // In a covered tab Gemini can keep its busy marker on a finished answer (live 2026-11-25: Stop
      // gone, the text drawn, still busy), so an answer with text counts too, once it held still longer.
      // A turn holding an answered card is not the answer, even with text before the card: pressing it
      // makes Gemini add the next turn ("Always allow"), which carries the rest.
      const settled = !dom.generating() && last && all.length > before && !last.card && (last.final || last.answer);
      const settledKey = settled ? `${last.id}|${last.answer.length}|${last.final}` : '';
      if (settled) {
        // Gemini can flip Stop off a moment before the last tokens render; require a short quiet period.
        if (settledKey !== quietKey) { quietKey = settledKey; quietSince = Date.now(); }
        if (Date.now() - quietSince >= (last.final ? 1200 : 4000)) {
          // Gemini can answer with its usage-limit notice instead of a reply: that is a failure, not an answer.
          if (USAGE_LIMIT.test(last.answer)) {
            return { stage: 'failed', conversationId: dom.conversationId(), turnId: last.id, error: `usage-limit: ${last.answer.trim()}`.slice(0, 600), quota: true };
          }
          // The bridge takes at most 2 MiB per request: keep the text, drop markup that would not fit whole.
          return { stage: 'completed', conversationId: dom.conversationId(), turnId: last.id,
            answer: last.answer.slice(0, 400_000), ...(last.answerHtml.length <= 400_000 ? { answerHtml: last.answerHtml } : {}) };
        }
      } else { quietSince = 0; quietKey = ''; }
      if (!dom.generating() && errors.length && (!last || all.length <= before || !last.answer)) {
        const quota = errors.some(e => e.quota), said = errors.map(e => e.text).join(' · ');
        return { stage: 'failed', conversationId: dom.conversationId(), error: (quota ? `usage-limit: ${said}` : said).slice(0, 600),
          quota, signedOut: errors.some(e => e.signedOut) };
      }
    }
    return { stage: 'failed', conversationId: dom.conversationId(), error: 'answer-timeout' };
  }

  let drawAskedAt = 0;
  /** Has the browser draw this page and take its keys while it works, even in a minimized window. */
  async function draw(on) {
    drawAskedAt = Date.now();
    const hidden = shownState() !== 'visible';
    await message({ type: 'gemini_draw', on });
    if (!on || !hidden) return;
    // Gemini first draws what it put off while hidden, which can move the focus: let it finish.
    for (const end = Date.now() + 2000; Date.now() < end && shownState() !== 'visible'; ) await sleep(100);
    await sleep(TIMINGS.settleMs);
  }

  async function send(command) {
    if (dom.signInState() === 'signed-out') return result(command, { stage: 'failed', error: 'signed-out', signedOut: true });
    if (dom.localized()) return result(command, { stage: 'failed', error: 'page-not-english' });
    if (command.conversationId && dom.conversationId() !== command.conversationId) {
      location.assign(`/app/${encodeURIComponent(command.conversationId)}`);
      return result(command, { stage: 'navigating' });
    }
    // A new chat starts on /app: from another chat, or from a page without a composer (custom apps, settings).
    if (!command.conversationId && (dom.conversationId() || !dom.onChatPage())) {
      location.assign('/app');
      return result(command, { stage: 'navigating' });
    }
    // A page that just loaded draws its composer a moment later.
    if (!(await dom.waitFor(dom.composer, 15000))) {
      // What the page shows instead (a banner or a read-only box), so the log says why.
      // Tags and attributes only, never the chat's text: Gemini redrew its page on 2026-12-17.
      const tag = n => {
        const attrs = ['role', 'contenteditable', 'aria-label', 'placeholder', 'data-placeholder', 'data-test-id', 'type']
          .filter(a => n.hasAttribute(a)).map(a => `${a}=${String(n.getAttribute(a)).slice(0, 30)}`);
        return `${n.tagName.toLowerCase()}${n.classList.length ? '.' + [...n.classList].slice(0, 2).join('.') : ''}${attrs.length ? '[' + attrs.join(' ') + ']' : ''}`;
      };
      const boxes = [...document.querySelectorAll('[contenteditable="true"], textarea, [role="textbox"], input[type="text"]')].slice(0, 3)
        .map(n => { const up = []; for (let p = n.parentElement; p && up.length < 5; p = p.parentElement) up.push(tag(p)); return `${tag(n)} < ${up.join(' < ')}`; });
      // Only the composer's own buttons: the side bar's carry chat titles.
      const buttons = [...document.querySelectorAll('form button[aria-label]')].map(b => b.getAttribute('aria-label').slice(0, 25)).slice(0, 25);
      return result(command, { stage: 'failed', error: 'composer-unavailable',
        detail: `no message box after 15 s; boxes: ${boxes.join(' || ') || 'none'}; buttons: ${buttons.join('|')}`.slice(0, 1500) });
    }
    // A send continuing a stuck reply reloads the tab once first: Gemini's page stays stuck until then.
    if (command.reload && sessionStorage.getItem('clf-reloaded') !== command.id) {
      sessionStorage.setItem('clf-reloaded', command.id);
      await result(command, { stage: 'navigating' });
      location.reload();
      return;
    }
    // Watch only, typing nothing: a send already sent whose page lost it (the tab or the extension
    // reloaded; the app hands it back), or a recovery finding Gemini writing again after the reload.
    if (command.watch || (command.reload && dom.generating())) {
      await result(command, { stage: 'sent', conversationId: dom.conversationId(), watch: true });
      return result(command, await waitForAnswer(command, dom.turns().length - 1));
    }
    if (dom.generating()) return result(command, { stage: 'failed', error: 'busy' });
    // Gemini takes no new message while its last answer waits on a tool approval card (live 2026-11-28:
    // "continue" never reached Gemini and the send waited out its time). That turn is resumed first,
    // its card answered as any other (Full access, or the person in the app), then the message is sent.
    const resumed = !!dom.turns().at(-1)?.approval;
    if (resumed) {
      const claim = await result(command, { stage: 'sending' });
      if (!claim?.ok || !claim.authorized) return result(command, { stage: 'failed', error: 'withdrawn' });
      await result(command, { stage: 'sent', conversationId: dom.conversationId() });
      const outcome = await waitForAnswer(command, dom.turns().length - 1);
      if (outcome.stage !== 'completed') return result(command, outcome);
    }
    if (command.modeId && !(await dom.selectMode(command.modeId))) {
      // A model at its usage limit is greyed out with "Limit resets …" instead of its name (live
      // 2026-12-01: a recovery failed "mode-unavailable" when it was Neon's usage limit).
      const note = dom.modeFailure() === 'disabled' ? dom.modeNote() : null;
      if (note && /\blimit\b|quota/i.test(note)) return result(command, { stage: 'failed', error: `usage-limit: ${note}`.slice(0, 600), quota: true });
      return result(command, { stage: 'failed', error: 'mode-unavailable', detail: `mode ${dom.modeFailure() || 'unknown'}` });
    }
    if (command.thinkingLevel && !(await dom.selectThinkingLevel(command.thinkingLevel))) {
      return result(command, { stage: 'failed', error: 'thinking-level-unavailable' });
    }
    if (command.files?.length && !(await dom.attachFiles(command.files))) {
      return result(command, { stage: 'failed', error: 'attachment-failed', detail: dom.attachFailure() || 'unknown' });
    }
    if (command.connector) {
      const trustedAt = async text => !!(await message({ type: 'gemini_type_at', text }))?.ok;
      // Gemini names Core from its server name, "Chat On Steroids Core" (live 2026-12-17), so that name is
      // tried first: each name Gemini does not offer costs seconds of typing and waiting.
      let mentioned = sameApp(command.connector, CORE) && await dom.mentionConnector(LEGACY_CORE, () => true, trustedAt);
      // Full access then answers the app's approval cards, which carry that name.
      if (mentioned && sameApp(command.alwaysAllow, CORE)) command.alwaysAllow = LEGACY_CORE;
      if (!mentioned) mentioned = await dom.mentionConnector(command.connector, () => true, trustedAt);
      if (!mentioned) {
        return result(command, { stage: 'failed', error: 'connector-not-offered', connector: command.connector,
          detail: `offered (page ${shownState()}) ${dom.mentionSeen?.() || 'nothing'}`.slice(0, 200) });
      }
      if (command.prompt && !(await dom.appendPrompt(` ${command.prompt}`))) {
        return result(command, { stage: 'failed', error: 'composer-unavailable', detail: 'prompt not added after the app mention' });
      }
    } else if (command.prompt && !(await dom.insertPrompt(command.prompt))) {
      return result(command, { stage: 'failed', error: 'composer-unavailable', detail: 'prompt not inserted' });
    }
    const before = dom.turns().length;
    // Claim the send with the app first: only a command the app still owns may be sent, once.
    if (!resumed) {
      const claim = await result(command, { stage: 'sending' });
      if (!claim?.ok || !claim.authorized) return result(command, { stage: 'failed', error: 'withdrawn' });
    }
    if (!(await dom.send())) return result(command, { stage: 'failed', error: 'send-not-accepted' });
    for (let i = 0; i < 30 && !dom.conversationId(); i += 1) await sleep(200);
    if (!resumed) await result(command, { stage: 'sent', conversationId: dom.conversationId() });
    return result(command, await waitForAnswer(command, before));
  }

  /**
   * The setup errors in the same words the app shows (src/shared/gemini.ts GEMINI_ERRORS), for the
   * status panel on the page. test/gemini-fill-app.test.ts keeps the two equal.
   */
  const FILL_ERRORS = {
    'signed-out': 'Gemini is signed out in the browser. Sign in at gemini.google.com.',
    'page-not-english': 'The Gemini page is not in English. Custom MCP apps and this integration require Gemini in English.',
    'invalid-url': 'Gemini needs an https address. Finish the Tunnel step first.',
    'custom-apps-layout-unknown': "Gemini's custom apps page did not look as expected, so nothing was filled in. Add the app by hand: click Custom, paste the address, then Next.",
    'delete-failed': 'Gemini did not delete the app with the old address after 3 tries. Delete it by hand (open it, More options, Delete, then Remove), then press the button again.',
    'connect-failed': "Gemini did not finish connecting the app. Check the open Gemini tab, or add the app by hand: click Custom, paste the address, then Next and Connect.",
    'verify-failed': "After adding, Gemini's custom apps did not show exactly one app with this name and address. Check the list in Gemini (delete any extra copy), then press the button again.",
  };
  /** Setup errors a reloaded Gemini page may get past; the others (signed out, wrong language, bad address) would not. */
  const RELOAD_RETRIED = new Set(['custom-apps-layout-unknown', 'delete-failed', 'connect-failed', 'verify-failed']);

  /**
   * Add the app in Gemini with this address. Outcomes: 'current' (Gemini already has this address;
   * any duplicates and old addresses were deleted), 'connected' (old ones deleted, the new one added
   * and connected). An unrecognized page fills nothing. The tab is brought to the front first (a
   * covered page barely loads) and a status panel on the page shows each step.
   */
  async function fillApp(command) {
    const panel = globalThis.CLF_SETUP_PANEL;
    /**
     * Every action of this app runs without asking (the person's choice, 2026-11-30): its details page is opened
     * (unless already open, `card` null) and each group and action set to "Always allow". A page that does not
     * show these settings leaves the app as it is; the app itself is added either way.
     */
    async function allowAll(card) {
      if (card && !(await dom.readCustomAppUrl(card))) return null;
      const changed = await dom.allowAllActions(TIMINGS.allowMs, () => panel?.step('Setting every action of the app to Always allow'));
      if (card) dom.backToList();
      return changed;
    }
    // Tries on a fresh page so far, kept across the reloads (the app hands the command back to this tab).
    const [triedId, triedCount] = (sessionStorage.getItem('clf-fill-try') || '').split('|');
    const reloads = triedId === command.id ? Number(triedCount) || 0 : 0;
    const failed = async (error, extra = {}) => {
      // A slow or half-drawn Gemini page often works after a reload: anything added meanwhile is found
      // on the fresh list (kept, or deleted as a duplicate), so trying again never adds a second copy.
      if (RELOAD_RETRIED.has(error) && reloads < TIMINGS.fillReloads) {
        sessionStorage.setItem('clf-fill-try', `${command.id}|${reloads + 1}`);
        panel?.step(`Gemini did not finish; loading the page again (try ${reloads + 2} of ${TIMINGS.fillReloads + 1})`);
        await result(command, { stage: 'navigating' });
        location.assign('/customize/connectors');
        return;
      }
      panel?.fail(FILL_ERRORS[error] || error);
      return result(command, { stage: 'failed', error, ...extra });
    };
    await message({ type: 'gemini_focus' });
    if (dom.signInState() === 'signed-out') return failed('signed-out', { signedOut: true });
    if (dom.localized()) return failed('page-not-english');
    if (typeof command.url !== 'string' || !command.url.startsWith('https://')) return failed('invalid-url');
    if (!dom.onCustomApps()) {
      panel?.start('Opening custom apps');
      location.assign('/customize/connectors');
      return result(command, { stage: 'navigating' });
    }
    panel?.start('Opening custom apps');
    if (reloads) panel?.step(`Trying again on a fresh page (try ${reloads + 1} of ${TIMINGS.fillReloads + 1})`);
    if (!(await dom.waitFor(dom.visibleCreate))) return failed('custom-apps-layout-unknown');
    const name = command.connector || CORE;
    // Gemini names an app from the server's own name (chat-on-steroids-core → "Chat On Steroids Core"),
    // not from ours, so every name of this app counts as the same app when keeping and checking.
    const names = sameApp(name, CORE) ? [name, LEGACY_CORE] : [name];
    const cardsOf = () => names.flatMap(each => dom.customAppCards(each));
    const toList = async () => { dom.backToList(); return !!(await dom.waitFor(dom.visibleCreate)) && (await dom.settledList(), true); };
    panel?.step('Checking existing apps');
    await dom.settledList();
    // Every app already there under this name is found first. One with this address is kept; each
    // with an old address, and each duplicate, is deleted before anything is added: Gemini cannot
    // edit an address, and two apps cannot share a name.
    let kept = null, failures = 0;
    for (let pass = 0; ; pass += 1) {
      kept = null;
      for (const each of names) for (let index = 0, rounds = 0; rounds < 15; rounds += 1) {
        const cards = dom.customAppCards(each);
        if (index >= cards.length) break;
        const existing = await dom.readCustomAppUrl(cards[index]);
        if (!existing) { dom.backToList(); return failed('custom-apps-layout-unknown'); }
        if (existing === command.url && !kept) {
          kept = existing;
          index += 1;
          if (!(await toList())) return failed('custom-apps-layout-unknown');
          continue;
        }
        panel?.step(`Deleting the old app (try ${failures + 1} of 3)`);
        if (await dom.deleteCustomApp(each, 8000, cards.length)) { failures = 0; await dom.settledList(); continue; }
        // A delete that did not take is tried again from the list (3 tries), which also finds it done late.
        if ((failures += 1) >= 3) return failed('delete-failed');
        if (!(await toList())) return failed('custom-apps-layout-unknown');
      }
      // Checked once more on a settled list: nothing is added while an app with this name is left.
      if (!(await toList())) return failed('custom-apps-layout-unknown');
      if (cardsOf().length === (kept ? 1 : 0)) break;
      if (pass >= 2) return failed('delete-failed');
    }
    if (kept) {
      await allowAll(cardsOf()[0]);
      panel?.done(`Done: Gemini already has ${name} with this address, and only once.`);
      return result(command, { stage: 'completed', outcome: 'current', existingUrl: kept, verified: true });
    }
    panel?.step('Adding the app');
    const next = await dom.fillCreateForm(command.url);
    if (!next) return failed('custom-apps-layout-unknown');
    panel?.step('Next');
    next.click();
    const step = await dom.waitFor(dom.connectStep, 15000);
    if (!step) return failed('custom-apps-layout-unknown');
    panel?.step("Ticking Google's notice");
    if (!step.checkbox.checked) step.checkbox.click();
    if (!(await dom.waitFor(() => step.checkbox.checked && !step.connect.disabled ? true : null, 3000))) return failed('custom-apps-layout-unknown');
    panel?.step('Connect');
    step.connect.click();
    const gone = dialog => !dialog.isConnected || dialog.getClientRects().length === 0;
    const enabled = button => !button.disabled && button.getAttribute('aria-disabled') !== 'true';
    /**
     * Gemini reaches the app through the tunnel before it closes a dialog, which can take a while. One
     * still open after connectMs gets a minute more; a Connect enabled again by then (Gemini gave up on
     * its own try) is pressed once more in place, before the page is reloaded.
     */
    const closes = async (dialog, connect, again) => {
      const closed = () => gone(dialog) || !connect.isConnected ? true : null;
      if (await dom.waitFor(closed, TIMINGS.connectMs)) return true;
      panel?.step('Gemini is slow to connect; waiting up to a minute more');
      if (again && enabled(connect)) { again(); connect.click(); }
      return !!(await dom.waitFor(closed, TIMINGS.connectExtraMs));
    };
    if (!(await closes(step.dialog, step.connect, () => { if (!step.checkbox.checked) step.checkbox.click(); }))) return failed('connect-failed');
    // Gemini then often asks to save the app, with a second Connect (seen live 2026-11-24); without
    // that click nothing is added. It is enabled once the app's actions loaded.
    const save = await dom.waitFor(dom.saveStep, 3000);
    if (save) {
      panel?.step('Saving the app');
      if (!(await dom.waitFor(() => enabled(save.connect) ? true : null, TIMINGS.connectMs + TIMINGS.connectExtraMs))) return failed('connect-failed');
      save.connect.click();
      if (!(await closes(save.dialog, save.connect, () => {}))) return failed('connect-failed');
    }
    // Verified on the list: exactly one app with this name, and it has the new address.
    panel?.step('Checking the app in Gemini');
    if (!(await toList())) return failed('verify-failed');
    const added = cardsOf();
    if (added.length !== 1) return failed('verify-failed');
    const shown = await dom.readCustomAppUrl(added[0]);
    if (shown === command.url) await allowAll(null);
    dom.backToList();
    if (shown !== command.url) return failed('verify-failed');
    panel?.done(`Done: ${name} is added and connected in Gemini, once, with this address.`);
    return result(command, { stage: 'completed', outcome: 'connected', verified: true });
  }

  async function run(command) {
    if (!command || typeof command.id !== 'string' || running.has(command.id)) return;
    running.add(command.id);
    // A stop meant for an earlier run of this command (handed back to this tab since) is spent.
    stopped.delete(command.id);
    try {
      if (command.kind === 'inspect-modes') {
        // A usage limit that should have reset: Gemini's page shows it until it reloads. Never over a draft.
        if (command.reload && sessionStorage.getItem('clf-reloaded') !== command.id && !dom.composer()?.innerText?.trim()) {
          sessionStorage.setItem('clf-reloaded', command.id);
          await result(command, { stage: 'navigating' });
          location.reload();
          return;
        }
        const found = await dom.inspectModes();
        await result(command, found ? { stage: 'completed', modes: found.modes, thinkingLevels: found.thinkingLevels }
          : { stage: 'failed', error: document.querySelector('[data-test-id="bard-mode-menu-button"]') ? 'mode-picker-unreadable' : 'no-model-picker' });
      } else if (command.kind === 'send') {
        await draw(true);
        try { await send(command); } finally { await draw(false); }
      } else if (command.kind === 'fill-app') {
        await fillApp(command);
      } else if (command.kind === 'stop') {
        await result(command, dom.stopGeneration() ? { stage: 'completed' } : { stage: 'failed', error: 'not-generating' });
      } else {
        await result(command, { stage: 'failed', error: 'unknown-command' });
      }
    } catch (error) {
      if (command.kind === 'fill-app') globalThis.CLF_SETUP_PANEL?.fail(`The page stopped with an error: ${String(error?.message || error).slice(0, 200)}`);
      await result(command, { stage: 'failed', error: `page-error: ${String(error?.message || error).slice(0, 200)}` });
    } finally {
      running.delete(command.id);
      schedule(100);
    }
  }

  new MutationObserver(() => schedule()).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-label', 'aria-checked'] });
  // A loop on dom.sleep, not setInterval: a hidden tab's interval fires once a minute, and a page
  // that reports that rarely takes no work and looks gone. It ends once the extension was reloaded.
  void (async () => {
    for (;;) {
      await sleep(REPORT_MS);
      try { if (!chrome.runtime?.id) return; } catch { return; }
      await report(true);
    }
  })();
  window.addEventListener('pageshow', () => void report(true));
  void report(true);
})();
