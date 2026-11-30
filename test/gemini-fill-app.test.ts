import { readFileSync } from 'node:fs';
import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, expect, it } from 'vitest';
import { GEMINI_ERRORS } from '../src/shared/gemini.js';

const domSource = readFileSync(new URL('../extension/gemini-dom.js', import.meta.url), 'utf8');
const contentSource = readFileSync(new URL('../extension/gemini-content.js', import.meta.url), 'utf8');
const panelSource = readFileSync(new URL('../extension/setup-panel.js', import.meta.url), 'utf8');
const address = (host: string) => `https://${host}.trycloudflare.com/mcp/core/${'a'.repeat(43)}`;
const NEW = address('new-name');

let dom: JSDOM | null = null;
afterEach(() => { dom?.window.close(); dom = null; });

/** `actions`: the app's "App actions" setting on its details page (live 2026-11-30), when drawn. */
interface App { name: string; url: string; actions?: string }

/**
 * Gemini's custom apps page as observed on 2026-11-22: a card per app, a details page with the
 * MCP URL and More options → Delete, and Create custom app → Next → Google's notice → Connect,
 * then (`saveStep`, seen live 2026-11-24) "Save your custom app" → Connect, enabled once its actions loaded.
 */
async function addInGemini(apps: App[], { flakyMenus = 0, lateMs = 0, duplicateOnAdd = false, staleDetails = false, saveStep = false, addedName = 'Gem Web Code Core',
  connectFails = 0, connectDelayMs = 0, timings = {} as Record<string, number> } = {}) {
  dom = new JSDOM(`<a aria-label="Google Account: Pat (pat@example.com)" href="#"></a>
    <button aria-label="Create custom app">Custom</button><section><h2>Custom apps</h2><div id="grid"></div></section>
    <div id="details"></div><div id="menus"></div><div id="dialogs"></div>`,
  { url: 'https://gemini.google.com/customize/connectors', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: new VirtualConsole() });
  const { window } = dom;
  const doc = window.document;
  doc.documentElement.lang = 'en';
  Object.defineProperty(window.HTMLElement.prototype, 'getClientRects', { value() { return this.isConnected ? [{ width: 10, height: 10 }] : []; } });
  const pressed: string[] = [];
  const button = (parent: Element, html: string, onClick: () => void) => {
    parent.insertAdjacentHTML('beforeend', html);
    const node = parent.lastElementChild!;
    node.addEventListener('click', onClick);
    return node as HTMLElement;
  };
  const render = () => {
    const grid = doc.getElementById('grid')!;
    grid.replaceChildren();
    for (const app of apps) {
      const card = doc.createElement('customize-card');
      grid.append(card);
      // As seen live on 2026-11-23: the label is "Name, description" and the name is in .title-text.
      button(card, `<button class="card-primary-action" aria-label="${app.name}, An MCP server"></button>`, () => open(app));
      card.insertAdjacentHTML('beforeend', `<div class="content"><div class="title"><span class="title-text">${app.name}</span></div><div class="subtitle">An MCP server</div></div>`);
    }
  };
  const open = (app: App) => {
    const details = doc.getElementById('details')!;
    details.innerHTML = `<dl><dt>MCP URL</dt><dd>${app.url}</dd><dt>Last synced</dt><dd>now</dd></dl>`;
    // As seen live on 2026-11-24: the details are painted first from a cache holding a deleted app's address, then synced.
    if (staleDetails) {
      const dl = details.querySelector('dl')!;
      const synced = dl.innerHTML;
      dl.innerHTML = `<dt>MCP URL</dt><dd>${address('cached-old')}</dd><dt>Last synced</dt><dd>yesterday</dd>`;
      setTimeout(() => { if (dl.isConnected) dl.innerHTML = synced; }, 400);
    }
    button(details, '<button aria-label="Back to Connectors"></button>', () => { details.innerHTML = ''; });
    if (app.actions) {
      const setting = button(details, `<button class="permission-dropdown-button" aria-label="Exec, ${app.actions}"><span class="permission-label">${app.actions}</span></button>`, () => {
        const menus = doc.getElementById('menus')!;
        menus.innerHTML = '<div role="menu" class="permission-dropdown-menu"></div>';
        for (const choice of ['Always allow', 'Always ask']) button(menus.firstElementChild!, `<button role="menuitem"><span class="gem-menu-item-label">${choice}</span></button>`, () => {
          pressed.push(`${choice} on ${app.url}`);
          app.actions = choice;
          setting.querySelector('.permission-label')!.textContent = choice;
          menus.innerHTML = '';
        });
      });
    }
    button(details, '<button aria-label="More options"></button>', () => {
      // A menu that does not open (a slow page) the first `flakyMenus` times.
      if (flakyMenus > 0) { flakyMenus -= 1; pressed.push('menu did not open'); return; }
      const menu = doc.getElementById('menus')!;
      menu.innerHTML = '<div role="menu"></div>';
      button(menu.firstElementChild!, '<button role="menuitem">Use now</button>', () => { throw new Error('never Use now'); });
      button(menu.firstElementChild!, '<button role="menuitem">Delete</button>', () => {
        menu.innerHTML = '';
        // Gemini's confirmation, as seen live on 2026-11-23: "Remove <name>?" with Cancel / Remove.
        const dialogs = doc.getElementById('dialogs')!;
        dialogs.innerHTML = `<mat-dialog-container role="dialog"><p>Remove ${app.name}? This removes the MCP server from Gemini.</p></mat-dialog-container>`;
        button(dialogs.firstElementChild!, '<button>Cancel</button>', () => { dialogs.innerHTML = ''; });
        button(dialogs.firstElementChild!, '<button>Remove</button>', () => {
          pressed.push(`delete ${app.url}`);
          apps.splice(apps.indexOf(app), 1);
          dialogs.innerHTML = ''; details.innerHTML = '';
          render();
        });
      });
    });
  };
  doc.querySelector('button[aria-label="Create custom app"]')!.addEventListener('click', () => {
    const dialogs = doc.getElementById('dialogs')!;
    dialogs.innerHTML = '<mat-dialog-container role="dialog"><input type="url" name="url"></mat-dialog-container>';
    const input = dialogs.querySelector('input')!;
    const next = button(dialogs.firstElementChild!, '<button disabled>Next</button>', () => {
      dialogs.innerHTML = '<mat-dialog-container role="dialog"><mat-checkbox><input type="checkbox"></mat-checkbox></mat-dialog-container>';
      const box = dialogs.querySelector('input')!;
      const add = () => {
        pressed.push(`add ${input.value}`);
        apps.push({ name: addedName, url: input.value });
        // A Gemini that kept a second copy: the list then shows two apps with the name.
        if (duplicateOnAdd) apps.push({ name: 'Gem Web Code Core (2)', url: input.value });
        dialogs.innerHTML = '';
        render();
      };
      const connect = button(dialogs.firstElementChild!, '<button disabled>Connect</button>', () => {
        // A Gemini that could not reach the app the first `connectFails` presses: the dialog stays, Connect enabled.
        if (connectFails > 0) { connectFails -= 1; pressed.push('connect did nothing'); return; }
        // A slow Gemini: Connect stays greyed out while it reaches the app.
        if (connectDelayMs) { connect.disabled = true; setTimeout(saveStep ? () => undefined : add, connectDelayMs); if (!saveStep) return; }
        if (!saveStep) { add(); return; }
        pressed.push('notice connect');
        dialogs.innerHTML = '<mat-dialog-container role="dialog"><h2>Save your custom app</h2><input type="text" value="Gem Web Code Core"></mat-dialog-container>';
        button(dialogs.firstElementChild!, '<button>Cancel</button>', () => { dialogs.innerHTML = ''; });
        const save = button(dialogs.firstElementChild!, '<button disabled>Connect</button>', add) as HTMLButtonElement;
        setTimeout(() => { save.disabled = false; }, 500);
      }) as HTMLButtonElement;
      box.addEventListener('click', () => { connect.disabled = !box.checked; });
    }) as HTMLButtonElement;
    input.addEventListener('input', () => { next.disabled = !input.value.startsWith('https://'); });
  });
  // A list that loads after the Custom button (a cold page) when lateMs is set.
  if (lateMs) setTimeout(render, lateMs); else render();

  const results: Array<Record<string, unknown>> = [];
  const sent: string[] = [];
  // The app hands the command back to its tab after the page reported navigating (a reload, which jsdom only pretends).
  let handed = 0;
  (window as unknown as { CLF_GEMINI_TIMINGS: unknown }).CLF_GEMINI_TIMINGS = { connectMs: 400, connectExtraMs: 1500, allowMs: 300, ...timings };
  (window as unknown as { chrome: unknown }).chrome = { runtime: { id: 'test', lastError: undefined, sendMessage(payload: Record<string, unknown>, reply: (value: unknown) => void) {
    if (payload.type === 'gemini_result') results.push(payload);
    if (payload.type !== 'gemini_state') sent.push(String(payload.type));
    const due = handed <= results.filter(r => r.stage === 'navigating').length;
    const commands = payload.type === 'gemini_state' && due ? [{ id: 'fill-1', kind: 'fill-app', url: NEW, connector: null }] : [];
    if (commands.length) handed += 1;
    setTimeout(() => reply({ ok: true, commands }), 0);
  } } };
  window.eval(domSource);
  window.eval(panelSource);
  window.eval(contentSource);
  for (const end = Date.now() + 40_000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 100))) {
    const last = results.at(-1);
    if (last && ['completed', 'failed'].includes(String(last.stage))) break;
  }
  const panel = (window as unknown as { CLF_SETUP_PANEL: { read(): { state: string; title: string; steps: string[]; ending: string | null } | null } }).CLF_SETUP_PANEL.read();
  const style = (window.document.getElementById('cos-setup-panel') as HTMLElement | null)?.style.pointerEvents ?? null;
  return { final: results.at(-1), stages: results.map(r => r.stage), pressed, apps, sent, panel, style, html: window.document.body.innerHTML };
}

it('deletes every old and duplicate Core app first, keeps the one with this address, and adds nothing', async () => {
  const { final, pressed, apps } = await addInGemini([
    { name: 'Gem Web Code Core', url: address('old-one') },
    { name: 'Other app', url: address('someone-else') },
    { name: 'gem-web-code core (2)', url: NEW },
    { name: 'Gem Web Code Core', url: address('old-two') },
    { name: 'Gem Web Code Core', url: NEW },
  ]);
  expect(final).toMatchObject({ stage: 'completed', outcome: 'current', existingUrl: NEW });
  expect(pressed).toEqual([`delete ${address('old-one')}`, `delete ${address('old-two')}`, `delete ${NEW}`]);
  expect(apps.map(app => [app.name, app.url])).toEqual([['Other app', address('someone-else')], ['gem-web-code core (2)', NEW]]);
}, 30_000);

it('keeps the Core app Gemini named "Chat On Steroids Core" when it has this address, and deletes it with an old one', async () => {
  const current = await addInGemini([
    { name: 'Chat On Steroids Core', url: NEW },
    { name: 'Other app', url: address('someone-else') },
  ]);
  expect(current.final).toMatchObject({ stage: 'completed', outcome: 'current', existingUrl: NEW, verified: true });
  expect(current.pressed).toEqual([]);
  dom!.window.close(); dom = null;
  const old = await addInGemini([{ name: 'Chat On Steroids Core', url: address('old-one') }]);
  expect(old.final).toMatchObject({ stage: 'completed', outcome: 'connected', verified: true });
  expect(old.pressed).toEqual([`delete ${address('old-one')}`, `add ${NEW}`]);
}, 60_000);

// Seen live 2026-11-27: Gemini names the added app from the server name chat-on-steroids-core.
it('verifies the added app when Gemini names it "Chat On Steroids Core", without deleting it again', async () => {
  const { final, pressed, apps } = await addInGemini([{ name: 'Gem Web Code Core', url: address('old-one') }], { addedName: 'Chat On Steroids Core' });
  expect(final).toMatchObject({ stage: 'completed', outcome: 'connected', verified: true });
  expect(pressed).toEqual([`delete ${address('old-one')}`, `add ${NEW}`]);
  expect(apps).toEqual([{ name: 'Chat On Steroids Core', url: NEW }]);
}, 30_000);

it('tries a delete that did not take again, and gives up after three tries without adding', async () => {
  const retried = await addInGemini([{ name: 'Gem Web Code Core', url: address('old-one') }], { flakyMenus: 2 });
  expect(retried.final).toMatchObject({ stage: 'completed', outcome: 'connected' });
  expect(retried.pressed).toEqual(['menu did not open', 'menu did not open', `delete ${address('old-one')}`, `add ${NEW}`]);
  dom!.window.close(); dom = null;
  const stuck = await addInGemini([{ name: 'Gem Web Code Core', url: address('old-one') }], { flakyMenus: 9, timings: { fillReloads: 0 } });
  expect(stuck.final).toMatchObject({ stage: 'failed', error: 'delete-failed' });
  expect(stuck.pressed).toEqual(['menu did not open', 'menu did not open', 'menu did not open']);
  expect(stuck.apps).toEqual([{ name: 'Gem Web Code Core', url: address('old-one') }]);
}, 60_000);

it('deletes every old Core app before it adds and connects the new one', async () => {
  const { final, pressed, apps } = await addInGemini([
    { name: 'Gem Web Code Core', url: address('old-one') },
    { name: 'Gem Web Code Core (2)', url: address('old-two') },
  ]);
  expect(final).toMatchObject({ stage: 'completed', outcome: 'connected' });
  expect(pressed).toEqual([`delete ${address('old-one')}`, `delete ${address('old-two')}`, `add ${NEW}`]);
  expect(apps).toEqual([{ name: 'Gem Web Code Core', url: NEW }]);
}, 30_000);

it('finds an old Core app in a list that loads late, and deletes it before adding', async () => {
  const { final, pressed, apps } = await addInGemini([{ name: 'Gem Web Code Core', url: address('old-one') }], { lateMs: 600 });
  expect(final).toMatchObject({ stage: 'completed', outcome: 'connected', verified: true });
  expect(pressed).toEqual([`delete ${address('old-one')}`, `add ${NEW}`]);
  expect(apps).toEqual([{ name: 'Gem Web Code Core', url: NEW }]);
}, 30_000);

it("reads an app's address only once Gemini synced its details, so a cached old address neither deletes the current app nor fails the check", async () => {
  const current = await addInGemini([{ name: 'Gem Web Code Core', url: NEW }], { staleDetails: true });
  expect(current.final).toMatchObject({ stage: 'completed', outcome: 'current', existingUrl: NEW, verified: true });
  expect(current.pressed).toEqual([]);
  dom!.window.close(); dom = null;
  const replaced = await addInGemini([{ name: 'Gem Web Code Core', url: address('old-one') }], { staleDetails: true });
  expect(replaced.final).toMatchObject({ stage: 'completed', outcome: 'connected', verified: true });
  expect(replaced.pressed).toEqual([`delete ${address('old-one')}`, `add ${NEW}`]);
}, 60_000);

it('presses Connect on "Save your custom app" too, once it is enabled, when Gemini asks to save the app', async () => {
  const { final, pressed, apps, panel } = await addInGemini([{ name: 'Gem Web Code Core', url: address('old-one') }], { saveStep: true });
  expect(final).toMatchObject({ stage: 'completed', outcome: 'connected', verified: true });
  expect(pressed).toEqual([`delete ${address('old-one')}`, 'notice connect', `add ${NEW}`]);
  expect(apps).toEqual([{ name: 'Gem Web Code Core', url: NEW }]);
  expect(panel!.steps.slice(-3)).toEqual(['Connect', 'Saving the app', 'Checking the app in Gemini']);
}, 30_000);

it('fails the add when the list afterwards does not show exactly one app with this name and address, once no reload is left', async () => {
  const { final } = await addInGemini([], { duplicateOnAdd: true, timings: { fillReloads: 0 } });
  expect(final).toMatchObject({ stage: 'failed', error: 'verify-failed' });
}, 30_000);

it('reloads the page and tries again when the check fails, keeping the added app and deleting the extra copy', async () => {
  const { final, stages, pressed, apps } = await addInGemini([], { duplicateOnAdd: true });
  expect(stages).toEqual(['navigating', 'completed']);
  expect(final).toMatchObject({ outcome: 'current', existingUrl: NEW, verified: true });
  expect(pressed).toEqual([`add ${NEW}`, `delete ${NEW}`]);
  expect(apps).toEqual([{ name: 'Gem Web Code Core', url: NEW }]);
}, 30_000);

it('waits longer for a slow Connect without pressing it again while Gemini works', async () => {
  const { final, stages, pressed, panel } = await addInGemini([], { connectDelayMs: 1000 });
  expect(stages).toEqual(['completed']);
  expect(final).toMatchObject({ outcome: 'connected', verified: true });
  expect(pressed).toEqual([`add ${NEW}`]);
  expect(panel!.steps).toContain('Gemini is slow to connect; waiting up to a minute more');
}, 30_000);

it('presses Connect once more, without a reload, when Gemini gave up on its first try', async () => {
  const { final, stages, pressed } = await addInGemini([], { connectFails: 1 });
  expect(stages).toEqual(['completed']);
  expect(final).toMatchObject({ outcome: 'connected', verified: true });
  expect(pressed).toEqual(['connect did nothing', `add ${NEW}`]);
}, 30_000);

it('reloads the page and adds the app again when Connect never finishes, and gives up only after 3 tries', async () => {
  const fixed = await addInGemini([], { connectFails: 2 });
  expect(fixed.stages).toEqual(['navigating', 'completed']);
  expect(fixed.final).toMatchObject({ outcome: 'connected', verified: true });
  expect(fixed.pressed).toEqual(['connect did nothing', 'connect did nothing', `add ${NEW}`]);
  expect(fixed.panel!.steps.slice(0, 2)).toEqual(['Opening custom apps', 'Trying again on a fresh page (try 2 of 3)']);
  dom!.window.close(); dom = null;
  const stuck = await addInGemini([], { connectFails: 99 });
  expect(stuck.stages).toEqual(['navigating', 'navigating', 'failed']);
  expect(stuck.final).toMatchObject({ error: 'connect-failed' });
  expect(stuck.pressed.filter(p => p.startsWith('add'))).toEqual([]);
}, 60_000);

const DELETE_STEP = (n: number) => `Deleting the old app (try ${n} of 3)`;

it('brings its tab to the front first, and the panel names each step, then done, never the address', async () => {
  const { sent, panel, style, html } = await addInGemini([{ name: 'Gem Web Code Core', url: address('old-one') }]);
  expect(sent[0]).toBe('gemini_focus');
  expect(panel).toMatchObject({
    state: 'done', title: "Gem Web Code is setting this up — please don't click or type in this tab until it says done",
    steps: ['Opening custom apps', 'Checking existing apps', DELETE_STEP(1), 'Adding the app', 'Next', "Ticking Google's notice", 'Connect', 'Checking the app in Gemini'],
    ending: 'Done: Gem Web Code Core is added and connected in Gemini, once, with this address.'
  });
  expect(style).toBe('none');
  // The panel never shows the Core address (it ends in a secret token).
  expect(html.split('cos-setup-panel')[1]).not.toContain('trycloudflare');
}, 30_000);

it('counts the delete tries in the panel and ends red with the same words the app shows', async () => {
  const { panel } = await addInGemini([{ name: 'Gem Web Code Core', url: address('old-one') }], { flakyMenus: 9, timings: { fillReloads: 0 } });
  expect(panel).toMatchObject({ state: 'failed', steps: ['Opening custom apps', 'Checking existing apps', DELETE_STEP(1), DELETE_STEP(2), DELETE_STEP(3)],
    ending: `${GEMINI_ERRORS['delete-failed']} The app shows the same message in Setup.` });
}, 60_000);

it("says the panel's errors in exactly the app's words", () => {
  const table = /const FILL_ERRORS = \{([\s\S]*?)\n  \};/.exec(contentSource)![1]!;
  const entries = [...table.matchAll(/'([a-z-]+)': (['"])(.*?)\2,/g)].map(match => [match[1], match[3]!.replace(/\\'/g, "'")]);
  expect(entries.length).toBe(7);
  for (const [code, text] of entries) expect(text).toBe(GEMINI_ERRORS[code!]);
});

it('sets every action of the kept app to Always allow, and nothing on an app that already allows all', async () => {
  const asking = await addInGemini([{ name: 'Gem Web Code Core', url: NEW, actions: 'Always ask' }]);
  expect(asking.final).toMatchObject({ stage: 'completed', outcome: 'current', existingUrl: NEW });
  expect(asking.pressed).toEqual([`Always allow on ${NEW}`]);
  expect(asking.apps[0]?.actions).toBe('Always allow');
  expect(asking.panel!.steps).toContain('Setting every action of the app to Always allow');
  const allowing = await addInGemini([{ name: 'Gem Web Code Core', url: NEW, actions: 'Always allow' }]);
  expect(allowing.final).toMatchObject({ stage: 'completed', outcome: 'current' });
  expect(allowing.pressed).toEqual([]);
  expect(allowing.panel!.steps).not.toContain('Setting every action of the app to Always allow');
}, 30_000);
