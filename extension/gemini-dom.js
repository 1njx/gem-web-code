/**
 * Everything that knows what the Gemini web app (gemini.google.com) looks like.
 *
 * Like chatgpt-dom.js for ChatGPT, this is the only file allowed to contain a Gemini selector.
 * Every reader returns a safe empty value instead of throwing, so a Gemini redesign degrades the
 * companion to "sees nothing" rather than breaking the page the user is working in.
 *
 * Anchors, all observed on the live page on 2026-11-20 (Google AI Pro account):
 *   · conversation id: the `/app/<hex>` path segment (also `/gem/<gem>/<hex>`)
 *   · composer: `rich-textarea .ql-editor[contenteditable]`
 *   · send / stop: buttons with aria-label "Send message" / "Stop response"
 *   · turns: `infinite-scroller[data-test-id="chat-history-container"] .conversation-container`
 *     (its id is Gemini's own turn id) holding `user-query` and `model-response`
 *   · answer prose: `model-response message-content .markdown`
 *   · mode picker: `[data-test-id="bard-mode-menu-button"]` and its `gem-menu-item[role=menuitemradio]`
 *     options, each with a stable `data-mode-id`; an `upsell_*` id is a model the account cannot use.
 *     2026-11-22: it renders after the composer and only once the tab has been on screen (a covered
 *     window has none), sits beside a Chat / Task switch, is a popover that ignores Escape, and a
 *     long press opens a "periodic table" dialog instead (never pressed here)
 *   · account: the Google Account button's aria-label, and the plan badge under the side-nav avatar
 *   · custom apps (/customize/connectors, observed 2026-11-22): a "Custom apps" section of
 *     `customize-card`s whose `button.card-primary-action` carries the app name as aria-label; its
 *     details page lists `dt` "MCP URL" / `dd` value and a "More options" menu (Use now, Disconnect,
 *     Delete: no edit); "Create custom app" opens a `mat-dialog-container` with `input[name=url]`,
 *     optional `clientId`/`clientSecret`, and Cancel / Next
 *
 * 2026-12-17 redesign (rolled out per account; both pages are read): the composer is a Lexical
 * editor `[data-test-id="prompt-input"][contenteditable]` that keeps a pasted text's lines but
 * drops "\n" in an inserted one; turns are `div[id=<turn id>]` holding `section[data-test-id=
 * "user-query"]` and `section[data-test-id="model-response"][data-turn-status=pending|streaming|
 * settled]`, the answer in its inner `[data-inline-copy-host]`; mode options carry no
 * data-mode-id (their title is mapped to the id the old page gave); an @-mention is
 * `span[data-at-mention-chip]`; attachments are `[data-test-id="attachment-tile"]`.
 *
 * Aria labels are English. Gemini custom MCP apps are themselves English-only (Google's help page),
 * so the integration requires the English UI; `localized()` reports when the page is not.
 *
 * None of these are a public Gemini API.
 */

var CLF_GEMINI_DOM = (() => {
  const COMPOSER = 'rich-textarea .ql-editor[contenteditable="true"], rich-textarea [contenteditable="true"], [data-test-id="prompt-input"][contenteditable="true"]';
  const SEND = 'button[aria-label="Send message"]';
  const STOP = 'button[aria-label="Stop response"], button[aria-label="Stop generating"]';
  const HISTORY = '[data-test-id="chat-history-container"]';
  const TURN = '.conversation-container';
  const MODE_BUTTON = '[data-test-id="bard-mode-menu-button"]';
  const MODE_OPTION = 'gem-menu-item[role="menuitemradio"][data-mode-id], [role="menuitemradio"][data-mode-id]';
  const MENU_ITEM = 'gem-menu-item[role="menuitem"], [role="menuitem"]';
  const RADIO = 'gem-menu-item[role="menuitemradio"], [role="menuitemradio"]';
  const ACCOUNT = '[aria-label^="Google Account:"]';
  const SIGN_IN = 'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/signin"], a[aria-label="Sign in"]';
  const ERROR = 'error-notification, [role="alert"], snack-bar-container, mat-snack-bar-container';
  const PLANS = ['Ultra', 'Pro', 'Plus'];

  const text = node => (node && (node.innerText ?? node.textContent) || '').replace(/\s+/g, ' ').trim();
  /** Text a person reads: without the hidden icon ligatures ("check_small", "lock") the 2026-12-17 page puts in its labels. */
  const readable = node => {
    if (!node?.ownerDocument) return '';
    // Its title and model are sibling spans laid out apart: their text is joined with a space.
    const walker = node.ownerDocument.createTreeWalker(node, 4);
    const parts = [];
    for (let leaf = walker.nextNode(); leaf; leaf = walker.nextNode()) if (!leaf.parentElement?.closest('[aria-hidden="true"]')) parts.push(leaf.nodeValue);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  };
  const visible = node => !!node && !node.hidden && (typeof node.getClientRects !== 'function' || node.getClientRects().length > 0);
  const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
  /**
   * Waits ms. Chrome runs a hidden tab's timers at most once a minute after 5 minutes, which stalled
   * every Gemini step for minutes and failed sends (seen live 2026-11-25), so a hidden page has the
   * extension's worker keep time: a message reply is not throttled like a timer. A reply that comes
   * early (an old worker without gemini_sleep) leaves the rest to an ordinary timer.
   */
  function sleep(ms) {
    return new Promise(resolve => {
      const started = Date.now();
      const rest = () => { const left = ms - (Date.now() - started); if (left > 20) setTimeout(resolve, left); else resolve(); };
      let runtime = null;
      try { runtime = document.visibilityState === 'hidden' && globalThis.chrome?.runtime?.id ? chrome.runtime : null; } catch { runtime = null; }
      if (!runtime) return void setTimeout(resolve, ms);
      try { runtime.sendMessage({ type: 'gemini_sleep', ms }, () => { void runtime.lastError; rest(); }); }
      catch { rest(); }
    });
  }

  /**
   * test() polled every 100 ms for up to ms; its last value. Gemini's page redraws on a timer, which a
   * hidden tab runs about once a second (live 2026-11-25), so a step waits seconds for Gemini to show
   * the result of a click, never a fixed few polls.
   */
  async function until(test, ms, current = () => true) {
    for (const end = Date.now() + ms; ; await sleep(100)) {
      const value = safe(test, null);
      if (value || Date.now() >= end || !current()) return value;
    }
  }

  /** Gemini's own conversation id, or null on a new/unsaved chat. */
  function conversationId(href = location.href) {
    return safe(() => {
      const path = new URL(href).pathname;
      const match = path.match(/^\/(?:u\/\d+\/)?(?:app|gem\/[^/]+)\/([0-9a-f]{8,32})(?:\/|$)/i);
      return match ? match[1].toLowerCase() : null;
    }, null);
  }

  function composer() { return safe(() => document.querySelector(COMPOSER), null); }
  /** The 2026-12-17 composer, which scripted inserts and deletes must reach through its own input events. */
  const lexical = box => !!box?.hasAttribute?.('data-lexical-editor');
  /** Select the whole composer and let the editor see the selection (Lexical reads it a moment later). */
  async function selectAll(box) {
    box.focus();
    const selection = box.ownerDocument.getSelection?.();
    if (selection) { const range = box.ownerDocument.createRange(); range.selectNodeContents(box); selection.removeAllRanges(); selection.addRange(range); }
    if (lexical(box)) await sleep(80);
  }
  /** Paste text at the selection: Lexical keeps each line as its paragraph (an inserted "\n" was dropped, live 2026-12-17). */
  function paste(box, value) {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    return !box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }
  /** A chat page (/app, a chat, or a Gem), as opposed to custom apps, settings and the like. */
  const onChatPage = () => safe(() => /^\/(?:u\/\d+\/)?(?:app|gem\/[^/]+)(?:\/|$)/.test(location.pathname), false);
  function sendButton() { return safe(() => [...document.querySelectorAll(SEND)].find(visible) || null, null); }
  function stopButton() { return safe(() => [...document.querySelectorAll(STOP)].find(visible) || null, null); }
  function generating() { return !!stopButton(); }

  /** Signed-in proof is the Google Account control; a sign-in link with no account is signed out. */
  function signInState() {
    return safe(() => {
      if (document.querySelector(ACCOUNT)) return 'signed-in';
      if (document.querySelector(SIGN_IN)) return 'signed-out';
      return 'unknown';
    }, 'unknown');
  }

  /**
   * Account label and plan. The address in the account control's label is deliberately not
   * returned: the app needs to know *that* an account is signed in and which plan it shows,
   * never to store or transmit the Google address.
   */
  function account() {
    return safe(() => {
      const control = document.querySelector(ACCOUNT);
      if (!control) return null;
      const label = (control.getAttribute('aria-label') || '').replace(/^Google Account:\s*/, '');
      const name = label.split(/\s*\(/)[0].trim() || null;
      let plan = null;
      for (const node of document.querySelectorAll('sidenav-mavatar-footer, [data-test-id="side-nav-footer"]')) {
        // The badge is its own element ("Pro" under the avatar name); match a whole leaf's text.
        const leaves = [...node.querySelectorAll('*')].filter(n => !n.children.length).map(text);
        plan = PLANS.find(p => leaves.includes(p)) || plan;
      }
      return { name, plan };
    }, null);
  }

  /** The mode (model) the picker button currently names, e.g. "Hydrogen". */
  function selectedModeLabel() {
    return safe(() => {
      const button = document.querySelector(MODE_BUTTON);
      if (!button) return null;
      const aria = button.getAttribute('aria-label') || '';
      const match = aria.match(/(?:currently|Selected model:)\s+(.+)$/i);
      // Gemini appends a level other than Low: "currently Hydrogen Medium" (seen live 2026-11-24).
      return (match ? match[1] : readable(button)).trim().replace(/\s+(?:Low|Medium|High|Extra high)$/i, '') || null;
    }, null);
  }

  /**
   * Parse one picker option: "Deeper analysis 4 Neon New" → title, model "4 Neon", badge. The live
   * option (2026-11-22) splits it into `.label` "Auto" and `.sublabel` "Adapts to your needs".
   */
  function parseOption(node) {
    const full = readable(node);
    // Not a clock time: a model at its limit says when it is back instead of its name ("… 10:22 PM", live 2026-11-26).
    const named = /\b(\d+(?:\.\d+)?\s+(?!AM\b|PM\b)[A-Z][A-Za-z]+)\b/;
    // The 2026-12-17 option is two plain spans, title and model, beside a hidden icon.
    const spans = [...node.querySelectorAll('span:not([aria-hidden="true"])')].filter(span => !span.children.length && text(span));
    const sub = text(node.querySelector('.sublabel')) || (node.querySelector('.label') ? '' : text(spans[1]));
    const model = (sub.match(named) || full.match(named) || [])[1] || null;
    const title = text(node.querySelector('.label')) || (!node.hasAttribute('data-mode-id') && text(spans[0])) || (model ? full.slice(0, full.indexOf(model)).trim() : full);
    // The new page's locked plan is a plain menu item with a lock icon, not an upsell_ id.
    const locked = !node.hasAttribute('data-mode-id') && [...node.querySelectorAll('[aria-hidden="true"]')].some(icon => text(icon) === 'lock');
    const id = node.getAttribute('data-mode-id') || modeIdOf(title, locked);
    const upsell = /^upsell_/i.test(id);
    const available = !upsell && node.getAttribute('aria-disabled') !== 'true';
    return {
      id,
      title: title || full,
      model: model ? `Gemini ${model}` : null,
      available,
      selected: node.getAttribute('aria-checked') === 'true',
      reason: upsell ? 'requires-upgrade' : null,
      // What Gemini says about a model it greys out, e.g. when it is back; never the model's name.
      note: available || upsell ? null : ((sub && !named.test(sub) ? sub : full.replace(title, '').trim()).slice(0, 120) || null),
    };
  }

  /**
   * The ids the old page gave these modes, so saved choices still name the same mode on the 2026-12-17
   * page, which gives none. Another title gets an id of its own name.
   */
  const MODE_IDS = { auto: '8c46e95b1a07cecc', 'everyday help': '56fdd199312815e2', 'deeper analysis': 'e6fa609c3fa255c0' };
  function modeIdOf(title, locked) {
    const key = String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!key) return '';
    if (locked) return `upsell_${key.replace(/[^a-z0-9]+/g, '_')}`;
    return MODE_IDS[key] || `title_${key.replace(/[^a-z0-9]+/g, '_')}`;
  }
  const LEVEL = /^(Low|Medium|High|Extra)\b/i;
  /** The open picker's mode options: by data-mode-id, or on the 2026-12-17 page the menu holding "Thinking level". */
  function modeNodes() {
    return safe(() => {
      const old = [...document.querySelectorAll(MODE_OPTION)];
      if (old.length) return old;
      const menu = [...document.querySelectorAll('[role="menu"]')].find(m => [...m.querySelectorAll(MENU_ITEM)].some(item => /Thinking level/i.test(readable(item))));
      if (!menu) return [];
      return [...menu.querySelectorAll('[role="menuitemradio"], [role="menuitem"]')].filter(node => node.closest('[role="menu"]') === menu
        && !/Thinking level/i.test(readable(node)) && !LEVEL.test(readable(node))
        && (node.getAttribute('role') === 'menuitemradio' || [...node.querySelectorAll('[aria-hidden="true"]')].some(icon => text(icon) === 'lock')));
    }, []);
  }

  /** Options in an already open mode picker; [] when it is closed. */
  function readOpenModes() {
    return safe(() => modeNodes().map(parseOption).filter(o => o.id), []);
  }

  /** Thinking-level radios in an open picker (the radios without a mode id). */
  function readOpenThinkingLevels() {
    return safe(() => [...document.querySelectorAll(RADIO)]
      .filter(n => !n.hasAttribute('data-mode-id'))
      .map(n => ({ label: readable(n).split(' ')[0], detail: readable(n).split(' ').slice(1).join(' '),
        selected: n.getAttribute('aria-checked') === 'true', available: n.getAttribute('aria-disabled') !== 'true' }))
      .filter(l => /^(Low|Medium|High|Extra)$/i.test(l.label)), []);
  }

  async function closeMenus() {
    const button = document.querySelector(MODE_BUTTON);
    // The 2026-11-22 picker is a popover that ignores Escape and has no backdrop; its button shuts it.
    // Only a picker that shows itself open is clicked: a second click would open it again.
    if (button?.getAttribute('aria-expanded') === 'true') safe(() => button.click(), null);
    else {
      safe(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), null);
      safe(() => document.querySelector('.cdk-overlay-backdrop')?.click(), null);
    }
    await until(() => !readOpenModes().length && !readOpenThinkingLevels().length, 2000);
  }

  async function openPicker(current = () => true) {
    // The picker renders a moment after the composer; wait up to 3 s before calling it missing.
    let button = null;
    for (let i = 0; i < 30 && current() && !(button = document.querySelector(MODE_BUTTON)); i += 1) await sleep(100);
    if (!button) return false;
    // Right after a model switch the first click often opens nothing (seen live 2026-11-24): click again, 3 times in all.
    for (let tries = 0; tries < 3 && current(); tries += 1) {
      button = document.querySelector(MODE_BUTTON) || button;
      if (!readOpenModes().length && button.getAttribute('aria-expanded') !== 'true') button.click();
      if (await until(() => readOpenModes().length, 3000, current)) return true;
      // Open without options: shut it, and wait until Gemini shows it shut, before the next try.
      if (button.getAttribute('aria-expanded') === 'true') {
        button.click();
        await until(() => button.getAttribute('aria-expanded') !== 'true', 2000, current);
      }
    }
    return readOpenModes().length > 0;
  }

  /** The open picker's thinking levels, waiting a moment for them (Auto has none: [] then). */
  async function openLevels(ms = 3000) {
    const item = [...document.querySelectorAll(MENU_ITEM)].find(n => /Thinking level/i.test(readable(n)));
    if (item && !readOpenThinkingLevels().length) item.click();
    for (const end = Date.now() + (item ? ms : 300); Date.now() < end && !readOpenThinkingLevels().length; ) await sleep(100);
    return readOpenThinkingLevels();
  }

  /**
   * Read the account's modes and each one's thinking levels (live 2026-11-24: Auto offers none,
   * Hydrogen and Neon Low/Medium/High). Gemini shows only the selected model's levels, so each
   * other available model is selected in turn to read them, and the model selected before is
   * selected again at the end; no level is ever clicked. Returns null when the picker could not be
   * read (no list is better than a guessed list).
   */
  async function inspectModes(current = () => true) {
    if (!(await openPicker(current))) return null;
    const modes = readOpenModes().map(mode => ({ ...mode, levels: null }));
    const original = modes.find(mode => mode.selected) || null;
    const levelsOf = async () => (await openLevels()).map(level => level.label);
    const thinkingLevels = await openLevels();
    if (original) original.levels = thinkingLevels.map(level => level.label);
    await closeMenus();
    for (const mode of modes) {
      if (mode === original || !mode.available || !current()) continue;
      if (!(await selectMode(mode.id, current)) || !(await openPicker(current))) continue;
      mode.levels = await levelsOf();
      await closeMenus();
    }
    if (original && modes.some(mode => mode !== original && mode.levels)) await selectMode(original.id, current);
    // Every level any model offers, as the default list (the selected model's selection marked).
    const seen = new Set(thinkingLevels.map(level => level.label));
    for (const mode of modes) for (const label of mode.levels || []) if (!seen.has(label)) { seen.add(label); thinkingLevels.push({ label, detail: '', selected: false, available: true }); }
    return { modes, thinkingLevels };
  }

  /** Why the last selectMode failed: 'picker' (did not open), 'missing' (no such option), 'disabled' or 'upsell'. */
  let modeFailure = null;
  /** What a disabled option said instead of its model ("Limit resets Nov 30, 9:22 PM"), or null. */
  let modeNote = null;

  /**
   * Select a mode by its stable data-mode-id. Refuses an upsell option at once. Right after a new
   * chat reloaded a tab that was never on screen, the picker failed to give a model 2 times in 3
   * (seen live 2026-11-25), so a picker that did not open, or a missing or disabled option, is tried
   * again for up to 20 s before giving up.
   */
  async function selectMode(modeId, current = () => true, ms = 20_000) {
    if (!modeId) return true;
    modeFailure = null;
    modeNote = null;
    for (const end = Date.now() + ms; current(); await sleep(1500)) {
      if (await openPicker(current)) {
        const node = modeNodes().find(n => parseOption(n).id === modeId);
        const option = node && parseOption(node);
        if (option?.available) {
          if (!option.selected) {
            node.click();
            // Picking a model shuts the picker. Wait for that: closing it before Gemini redrew opened it again.
            await until(() => !readOpenModes().length, 3000);
          }
          await closeMenus();
          modeFailure = null;
          return true;
        }
        modeFailure = !option ? 'missing' : option.reason === 'requires-upgrade' ? 'upsell' : 'disabled';
        modeNote = option?.note ?? null;
        await closeMenus();
        if (modeFailure === 'upsell') return false;
      } else modeFailure = 'picker';
      if (Date.now() >= end) return false;
    }
    return false;
  }

  /**
   * Select a thinking level by label (Low/Medium/High/Extra high). A model that offers no levels
   * (Auto) needs none: true, and nothing is clicked. False only when levels are shown without this one.
   */
  async function selectThinkingLevel(level, current = () => true) {
    if (!level) return true;
    if (!(await openPicker(current))) return false;
    const shown = await openLevels();
    if (!shown.length) { await closeMenus(); return true; }
    const node = [...document.querySelectorAll(RADIO)]
      .find(n => !n.hasAttribute('data-mode-id') && readable(n).toLowerCase().startsWith(String(level).toLowerCase()));
    const ok = !!node && node.getAttribute('aria-disabled') !== 'true';
    if (ok && node.getAttribute('aria-checked') !== 'true') {
      node.click();
      await until(() => !node.isConnected || node.getAttribute('aria-checked') === 'true', 3000);
    }
    await closeMenus();
    return ok;
  }

  /** Put text into the Quill composer the way a paste would, replacing any draft. */
  async function insertPrompt(value) {
    const box = composer();
    if (!box) return false;
    if (lexical(box)) {
      await selectAll(box);
      paste(box, String(value));
      await sleep(150);
      return text(box).replace(/\s+/g, '') === String(value).replace(/\s+/g, '');
    }
    box.focus();
    const selection = box.ownerDocument.getSelection?.();
    if (selection) { const range = box.ownerDocument.createRange(); range.selectNodeContents(box); selection.removeAllRanges(); selection.addRange(range); }
    const ok = safe(() => box.ownerDocument.execCommand('insertText', false, value), false);
    if (!ok || text(box) !== value.replace(/\s+/g, ' ').trim()) {
      box.textContent = '';
      for (const line of String(value).split('\n')) { const p = box.ownerDocument.createElement('p'); p.textContent = line; box.append(p); }
      box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
    }
    return text(box).length > 0;
  }

  function composerText() { return text(composer()); }

  /** Visible @-mention menu entries: [{ name, node }]. Entries are `button[role=menuitem]` "Name, description". */
  function mentionOptions() {
    return safe(() => [...document.querySelectorAll('button[role="menuitem"]')].filter(visible).map(node => ({
      name: (node.getAttribute('aria-label') || text(node)).split(',')[0].trim(), node,
    })), []);
  }

  /**
   * Start the composer with an @-mention of a connected app, which is how Google says to make sure
   * Gemini uses that custom app for the prompt. Replaces any draft. False when no connected app
   * with exactly that name is offered (not connected, turned off, or renamed) — never a guess.
   */
  /** The @-menu names the last mentionConnector saw, so a failure can say what Gemini offered instead. */
  let mentionSeen = [];
  async function mentionConnector(name, current = () => true, openMenu = null) {
    const box = composer();
    if (!box || !name) return false;
    const doc = box.ownerDocument;
    const clear = async () => {
      if (lexical(box)) {
        // Lexical ignores a scripted delete; its own delete input event empties it (live 2026-12-17).
        await selectAll(box);
        box.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
        await sleep(150);
        return;
      }
      box.focus();
      const selection = doc.getSelection?.();
      if (selection) { const range = doc.createRange(); range.selectNodeContents(box); selection.removeAllRanges(); selection.addRange(range); }
      safe(() => doc.execCommand('delete'), false);
      if (text(box)) { box.textContent = ''; box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContent' })); }
    };
    const wanted = name.trim().toLowerCase();
    // What each try saw, for the failure's detail: "@Gem*: Gem Web Code Core|…" (* = typed as real keys).
    let seen = [];
    const find = async (ms, label) => {
      const option = await until(() => {
        const options = mentionOptions();
        if (options.length) seen = options.map(o => o.name.slice(0, 24));
        return options.find(o => o.name.toLowerCase() === wanted);
      }, ms, current);
      // Without a menu, what the box held says whether the typing reached it (only what was typed here).
      mentionSeen.push(`${label}: ${seen.length ? seen.join('|') : `no menu, box "${text(box).slice(0, 20)}"`}`);
      seen = [];
      return option;
    };
    mentionSeen = [];
    // Gemini opens the menu from the key events around an inserted "@". Synthetic events work once
    // the page has seen a real keystroke; otherwise the extension types one trusted "@" (openMenu).
    // The unfiltered list is read whole: typing a multi-word name closes the menu at its first space.
    const key = (type, k) => box.dispatchEvent(new KeyboardEvent(type, { key: k, bubbles: true }));
    // Gemini's unfiltered menu can leave connected apps out (live 2026-12-16: only Google apps and
    // photo styles), so the name's first word is typed after the "@" to filter it, as a person would.
    const word = name.trim().split(/\s+/)[0];
    let option = null;
    // The 2026-12-17 page opens its menu only for real keys, so it goes straight to typing "@word" as real keys.
    if (!lexical(box)) {
      await clear();
      key('keydown', '@'); safe(() => doc.execCommand('insertText', false, '@'), false); key('keyup', '@');
      option = await find(3000, '@');
      if (!option && openMenu) {
        await clear();
        if (await openMenu('@')) option = await find(5000, '@*');
      }
      if (!option && mentionOptions().length) {
        const last = word.at(-1);
        key('keydown', last); safe(() => doc.execCommand('insertText', false, word), false); key('keyup', last);
        option = await find(3000, `@${word}`);
      }
    }
    // A freshly loaded page ignores synthetic typing (live 2026-12-16), so the word is typed as real keys too.
    if (!option && openMenu) {
      await clear();
      if (await openMenu(`@${word}`)) option = await find(5000, `@${word}*`);
    }
    const fail = async () => { key('keydown', 'Escape'); await closeMenus(); await clear(); return false; };
    if (!option) return fail();
    option.node.click();
    // The chip: `span.inline-chip[data-chip-raw-text="@Name"]` since 2026-11-25, `<strong>@Name</strong>` before.
    // The 2026-12-17 chip: `span[data-at-mention-chip]` holding the name without its "@".
    const chipped = () => [...box.querySelectorAll('[data-chip-raw-text], strong')]
      .some(n => (n.getAttribute('data-chip-raw-text') || text(n)).trim().toLowerCase() === `@${wanted}`)
      || [...box.querySelectorAll('[data-at-mention-chip]')].some(n => text(n).toLowerCase() === wanted);
    // A failed mention leaves nothing behind: a stray "@" stayed in the composer (live 2026-11-25).
    return (await until(chipped, 3000)) ? true : fail();
  }

  /**
   * Insert text at the composer's own caret, which Gemini leaves just after an @-mention chip.
   * Moving the selection ourselves put the caret inside the chip, and Gemini then sent the chip
   * alone without the text (live, 2026-11-20); so the caret is only set when it is outside the box.
   */
  async function appendPrompt(value) {
    const box = composer();
    if (!box) return false;
    const doc = box.ownerDocument;
    if (lexical(box)) {
      // Pasted at Gemini's own caret, just after the chip, so a message's lines stay lines.
      const before = text(box).length;
      if (!box.contains(doc.getSelection?.()?.anchorNode ?? null)) box.focus();
      paste(box, String(value));
      await sleep(150);
      return text(box).length > before;
    }
    const selection = doc.getSelection?.();
    if (!selection || !selection.anchorNode || !box.contains(selection.anchorNode)) {
      box.focus();
      if (selection) { const range = doc.createRange(); range.selectNodeContents(box); range.collapse(false); selection.removeAllRanges(); selection.addRange(range); }
    }
    const before = text(box).length;
    const ok = safe(() => doc.execCommand('insertText', false, value), false);
    return ok && text(box).length > before;
  }

  const PREVIEW = 'uploader-file-preview, [data-test-id="attachment-tile"]';
  const UPLOADING = '[role="progressbar"], .gem-attachment-content.loading';
  let attachFailure = null;
  const previews = () => safe(() => [...document.querySelectorAll(PREVIEW)], []);
  /** Gemini's own hidden upload fields (seen 2026-12-13): one takes images and videos, the one beside it documents. */
  function uploadInputs() {
    const inputs = safe(() => [...document.querySelectorAll('input[type="file"]')].filter(input => !input.disabled), []);
    const media = inputs.find(input => /(^|,)\s*image\/\*/.test(input.accept)) || null;
    const others = inputs.filter(input => input !== media && !/image\/\*/.test(input.accept));
    return { media, docs: others.find(input => media && input.parentElement === media.parentElement) || others[0] || null };
  }
  function toFile(file) {
    const raw = atob(file.base64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    return new File([bytes], file.name, { type: file.mimeType });
  }

  /**
   * Attach files the way Gemini's upload menu does: through its hidden file fields (images and videos
   * in one, documents in the other), replacing any attachment already in the composer. True once a
   * preview chip shows for each and none is still uploading; attachFailure() says why when not.
   */
  async function attachFiles(files, ms = 120_000) {
    attachFailure = null;
    if (!files?.length) return true;
    // The 2026-12-17 tile names its file: "Remove notes.txt".
    for (const button of previews().flatMap(preview => [...preview.querySelectorAll('button[aria-label="Remove attachment"], button[aria-label^="Remove "]')])) button.click();
    if (!(await until(() => previews().length === 0, 5000))) { attachFailure = 'old-attachments'; return false; }
    let inputs = uploadInputs();
    if (!inputs.media) {
      // Gemini may create its fields only once its upload menu was opened.
      const menu = safe(() => [...document.querySelectorAll('button[aria-label]')].find(button => visible(button) && /^(upload|open upload)/i.test(button.getAttribute('aria-label'))), null);
      if (menu) { menu.click(); inputs = await until(() => (uploadInputs().media ? uploadInputs() : null), 3000) || uploadInputs(); await closeMenus(); }
    }
    let made;
    try { made = files.map(file => ({ file: toFile(file), media: /^(image|video)\//.test(file.mimeType) })); }
    catch { attachFailure = 'unreadable'; return false; }
    for (const media of [true, false]) {
      const group = made.filter(entry => entry.media === media).map(entry => entry.file);
      if (!group.length) continue;
      // The 2026-12-17 image field takes one file; its neighbour takes any number of any kind.
      const input = media && (group.length === 1 || inputs.media?.multiple || !inputs.docs?.multiple) ? inputs.media : inputs.docs;
      if (!input) { attachFailure = media ? 'no-image-field' : 'no-file-field'; return false; }
      try {
        const transfer = new DataTransfer();
        for (const file of group) transfer.items.add(file);
        input.files = transfer.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      } catch { attachFailure = 'field-refused'; return false; }
    }
    if (!(await until(() => previews().length >= files.length, 20_000))) { attachFailure = `shown ${previews().length} of ${files.length}`; return false; }
    if (!(await until(() => !previews().some(preview => preview.querySelector(UPLOADING)), ms))) { attachFailure = 'still-uploading'; return false; }
    return true;
  }

  /** Click Send once it is enabled; true when Gemini took the message (Stop appears or the composer empties). */
  async function send({ acceptanceTimeoutMs = 8000, stillCurrent = () => true } = {}) {
    const deadline = Date.now() + acceptanceTimeoutMs;
    let button = sendButton();
    while ((!button || button.disabled || button.getAttribute('aria-disabled') === 'true') && Date.now() < deadline && stillCurrent()) {
      await sleep(100); button = sendButton();
    }
    if (!button || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
    const before = turns().length;
    button.click();
    while (Date.now() < deadline && stillCurrent()) {
      if (generating() || turns().length > before || !composerText()) return true;
      await sleep(100);
    }
    return generating() || turns().length > before;
  }

  function stopGeneration() { const button = stopButton(); if (!button) return false; button.click(); return true; }

  /**
   * Gemini's tool approval card ("Let Gemini use exec command?" with Don't allow, Allow once and
   * Always allow; seen live 2026-11-25) is drawn inside the answer. It is not answer text.
   */
  const CARD = 'action-card, remy-confirmation-card-v2';
  /**
   * Web images and video carousels Gemini adds to an answer (an image with "Source: …" and YouTube
   * cards, seen live 2026-11-26). Their captions and titles are not answer text either.
   */
  const MEDIA = 'single-image, base-carousel, base-video';
  const MEDIA_ITEMS = 'single-image, base-video';
  const enabled = b => !b.disabled && b.getAttribute('aria-disabled') !== 'true';
  const SKIP = `${CARD}, ${MEDIA}`;
  /** The answer's markup without approval cards or web media (a copy only when it holds one). */
  function prose(node) {
    if (!node?.querySelector(SKIP)) return node;
    const copy = node.cloneNode(true);
    copy.querySelectorAll(SKIP).forEach(card => (card.closest('.attachment-container') || card).remove());
    return copy;
  }
  /** Gemini's own controls inside an answer (copy, download, table export), never answer text. */
  const CHROME = 'button, gem-icon-button, mat-icon, .code-block-decoration, .table-footer, .hide-from-message-actions, [data-hide-from-message-actions], [aria-hidden="true"]';
  const BLOCKS = 'p, pre, table, ul, ol, h1, h2, h3, h4, h5, h6, blockquote, hr, code-block, div';
  /**
   * The answer as Markdown, which the app draws: paragraphs, headings, code with its language,
   * tables and lists as Gemini drew them (flattened text ran them all into one line, live
   * 2026-11-26), without web media, approval cards or Gemini's buttons.
   */
  function markdown(root) {
    if (!root) return '';
    const inline = node => {
      if (node.nodeType === 3) return node.nodeValue.replace(/\s+/g, ' ');
      if (node.nodeType !== 1 || node.matches(CHROME)) return '';
      const tag = node.localName;
      if (tag === 'br') return '\n';
      if (tag === 'code') return '`' + node.textContent + '`';
      const inner = [...node.childNodes].map(inline).join('');
      const word = inner.trim();
      if (!word) return inner;
      if (tag === 'strong' || tag === 'b') return `**${word}**`;
      if (tag === 'em' || tag === 'i') return `*${word}*`;
      if (tag === 'a' && /^https?:/i.test(node.getAttribute('href') || '')) return `[${word}](${node.getAttribute('href')})`;
      return inner;
    };
    const line = node => inline(node).replace(/[ \t]+\n/g, '\n').trim();
    const list = (node, indent) => [...node.children].filter(li => li.localName === 'li').map((li, i) => {
      const marker = node.localName === 'ol' ? `${i + 1}. ` : '- ';
      const nested = [...li.children].filter(child => child.localName === 'ul' || child.localName === 'ol');
      const own = li.cloneNode(true);
      own.querySelectorAll(':scope > ul, :scope > ol').forEach(child => child.remove());
      return [indent + marker + (own.querySelector(BLOCKS) ? markdown(own) : line(own)).replace(/\n+/g, ' '),...nested.map(child => list(child, indent + '   '))].join('\n');
    }).join('\n');
    // The app cannot show Gemini's web media, so each one leaves a line naming it in its place.
    const mediaNotes = node => [...(node.matches(MEDIA_ITEMS) ? [node] : node.querySelectorAll(MEDIA_ITEMS))].map(item => {
      const video = item.localName === 'base-video';
      const label = (video ? text(item.querySelector('.base-video-title')) : item.querySelector('img')?.getAttribute('alt')?.trim() || '')
        .replace(/[*_[\]`]/g, '').slice(0, 200);
      return `*${video ? 'Video' : 'Image'}, shown in Gemini${label ? `: ${label}` : ''}*`;
    });
    const blocks = [];
    for (const node of root.children) {
      if (node.matches(CARD) || node.matches(CHROME)) continue;
      if (node.matches(MEDIA) || (node.matches('.attachment-container') && node.querySelector(SKIP))) { blocks.push(...mediaNotes(node)); continue; }
      const tag = node.localName;
      if (/^h[1-6]$/.test(tag)) blocks.push(`${'#'.repeat(Number(tag[1]))} ${line(node)}`);
      else if (tag === 'p') blocks.push(line(node));
      else if (tag === 'code-block' || tag === 'pre') {
        const lang = text(node.querySelector('.code-block-decoration > span')).toLowerCase().replace(/[^a-z0-9+#-]/g, '');
        const code = (node.querySelector('code') || node).textContent.replace(/\n$/, '');
        blocks.push('```' + lang + '\n' + code + '\n```');
      } else if (tag === 'table') {
        const rows = [...node.rows].map(row => `| ${[...row.cells].map(cell => line(cell).replace(/\|/g, '\|').replace(/\n/g, ' ')).join(' | ')} |`);
        if (rows.length) rows.splice(1, 0, `|${' --- |'.repeat(node.rows[0].cells.length)}`);
        blocks.push(rows.join('\n'));
      } else if (tag === 'ul' || tag === 'ol') blocks.push(list(node, ''));
      else if (tag === 'blockquote') blocks.push(markdown(node).split('\n').map(text => `> ${text}`).join('\n'));
      else if (tag === 'hr') blocks.push('---');
      // A wrapper of blocks is read block by block; one with its own text as well is read as one line.
      else if (node.querySelector(BLOCKS) && ![...node.childNodes].some(child => child.nodeType === 3 && child.nodeValue.trim())) blocks.push(markdown(node));
      else blocks.push(line(node));
    }
    return blocks.filter(Boolean).join('\n\n');
  }
  /** A card in this answer still waiting for a choice: its app, its question and its buttons. */
  function pendingApproval(answer) {
    return safe(() => {
      for (const card of answer?.querySelectorAll('remy-confirmation-card-v2') ?? []) {
        const buttons = [...card.querySelectorAll('button')].filter(enabled);
        const always = buttons.find(b => text(b) === 'Always allow');
        const once = buttons.find(b => text(b) === 'Allow once');
        if (!always && !once) continue;
        const ask = text(card.querySelector('.v2-body-content .body-text') || card.querySelector('.body-text'));
        const deny = buttons.find(b => /^Don.t allow$/.test(text(b)));
        return { card, app: text(card.querySelector('.header-text')), ask, always: always || null, once: once || null, deny: deny || null };
      }
      return null;
    }, null);
  }

  const USER = 'section[data-test-id="user-query"]', ANSWER = 'section[data-test-id="model-response"]';
  /** The 2026-12-17 page's turns: the element carrying Gemini's turn id around a question and its answer. */
  function newTurnNodes() {
    const stop = document.querySelector('article[aria-label="Conversation"], [data-test-id="chat-container"]');
    const nodes = [];
    for (const section of document.querySelectorAll(`${USER}, ${ANSWER}`)) {
      let node = section.parentElement;
      while (node && node !== stop && !node.id) node = node.parentElement;
      if (node && node !== stop && !nodes.includes(node)) nodes.push(node);
    }
    return nodes;
  }
  /** Text without Gemini's buttons and hidden icons (a question's Copy and Edit, an answer's toolbar). */
  const bare = node => {
    if (!node) return '';
    const copy = node.cloneNode(true);
    copy.querySelectorAll('button, [role="toolbar"], [aria-hidden="true"]').forEach(n => n.remove());
    return text(copy);
  };

  /** Conversation turns in page order, each with Gemini's own turn id. */
  function turns() {
    return safe(() => {
      const root = document.querySelector(HISTORY) || document;
      const old = [...root.querySelectorAll(TURN)];
      return (old.length ? old : newTurnNodes()).map(node => {
        const user = node.querySelector('user-query') || node.querySelector(USER);
        const answer = node.querySelector('model-response') || node.querySelector(ANSWER);
        // The new answer: its inner copy host (the outer one also holds Gemini's own controls).
        const status = answer?.getAttribute('data-turn-status') ?? null;
        const shown = !answer ? null : answer.querySelector('message-content .markdown') || answer.querySelector('message-content')
          || [...answer.querySelectorAll('[data-inline-copy-host]')].find(host => !host.hasAttribute('data-model-response-turn-id')) || null;
        const clean = prose(shown);
        const userText = !user ? '' : user.matches(USER) ? bare(user) : text(user.querySelector('.query-text') || user).replace(/^You said\s*/, '');
        return {
          id: node.id || null,
          user: userText,
          answer: markdown(shown),
          answerHtml: clean ? clean.innerHTML : '',
          approval: pendingApproval(answer),
          // A tool approval card in the answer, waiting or already answered (then Gemini adds the next turn).
          card: !!answer?.querySelector('remy-confirmation-card-v2'),
          // While Gemini works it shows a changing headline of its thinking here (live 2026-11-27:
          // "Calculating prime numbers …", then "Evaluating …"); it is empty once the answer is done.
          // The new page shows "Thinking…", then "Connecting to <app>", in the answer until its text starts.
          thinking: !answer ? '' : (status === 'pending' || status === 'streaming') && !shown ? bare(answer).slice(0, 300)
            : text(answer.querySelector('thinking-overlay .animated-thinking-content') || answer.querySelector('thinking-overlay')).slice(0, 300),
          // Gemini keeps `processing-state-visible` on finished answers too (live, 2026-11-20), so it
          // proves nothing; only a busy marker does. The page-level Stop button is the real signal,
          // which snapshot() and the content script combine with this.
          // The new page says so itself: data-turn-status pending, streaming, then settled (live 2026-12-17).
          final: !!answer && (status ? status === 'settled' : !answer.querySelector('[aria-busy="true"]')),
        };
      });
    }, []);
  }

  /** Visible provider errors (quota, sign-in, policy). Text is returned as Gemini shows it. */
  function errors() {
    return safe(() => [...document.querySelectorAll(ERROR)].filter(visible).map(n => {
      const t = text(n);
      return {
        text: t,
        quota: /\blimit\b|quota/i.test(t),
        signedOut: /sign in/i.test(t),
      };
    }).filter(e => e.text), []);
  }

  /** True when the page's own UI language is not English (custom apps and our aria anchors need English). */
  function localized() {
    return safe(() => { const lang = (document.documentElement.lang || '').toLowerCase(); return !!lang && !lang.startsWith('en'); }, false);
  }

  // ---- custom apps page (Delete, Next, the notice and Connect only for "Add it in Gemini for me")

  const CREATE_APP = 'button[aria-label="Create custom app"]';
  const onCustomApps = () => safe(() => /\/customize\/connectors\/?$/.test(location.pathname), false);
  async function waitFor(find, ms = 8000) {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
      const found = safe(find, null);
      if (found) return found;
    }
    return null;
  }
  const visibleCreate = () => [...document.querySelectorAll(CREATE_APP)].find(visible) || null;

  /** An app name compared loosely: any case, "-"/"_" as spaces, and no " (2)" a duplicate may get. */
  const appName = name => String(name || '').toLowerCase().replace(/[-_\s]+/g, ' ').replace(/\s*\(\d+\)$/, '').trim();

  /**
   * Every listed custom app with this name, first to last (an earlier add can leave duplicates).
   * A card's label is "Name, description" (seen live 2026-11-23), so the name is read from its
   * title, then the label, then the label's part before the first comma.
   */
  function customAppCards(name) {
    const wanted = appName(name);
    return safe(() => [...document.querySelectorAll('button.card-primary-action')].filter(b => {
      const label = b.getAttribute('aria-label') || '';
      const title = text(b.closest('customize-card')?.querySelector('.title-text'));
      return [title, label, label.split(',')[0]].some(candidate => candidate && appName(candidate) === wanted);
    }), []);
  }

  /** Waits until the app list stops changing (same card count for 1 s, 8 s at most): a list still loading must not read as "no app". */
  async function settledList(ms = 8000) {
    let last = -1, since = Date.now();
    for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
      const count = safe(() => document.querySelectorAll('button.card-primary-action').length, 0);
      if (count !== last) { last = count; since = Date.now(); } else if (Date.now() - since >= 1000) return true;
    }
    return false;
  }

  /** The first listed custom app with this name, or null. */
  function customAppCard(name) {
    return customAppCards(name)[0] || null;
  }

  /** A row's value on the open app's details page ("MCP URL", "Last synced"), or ''. */
  const detailsValue = label => safe(() => text([...document.querySelectorAll('dt')].find(dt => text(dt) === label)?.nextElementSibling), '');

  /** The "MCP URL" shown on the open app's details page, or null. */
  function detailsUrl() {
    const value = detailsValue('MCP URL');
    return /^https:\/\/\S+$/.test(value) ? value : null;
  }

  /**
   * Opens an app's details page (by name: the first such app, or the given card) and reads its address. Null when unreadable.
   * Gemini first paints the details from a cache that can still hold a deleted app with the same name (seen live
   * 2026-11-24: the day before's address, replaced 0.3 s later along with "Last synced"). So the address is read once it
   * synced: 0.3 s after "Last synced" or the address changed, or once both stayed the same for 2 s.
   */
  async function readCustomAppUrl(target, ms = 10000) {
    const card = typeof target === 'string' ? customAppCard(target) : target;
    if (!card) return null;
    card.click();
    let first = null, last = null, since = 0;
    for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
      const url = detailsUrl();
      if (!url) continue;
      const state = `${url}\n${detailsValue('Last synced')}`;
      first ??= state;
      if (state !== last) { last = state; since = Date.now(); continue; }
      if (Date.now() - since >= (state === first ? 2000 : 300)) return url;
    }
    return null;
  }

  function backToList() {
    safe(() => document.querySelector('button[aria-label="Back to Connectors"]')?.click(), null);
  }

  /** The permission buttons of the open app's "App actions": one per group ("Read only", "Write / delete"), then one per action. */
  const permissionButtons = () => safe(() => [...document.querySelectorAll('button.permission-dropdown-button')].filter(visible), []);
  const permissionOf = button => text(button.querySelector('.permission-label') || button);

  /**
   * Sets every action of the open app's details page to "Always allow" (live markup 2026-11-30: each group and
   * action has a menu button labelled "<name>, <setting>" whose menu offers Always allow / Always ask). A group is
   * set first, which sets its actions too; any action still asking is set after. `changing` is called once before
   * the first change. Returns how many buttons it set, or null when the section is not drawn or a menu did not
   * offer Always allow.
   */
  async function allowAllActions(ms = 8000, changing = () => {}) {
    if (!(await waitFor(() => permissionButtons().length ? true : null, ms))) return null;
    let changed = 0;
    for (let tries = permissionButtons().length + 3; tries > 0; tries--) {
      const button = permissionButtons().find(b => permissionOf(b) !== 'Always allow');
      if (!button) return changed;
      if (!changed) changing();
      button.click();
      const item = await waitFor(() => [...document.querySelectorAll('[role="menu"].permission-dropdown-menu [role="menuitem"]')]
        .find(i => text(i.querySelector('.gem-menu-item-label') || i) === 'Always allow') || null, 3000);
      if (!item) { safe(() => document.querySelector('.cdk-overlay-backdrop')?.click(), null); return null; }
      item.click();
      changed += 1;
      await waitFor(() => permissionOf(button) === 'Always allow' || !button.isConnected ? true : null, 3000);
    }
    return null;
  }

  /** The open details page's "More options" button (where Gemini's own Delete is). */
  function detailsMoreOptions() {
    return safe(() => [...document.querySelectorAll('button[aria-label="More options"]')]
      .find(b => visible(b) && !b.closest('customize-card')) || null, null);
  }

  /** Opens "Create custom app" and fills the MCP Server URL. Returns the Next button, or null if the form was not recognized. */
  async function fillCreateForm(url, ms = 6000) {
    const create = await waitFor(visibleCreate, ms);
    if (!create) return null;
    create.click();
    const input = await waitFor(() => document.querySelector('mat-dialog-container input[name="url"], [role="dialog"] input[name="url"]'), ms);
    if (!input) return null;
    input.focus();
    // Angular's form listens for input events; the native setter makes it see the new value.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, url);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.dispatchEvent(new Event('blur', { bubbles: true }));
    const dialog = input.closest('mat-dialog-container, [role="dialog"]') || document;
    const next = await waitFor(() => [...dialog.querySelectorAll('button')].find(b => text(b) === 'Next' && !b.disabled) || null, Math.min(ms, 3000));
    return input.value === url ? next : null;
  }

  /**
   * Deletes the open app from its details page: More options → Delete, then the confirmation
   * "Remove <name>?" → Remove (both observed 2026-11-23; "Delete" is accepted there too). True once
   * the list shows fewer apps with this name than `before` (one card, by default). On failure a
   * confirmation still open is cancelled, so a retry starts from a clean page.
   */
  async function deleteCustomApp(name, ms = 8000, before = 1) {
    const dialogs = () => [...document.querySelectorAll('mat-dialog-container, [role="dialog"], [role="alertdialog"]')].filter(visible);
    const button = (labels, scope) => scope.flatMap(node => [...node.querySelectorAll('button')]
      .filter(b => labels.includes(text(b)) && !b.disabled)).at(0) || null;
    const more = detailsMoreOptions();
    if (!more) return false;
    more.click();
    const item = await waitFor(() => [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].find(b => visible(b) && text(b) === 'Delete') || null, 3000);
    if (!item) { await closeMenus(); return false; }
    item.click();
    const confirm = await waitFor(() => button(['Remove', 'Delete'], dialogs()), 3000);
    if (confirm) confirm.click();
    await sleep(800);
    if (!onCustomApps() || !visibleCreate()) backToList();
    if (await waitFor(() => visibleCreate() && customAppCards(name).length < before ? true : null, ms)) return true;
    button(['Cancel'], dialogs())?.click();
    return false;
  }

  /** The step after Next: "Connect this MCP server", with Google's notice to tick and Connect. */
  function connectStep() {
    return safe(() => {
      const dialog = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')]
        .find(node => visible(node) && node.querySelector('mat-checkbox input[type="checkbox"]'));
      if (!dialog) return null;
      const checkboxes = dialog.querySelectorAll('mat-checkbox input[type="checkbox"]');
      const connect = [...dialog.querySelectorAll('button')].filter(b => text(b) === 'Connect');
      return checkboxes.length === 1 && connect.length === 1 ? { dialog, checkbox: checkboxes[0], connect: connect[0] } : null;
    }, null);
  }

  /**
   * The step Gemini can show after the notice's Connect (seen 2026-11-24, not every time): "Save your
   * custom app" with the app's name, its actions and a second Connect. Null while it is not shown.
   */
  function saveStep() {
    return safe(() => {
      const dialog = [...document.querySelectorAll('mat-dialog-container, [role="dialog"]')]
        .find(node => visible(node) && !node.querySelector('mat-checkbox input[type="checkbox"]') &&
          [...node.querySelectorAll('button')].some(b => text(b) === 'Connect'));
      if (!dialog) return null;
      const connect = [...dialog.querySelectorAll('button')].filter(b => text(b) === 'Connect');
      return connect.length === 1 ? { dialog, connect: connect[0] } : null;
    }, null);
  }

  /** Points the person at the control they press themselves; never clicks it. */
  function highlight(node, note) {
    safe(() => {
      node.style.outline = '3px solid #f5a524';
      node.style.outlineOffset = '3px';
      node.scrollIntoView?.({ block: 'center' });
      document.getElementById('clf-gemini-note')?.remove();
      const box = document.createElement('div');
      box.id = 'clf-gemini-note';
      box.setAttribute('role', 'status');
      box.textContent = note;
      Object.assign(box.style, { position: 'fixed', zIndex: '2147483647', left: '50%', bottom: '24px', transform: 'translateX(-50%)',
        maxWidth: '520px', padding: '12px 16px', borderRadius: '10px', background: '#1f1f1f', color: '#fff',
        border: '2px solid #f5a524', font: '14px/1.4 system-ui, sans-serif', boxShadow: '0 6px 24px rgba(0,0,0,.4)' });
      document.body.append(box);
      setTimeout(() => box.remove(), 60_000);
    }, null);
  }

  /** One compact snapshot the content script reports to the app. */
  function snapshot() {
    const all = turns();
    const last = all[all.length - 1] || null;
    return {
      url: safe(() => location.origin + location.pathname, ''),
      conversationId: conversationId(),
      signIn: signInState(),
      account: account(),
      selectedMode: selectedModeLabel(),
      composerReady: !!composer(),
      generating: generating(),
      turnCount: all.length,
      lastTurn: last && { id: last.id, final: last.final && !generating(), answerChars: last.answer.length },
      errors: errors(),
      localized: localized(),
    };
  }

  return {
    conversationId, composer, onChatPage, sendButton, stopButton, generating, signInState, account,
    selectedModeLabel, readOpenModes, readOpenThinkingLevels, inspectModes, selectMode, modeFailure: () => modeFailure, modeNote: () => modeNote,
    selectThinkingLevel, insertPrompt, composerText, mentionOptions, mentionConnector, mentionSeen: () => mentionSeen.join('; '), appendPrompt, attachFiles, attachFailure: () => attachFailure,
    send, stopGeneration, turns, errors, sleep,
    localized, snapshot, parseOption,
    onCustomApps, customAppCard, customAppCards, settledList, readCustomAppUrl, backToList, detailsMoreOptions, fillCreateForm, highlight, waitFor, visibleCreate, deleteCustomApp, connectStep, saveStep, allowAllActions,
  };
})();
