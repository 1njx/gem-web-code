/**
 * Gemini web provider: the one owner of what the companion sees on gemini.google.com, the
 * account's observed Gemini modes, and the queue of prompts the app sends to Gemini.
 *
 * Tool use does not run through here. Gemini calls this app's Core/Desktop/Plugins MCP connector
 * itself once the person added it under Gemini → Connectors → Custom; those calls go through the
 * same MCP kernel, permissions and recording as ChatGPT's. This module drives and observes the
 * page only.
 *
 * Delivery is at-most-once. A command is handed to exactly one tab; that tab must be authorized
 * (`sending`) before it presses Send; once authorized it is never handed out again. A send whose
 * outcome was not observed ends `unknown` — never `completed` and never resent.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readDurable, writeDurableSoon } from './durable.js';
import { logInfo, logWarn } from './logger.js';
import sharp from 'sharp';
import { notifyChanged, recordChatObservations, type ChatObservation } from './session/recorder.js';
import { readEvents, upsertMessageEvent, writeAsset } from './session/store.js';
import type { AssetRef } from '../shared/session.js';
import type { InputAttachment } from '../shared/input.js';
import { GEMINI_NATIVE_ID, PROVIDERS, geminiConversationKey } from '../shared/providers.js';
import { GEMINI_ERRORS, GEMINI_MAX_FILES, GEMINI_MAX_FILE_BYTES, GEMINI_MAX_TOTAL_BYTES, GEMINI_TUNNEL_WAIT_MS, geminiLimitResetAt, geminiUrlFingerprint, type GeminiFile, type GeminiCommandSummary, type GeminiMode, type GeminiStatus, type GeminiThinkingLevel } from '../shared/gemini.js';

export const PAGE_LIVE_MS = 60_000;
const QUEUE_MS = 3 * 60_000;
/** Gemini's custom apps page: the one address "Add it in Gemini for me" opens in the default browser. */
export const GEMINI_CUSTOM_APPS_URL = 'https://gemini.google.com/customize/connectors';
/**
 * How long a fill waits for the custom apps page the default browser opened before the extension
 * opens one itself (in its own browser, when that is not the default one).
 */
export const FILL_OPEN_FALLBACK_MS = 15_000;
/** How long a new chat waits for a busy page before the extension opens a fresh one. */
export const BUSY_OPEN_MS = 10_000;
const CLAIM_MS = 2 * 60_000;
const SENDING_MS = 60_000;
const ANSWER_MS = 35 * 60_000;
const MAX_PROMPT = 100_000;
const MAX_COMMANDS = 40;
const MAX_NAVIGATIONS = 3;
/** A saved model list older than this is read again when a signed-in page reports. */
export const MODES_STALE_MS = 24 * 60 * 60_000;
const MODES_LIMITED_STALE_MS = 15 * 60_000;
/** After a failed read, no automatic read for this long (Refresh still reads at once). */
export const MODES_BACKOFF_MS = 10 * 60_000;
// Queue timeouts mean no page took the read, not that reading failed: no backoff for those.
const NOT_A_READ_FAILURE = ['gemini-page-not-connected', 'no-ready-gemini-page'];

type Stage = 'queued' | 'claimed' | 'sending' | 'sent' | 'completed' | 'failed' | 'cancelled' | 'unknown';
type Kind = 'send' | 'inspect-modes' | 'stop' | 'fill-app';
/** Which of this app's connectors a fill adds in Gemini: Core, or Plugins (external MCP plugins). */
type GeminiApp = 'core' | 'plugins';

interface Command {
  id: string;
  kind: Kind;
  stage: Stage;
  prompt: string | null;
  /** send: files to attach in Gemini, kept only until Gemini has the message. */
  files?: GeminiFile[];
  /** send: the same files after Gemini has them, until the chat history keeps them with the message. */
  shown?: GeminiFile[];
  modeId: string | null;
  thinkingLevel: string | null;
  connector: string | null;
  /** Gemini's native id the send continues, or null for a new chat. */
  conversationId: string | null;
  tab: number | null;
  navigations: number;
  createdAt: number;
  updatedAt: number;
  sentAt: number | null;
  error: string | null;
  sessionId: string | null;
  answerChars: number | null;
  /** fill-app: the https address to fill in Gemini's custom app form. */
  url: string | null;
  /** fill-app: the connector it adds (Core unless it is the Plugins one). */
  app: GeminiApp;
  outcome: string | null;
  /** Whether the extension may open a Gemini page for this command when none reports. */
  openPage: boolean;
  /** send: the tool approval Gemini waits on in its tab ("App: Let Gemini use …?"), until the answer. */
  approval?: string | null;
  /** send: the person's answer to that approval, from the app, until the page takes it. */
  approvalChoice?: { ask: string; choice: GeminiApprovalChoice } | null;
  /** send: Gemini's thinking headlines while it works ("Calculating …"), newest last. */
  thoughts?: string[];
  /** send: queued by the app itself to continue a send whose reply got stuck; this one's id. */
  recoveryOf?: string;
  /** send: how many stuck replies this chain already recovered from. */
  recoveries?: number;
  /** send: the page reloads its tab once before sending (a stuck reply stays stuck until then). */
  reload?: boolean;
  /** send: already sent; the page only follows the reply (handed back after its page lost it). */
  watch?: boolean;
  /** send: the tab to hand it to while that tab reports (a recovery's or a lost send's own tab). */
  preferTab?: number;
}

/** How long after "sent" a page must list a send among its running ones before the app takes it back. */
export const LOST_SEND_GRACE_MS = 15_000;
/** How long a sent send's tab may be silent (closed, or frozen by the browser) before another page follows its reply. */
export const TAB_GONE_MS = 2 * 60_000;

/** How many stuck replies in a row the app recovers from by itself before telling the person. */
export const MAX_RECOVERIES = 4;
/**
 * What the app sends to continue a stuck reply. Live 2026-11-30: a long Roblox build stalled right after
 * Gemini wrote a 20 KB script, each "continue" redid that same step and stalled again at the next long
 * one. Saying what went wrong lets Gemini check what is done and write long files in parts.
 */
export const RECOVERY_PROMPT = 'Your last reply stopped before it finished, most likely because one tool call was too long ' +
  'to write in one go. Continue the task from where it stopped. First check what is already done instead of redoing it, ' +
  'then write any long script or file in several smaller tool calls (about 150 lines each, adding to it piece by piece).';

/**
 * Gemini stops a reply after about a dozen rounds of tool calls and asks the person to "Reply continue"
 * (live 2026-12-14: 8 of 21 Roblox turns ended that way, at 10 to 13 rounds each, from 8 to 65 calls).
 */
export const CONTINUE_PROMPT = 'continue. You stopped because Gemini limits how many tool calls one reply can make; ' +
  'the app sends this for you, so never ask me to say continue. Finish everything left from my request: first check what ' +
  'is already done instead of redoing it, and put independent tool calls (reads, searches) in the same step.';

/** Whether a finished reply stopped at Gemini's tool-call limit or asks to be told to continue. */
export function geminiAskedToContinue(answer: string): boolean {
  // shortcut: English wording only, the way Gemini wrote it live; add other languages if a person sees one.
  return /\b(reply|say|type|send|tell me)\W{0,4}continue\b/i.test(answer) ||
    /\btool[- ]?calls?\W{0,3}(cap|limit|budget)\b|\b(tool[- ]?calls?|tool[- ]call budget) (ran|run|running) out\b|\bran out of tool[- ]?calls?\b/i.test(answer);
}

/** An answer to Gemini's tool approval card, pressed by the page: Allow once or Don't allow. */
export type GeminiApprovalChoice = 'once' | 'deny';
const MAX_THOUGHTS = 40;

const snapshotSchema = z.object({
  url: z.string().max(400).catch(''),
  conversationId: z.string().regex(GEMINI_NATIVE_ID).nullable().catch(null),
  signIn: z.enum(['signed-in', 'signed-out', 'unknown']).catch('unknown'),
  account: z.object({ name: z.string().max(120).nullable().catch(null), plan: z.string().max(20).nullable().catch(null) }).nullable().catch(null),
  selectedMode: z.string().max(80).nullable().catch(null),
  composerReady: z.boolean().catch(false),
  generating: z.boolean().catch(false),
  turnCount: z.number().int().min(0).max(100_000).catch(0),
  errors: z.array(z.object({ text: z.string().max(500), quota: z.boolean().catch(false), signedOut: z.boolean().catch(false) })).max(5).catch([]),
  localized: z.boolean().catch(false),
  // The commands the page's script runs (absent from pages older than 2.3.4).
  running: z.array(z.string().max(64)).max(20).optional().catch(undefined),
});
type Snapshot = z.infer<typeof snapshotSchema>;

const modeSchema = z.object({
  id: z.string().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/),
  title: z.string().max(80),
  model: z.string().max(60).nullable(),
  available: z.boolean(),
  selected: z.boolean(),
  reason: z.string().max(40).nullable(),
  note: z.string().max(120).nullable().catch(null).default(null),
  levels: z.array(z.string().min(1).max(20)).max(8).nullable().catch(null).default(null),
});
const FINGERPRINT = z.string().regex(/^[0-9a-f]{14}$/);
const HOSTNAME = z.string().trim().toLowerCase().max(253).regex(/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/);
const HTTPS_URL = z.string().max(600).url().refine(url => url.startsWith('https://'));
const levelSchema = z.object({ label: z.string().min(1).max(20), selected: z.boolean().catch(false), available: z.boolean().catch(true) });
const settingsSchema = z.object({
  connectorName: z.string().trim().min(1).max(80).nullable().catch(null),
  defaultModeId: z.string().max(80).regex(/^[A-Za-z0-9_-]+$/).nullable().catch(null),
  defaultThinkingLevel: z.string().max(20).nullable().catch(null),
  // A Cloudflare quick tunnel for Gemini beside the OpenAI one (connection.ts), so ChatGPT keeps its tunnel.
  httpsTunnel: z.boolean().catch(false),
  givenUrlHash: FINGERPRINT.nullable().catch(null),
  // The address Gemini's list showed exactly once under the connector's name after "Add it in Gemini for me".
  verifiedUrlHash: FINGERPRINT.nullable().catch(null),
  // The Plugins connector's address Gemini has (fingerprint), once it was added there.
  givenPluginsUrlHash: FINGERPRINT.nullable().catch(null),
  namedTunnelHost: HOSTNAME.nullable().catch(null),
  // Full access: the page presses Gemini's "Always allow" on this app's tool approvals by itself.
  fullAccess: z.boolean().catch(false),
  // Gemini works in its own quiet Edge window (gemini-browser.ts), on by default where there is one.
  quietBrowser: z.boolean().catch(process.platform === 'win32'),
});
export type GeminiSettings = z.infer<typeof settingsSchema>;

const pages = new Map<number, { snapshot: Snapshot; seenAt: number }>();
let commands: Command[] = [];
let catalog: { modes: GeminiMode[]; thinkingLevels: GeminiThinkingLevel[]; observedAt: number } | null = null;
/** The last failed read of Gemini's model picker; cleared by a successful read. */
let modesFailure: { error: string; at: number } | null = null;
const NO_SETTINGS: GeminiSettings = { connectorName: null, defaultModeId: null, defaultThinkingLevel: null, httpsTunnel: false, givenUrlHash: null, verifiedUrlHash: null, givenPluginsUrlHash: null, namedTunnelHost: null, fullAccess: false, quietBrowser: process.platform === 'win32' };
let settings: GeminiSettings = { ...NO_SETTINGS };
let changed = (): void => {};
/** Opens the custom apps page in the default browser (ipc.ts: Electron's shell.openExternal). */
let openCustomApps = (): unknown => undefined;
/** Asks the Core address from outside, through the tunnel (ipc.ts); true when this app's MCP server answered. */
let probeAddress = (_url: string): unknown => false;
/** Gemini's own quiet Edge window (ipc.ts → gemini-browser.ts); null where there is none. */
let quietBrowser: { start(): unknown; show(): unknown; hide(): unknown } | null = null;
/** When the quiet window was last started and last shown to sign in, so neither repeats every sweep. */
let quietStartedAt = -Infinity;
let quietShownAt = -Infinity;
/** Shown to sign in and not signed in since: the first signed-in report sends it behind again. */
let quietAwaitingSignIn = false;
export const QUIET_START_EVERY_MS = 90_000;
export const QUIET_SHOW_EVERY_MS = 10 * 60_000;
let sweepTimer: ReturnType<typeof setInterval> | null = null;

export function configureGemini(options: { changed: () => void; openCustomApps?: () => unknown; probeAddress?: (url: string) => unknown; quietBrowser?: { start(): unknown; show(): unknown; hide(): unknown } }): void {
  changed = () => { persistInflightWhenChanged(); options.changed(); };
  if (options.quietBrowser) quietBrowser = options.quietBrowser;
  if (options.openCustomApps) openCustomApps = options.openCustomApps;
  if (options.probeAddress) probeAddress = options.probeAddress;
  if (!sweepTimer) { sweepTimer = setInterval(() => { if (sweep()) changed(); followGeminiAddress(followedUrl); followGeminiPluginsAddress(followedPluginsUrl); }, 10_000); sweepTimer.unref?.(); }
}

export async function restoreGemini(): Promise<void> {
  const saved = z.object({
    settings: settingsSchema.catch(settings),
    catalog: z.object({ modes: z.array(modeSchema).max(20), thinkingLevels: z.array(levelSchema).max(8), observedAt: z.number().positive() }).nullable().catch(null),
    inflight: z.array(z.unknown()).max(MAX_COMMANDS).catch([]).optional(),
  }).safeParse(await readDurable('gemini'));
  if (!saved.success) return;
  settings = saved.data.settings;
  catalog = saved.data.catalog;
  // A send on its way when the app quit is followed again: its page (still open) reports it as running.
  const now = Date.now();
  for (const raw of saved.data.inflight ?? []) {
    const parsed = restoredSchema.safeParse(raw);
    if (!parsed.success || now - parsed.data.createdAt > RESTORE_MAX_AGE_MS || commands.some(c => c.id === parsed.data.id)) continue;
    commands.push({
      error: null, answerChars: null, url: null, app: 'core', outcome: null, ...parsed.data,
      kind: 'send', updatedAt: now, approval: null, thoughts: [],
    } as Command);
    logInfo(`gemini: send ${parsed.data.id.slice(0, 8)} restored after a restart (${parsed.data.stage})`);
  }
}

/** Sends not settled yet, without their files: a restart or an update keeps following them (2026-12-13). */
const inflight = (): Command[] => commands.filter(c => c.kind === 'send' && !settled(c) && !c.files?.length);
let inflightKey = '';
function persist(): void {
  writeDurableSoon('gemini', { settings, catalog, inflight: inflight().map(({ files: _files, shown: _shown, approvalChoice: _choice, ...rest }) => rest) });
}
function persistInflightWhenChanged(): void {
  const key = JSON.stringify(inflight().map(c => [c.id, c.stage, c.tab, c.conversationId, c.sessionId, c.watch ?? false]));
  if (key !== inflightKey) { inflightKey = key; persist(); }
}
/** The longest a restored send may have been on its way; older ones were long given up. */
const RESTORE_MAX_AGE_MS = 40 * 60_000;
const restoredSchema = z.object({
  id: z.string().uuid(), kind: z.literal('send'), stage: z.enum(['queued', 'claimed', 'sending', 'sent']),
  prompt: z.string().max(MAX_PROMPT).nullable(), modeId: z.string().max(80).nullable(), thinkingLevel: z.string().max(20).nullable(),
  connector: z.string().max(80).nullable(), conversationId: z.string().max(80).nullable(), tab: z.number().int().nonnegative().nullable(),
  navigations: z.number().int().nonnegative(), createdAt: z.number().positive(), updatedAt: z.number().positive(), sentAt: z.number().positive().nullable(),
  sessionId: z.string().max(200).nullable(), recoveryOf: z.string().uuid().optional(), recoveries: z.number().int().nonnegative().optional(),
  watch: z.boolean().optional(), reload: z.boolean().optional(), preferTab: z.number().int().nonnegative().optional(), openPage: z.boolean(),
}).passthrough();

function livePages(now = Date.now()): Array<[number, Snapshot]> {
  const live: Array<[number, Snapshot]> = [];
  for (const [tab, page] of pages) {
    if (now - page.seenAt <= PAGE_LIVE_MS) live.push([tab, page.snapshot]);
    else pages.delete(tab);
  }
  return live;
}

function finish(command: Command, stage: Stage, error: string | null = null): void {
  command.stage = stage;
  delete command.files;
  command.error = error;
  command.updatedAt = Date.now();
  if (command.kind === 'inspect-modes' && stage === 'failed' && !NOT_A_READ_FAILURE.includes(error ?? '')) {
    modesFailure = { error: error ?? 'failed', at: command.updatedAt };
  }
  if (stage === 'failed' || stage === 'unknown') logWarn(`gemini: ${command.kind} ${command.id.slice(0, 8)} ${stage}${error ? ` (${error})` : ''}`);
  else logInfo(`gemini: ${command.kind} ${command.id.slice(0, 8)} ${stage}`);
}

/** Expire work nobody can take or that went silent. Returns true when anything changed. */
export function sweep(now = Date.now()): boolean {
  let any = false;
  const live = livePages(now);
  const pagesLive = live.length > 0;
  if (!pagesLive && commands.some(c => c.stage === 'queued' && c.kind !== 'stop' && c.openPage)) startQuietBrowser(now);
  const signedOutOnly = pagesLive && live.every(([, page]) => page.signIn === 'signed-out');
  for (const command of commands) {
    const age = now - command.updatedAt;
    // A sent reply whose tab went silent (closed mid-answer, live 2026-11-28) waited out its 35 minutes
    // unseen: a page showing that chat follows it instead (one is opened), never sending it again.
    if (command.kind === 'send' && command.stage === 'sent' && command.conversationId && age > TAB_GONE_MS &&
        !live.some(([tab]) => tab === command.tab)) {
      logInfo(`gemini: send ${command.id.slice(0, 8)} lost its tab; following its reply in another page`);
      Object.assign(command, { stage: 'queued', watch: true, reload: false, preferTab: undefined, tab: null, openPage: true, updatedAt: now });
      any = true;
    } else if (command.stage === 'queued' && command.kind === 'send' && command.conversationId &&
        live.some(([, page]) => page.conversationId === command.conversationId && page.generating)) {
      command.updatedAt = now;
    } else if (command.stage === 'queued' && age > QUEUE_MS) {
      finish(command, 'failed', !pagesLive ? 'gemini-page-not-connected' : signedOutOnly ? 'signed-out' : 'no-ready-gemini-page'); any = true;
    } else if (command.stage === 'claimed' && age > CLAIM_MS) {
      finish(command, 'failed', 'page-did-not-respond'); any = true;
    } else if (command.stage === 'sending' && age > SENDING_MS) {
      // The page was allowed to press Send and then went silent: it may or may not have been sent.
      finish(command, 'unknown', 'send-outcome-not-observed'); any = true;
    } else if (command.stage === 'sent' && age > ANSWER_MS) {
      finish(command, 'unknown', 'answer-not-observed'); any = true;
    }
  }
  if (commands.length > MAX_COMMANDS) {
    const open = commands.filter(c => !settled(c));
    const done = commands.filter(settled).slice(-(MAX_COMMANDS - Math.min(open.length, MAX_COMMANDS)));
    commands = [...done, ...open].sort((a, b) => a.createdAt - b.createdAt);
    any = true;
  }
  return any;
}

const settled = (c: Command): boolean => ['completed', 'failed', 'cancelled', 'unknown'].includes(c.stage);

/** Tabs running a command (Stop aside): one command per page, so they take no other work until it ends. */
function busyTabs(): Set<number> {
  return new Set(commands.filter(c => c.tab !== null && c.kind !== 'stop' && ['claimed', 'sending', 'sent'].includes(c.stage)).map(c => c.tab!));
}

/**
 * Whether this page should take the command. A page only defers to another that could really take
 * it: one busy with another command cannot, and a page deferring to it waited for nothing (a new chat
 * failed "no-ready-gemini-page" while the chat tab waited on a tool approval, seen live 2026-11-25).
 */
function eligible(command: Command, tab: number, page: Snapshot, live: Array<[number, Snapshot]>, busy: Set<number>): boolean {
  if (page.signIn !== 'signed-in') return false;
  // A recovery or a lost send goes back to its own tab while that tab reports.
  if (command.preferTab !== undefined && command.preferTab !== tab && live.some(([other]) => other === command.preferTab)) return false;
  const free = live.filter(([other]) => !busy.has(other));
  if (command.kind === 'stop') return page.conversationId === command.conversationId;
  // Following a reply needs a page already showing that chat, even mid-answer: another tab (maybe the
  // person's own chat) is never moved for it; geminiPagesToOpen opens one.
  if (command.kind === 'send' && command.watch) return page.conversationId === command.conversationId;
  // Filling the custom app form needs no composer: any idle page can open the custom apps page.
  if (command.kind === 'fill-app') return !page.generating;
  if (!page.composerReady) {
    // A page without a composer (custom apps, settings) opens a chat page for a send, when no page with
    // one can take it: otherwise a send waited for a page that never came (seen live 2026-11-24 after
    // "Add it in Gemini for me" left only the custom apps page open).
    return command.kind === 'send' && !page.generating &&
      !free.some(([other, p]) => other !== tab && p.signIn === 'signed-in' && p.composerReady && !p.generating);
  }
  if (command.kind === 'inspect-modes') return !page.generating;
  if (page.generating) return false;
  if (command.conversationId) {
    // Prefer the tab already showing that conversation; navigate another only when none does.
    if (page.conversationId === command.conversationId) return true;
    return !live.some(([other, p]) => other !== tab && p.conversationId === command.conversationId);
  }
  // A new chat prefers an empty chat page, but any idle page can navigate to /app. Only a page that
  // could take it counts: custom apps pages also have no conversation, and a chat page deferring to
  // them while they deferred to it failed every send (no-ready-gemini-page, seen live 2026-11-25).
  return page.conversationId === null || !free.some(([other, p]) => other !== tab && p.conversationId === null && p.composerReady && p.signIn === 'signed-in' && !p.generating);
}

function wire(command: Command): Record<string, unknown> {
  return {
    id: command.id, kind: command.kind, prompt: command.prompt, modeId: command.modeId,
    thinkingLevel: command.thinkingLevel, connector: command.connector, conversationId: command.conversationId,
    ...(command.kind === 'fill-app' ? { url: command.url } : {}),
    ...(command.kind === 'send' && command.files?.length ? { files: command.files } : {}),
    ...(command.reload ? { reload: true } : {}),
    ...(command.watch ? { watch: true } : {}),
    // Only this app's own approvals, never another app's Gemini asks about.
    ...(command.kind === 'send' && settings.fullAccess ? { alwaysAllow: command.connector ?? defaultConnector() ?? GEMINI_CORE_NAME } : {}),
  };
}

/** When the app last reloaded a page to read a model whose usage limit should have reset. */
let limitReloadAt = -Infinity;
/**
 * A model greyed out for a usage limit whose named reset has passed: Gemini's page keeps showing
 * the limit until it reloads (live 2026-12-14: still greyed out 50 min after "Limit resets 12:22 AM").
 */
function limitPassed(now: number): boolean {
  return !!catalog?.modes.some(mode => !mode.available && !!mode.note && /\blimit\b|quota/i.test(mode.note) &&
    (geminiLimitResetAt(mode.note, catalog!.observedAt) ?? Infinity) <= now);
}

/** An idle signed-in page reads the models by itself when none are saved or they are stale: one read at a time, none during backoff. */
function modesWanted(page: Snapshot, now: number): boolean {
  if (page.signIn !== 'signed-in' || !page.composerReady || page.generating) return false;
  // A reset that passed is read at once on a reloaded page, at most every 15 min if Gemini still shows the limit.
  if (limitPassed(now) && now - limitReloadAt >= MODES_LIMITED_STALE_MS && !commands.some(c => !settled(c))) return true;
  // A list saved before levels were read per model (2.2.17 and older) is read again; a newer one that
  // missed one model's levels waits for the usual 24 h, so a model that will not switch is not retried on every report.
  const levelsKnown = catalog?.modes.some(mode => Array.isArray(mode.levels));
  // A model greyed out for a while (its usage limit) is looked at again sooner, so it comes back when Gemini's does.
  const staleAfter = catalog?.modes.some(mode => mode.note) ? MODES_LIMITED_STALE_MS : MODES_STALE_MS;
  if (catalog && levelsKnown && now - catalog.observedAt < staleAfter) return false;
  if (modesFailure && now - modesFailure.at < MODES_BACKOFF_MS) return false;
  // Not while other work waits or runs: the read switches models, and a send meanwhile failed (seen live 2026-11-25).
  return !commands.some(c => !settled(c));
}

/** A Gemini page's report. Returns the commands this exact tab should run now. */
export function observeGeminiPage(body: unknown, now = Date.now()): { ok: boolean; commands: Array<Record<string, unknown>>; stop?: string[] } {
  const parsed = z.object({ tab: z.number().int().nonnegative(), snapshot: z.unknown() }).safeParse(body);
  if (!parsed.success) return { ok: false, commands: [] };
  const snapshot = snapshotSchema.parse(parsed.data.snapshot ?? {});
  const { tab } = parsed.data;
  // The quiet window signed out of Google: shown once in a while for the person to sign in there.
  if (snapshot.signIn === 'signed-out' && geminiUsesQuietBrowser() && now - quietShownAt >= QUIET_SHOW_EVERY_MS) {
    quietShownAt = now;
    quietAwaitingSignIn = true;
    try { void Promise.resolve(quietBrowser!.show()).catch(() => undefined); } catch { /* shown again later */ }
  } else if (snapshot.signIn === 'signed-in' && quietAwaitingSignIn && geminiUsesQuietBrowser()) {
    quietAwaitingSignIn = false;
    try { void Promise.resolve(quietBrowser!.hide()).catch(() => undefined); } catch { /* it stays where the person left it */ }
  }
  const before = JSON.stringify(pages.get(tab)?.snapshot ?? null);
  pages.set(tab, { snapshot, seenAt: now });
  // A sent reply this page no longer runs (its tab or the extension reloaded): never sent again, but
  // handed back to follow the reply, which a lost send left to run out its 35 minutes unseen.
  // Sends this tab still runs that the app gave to another page: the tab stops following them.
  const stop = (snapshot.running ?? []).filter(id => commands.some(c => c.id === id && c.kind === 'send' && c.tab !== tab));
  for (const command of commands) {
    // A claimed command its page still runs is not silent: adding an app can take minutes when Gemini is slow.
    if (command.stage === 'claimed' && command.tab === tab && snapshot.running?.includes(command.id)) command.updatedAt = now;
    if (command.kind !== 'send' || command.stage !== 'sent' || command.tab !== tab || !snapshot.running) continue;
    if (snapshot.running.includes(command.id) || now - (command.sentAt ?? now) < LOST_SEND_GRACE_MS) continue;
    logInfo(`gemini: send ${command.id.slice(0, 8)} lost its page script; following its reply again`);
    Object.assign(command, { stage: 'queued', watch: true, reload: false, preferTab: tab, tab: null, updatedAt: now });
  }
  if (modesWanted(snapshot, now)) {
    const reload = limitPassed(now);
    if (reload) limitReloadAt = now;
    logInfo(`gemini: reading Gemini's models (${reload ? 'a usage limit should have reset; reloading the page first' : catalog ? 'saved list is stale' : 'no saved list'})`);
    newCommand('inspect-modes', { openPage: false, ...(reload ? { reload: true } : {}) }, now);
  }
  const live = livePages(now);
  const handed: Array<Record<string, unknown>> = [];
  // One command per page at a time, Stop aside: a model read handed to a page that was sending
  // switched the model under the send, and both failed (seen live 2026-11-25).
  const taken = busyTabs();
  for (const command of commands) {
    // A claimed command goes back only to its own tab (after that tab navigated for it).
    if (command.stage === 'claimed' && command.tab === tab) { handed.push(wire(command)); continue; }
    if (command.stage !== 'queued' || !eligible(command, tab, snapshot, live, taken)) continue;
    // A send waits while Gemini's apps are being added again at a new address: one sent meanwhile
    // reached Gemini as the Plugins app was deleted and re-added, and its answer never came (live 2026-11-28).
    if (command.kind === 'send' && !command.watch && readdPending(now)) { command.updatedAt = now; continue; }
    if (taken.has(tab) && command.kind !== 'stop') continue;
    command.stage = 'claimed'; command.tab = tab; command.updatedAt = now;
    handed.push(wire(command));
    if (command.kind !== 'stop') taken.add(tab);
  }
  if (handed.length || before !== JSON.stringify(snapshot)) changed();
  return { ok: true, commands: handed, ...(stop.length ? { stop } : {}) };
}

const tabSchema = z.object({
  tab: z.number().int().nonnegative(), event: z.enum(['discarded', 'frozen', 'focus']),
  discarded: z.boolean(), frozen: z.boolean(), active: z.boolean(), resident: z.boolean().nullable(),
  windowFocused: z.boolean(), windowState: z.string().max(20),
});

/**
 * The browser's own word on a Gemini tab (extension background.js): discarded, frozen, or what
 * focusing it did. Logged, so a stall can be told apart from a tab the browser unloaded. A tab
 * discarded mid-answer has lost its page: its send is followed in another page at once.
 */
export function noteGeminiTab(body: unknown, now = Date.now()): { ok: boolean } {
  const parsed = tabSchema.safeParse(body);
  if (!parsed.success) return { ok: false };
  const t = parsed.data;
  const send = commands.find(c => c.kind === 'send' && c.tab === t.tab && ['claimed', 'sending', 'sent'].includes(c.stage));
  logInfo(`gemini: tab ${t.tab} ${t.event}: discarded=${t.discarded} frozen=${t.frozen} active=${t.active} resident=${t.resident ?? 'unknown'} ` +
    `window=${t.windowState || '?'}${t.windowFocused ? ',focused' : ''}${send ? ` (send ${send.id.slice(0, 8)} ${send.stage})` : ''}`);
  if (t.discarded && send?.stage === 'sent' && send.conversationId) {
    pages.delete(t.tab);
    Object.assign(send, { stage: 'queued', watch: true, reload: false, preferTab: undefined, tab: null, openPage: true, updatedAt: now });
    changed();
  }
  return { ok: true };
}

const resultSchema = z.object({
  id: z.string().uuid(),
  tab: z.number().int().nonnegative(),
  stage: z.enum(['navigating', 'sending', 'sent', 'approval', 'thinking', 'completed', 'failed']),
  approval: z.string().max(300).optional(),
  thinking: z.string().max(300).optional(),
  // Why a step failed, for the log only ("mode picker", "mode missing", …).
  detail: z.string().max(1500).optional(),
  conversationId: z.string().regex(GEMINI_NATIVE_ID).nullable().optional(),
  turnId: z.string().max(80).nullable().optional(),
  answer: z.string().max(512_000).optional(),
  answerHtml: z.string().max(512_000).optional(),
  error: z.string().max(600).optional(),
  quota: z.boolean().optional(),
  signedOut: z.boolean().optional(),
  connector: z.string().max(80).optional(),
  modes: z.array(z.unknown()).max(20).optional(),
  thinkingLevels: z.array(z.unknown()).max(8).optional(),
  outcome: z.enum(['filled', 'connected', 'current', 'old']).optional(),
  watch: z.boolean().optional(),
  existingUrl: z.string().max(600).optional(),
  verified: z.boolean().optional(),
});

/** A page's progress on a command it was handed. Only the tab holding the command may report it. */
export async function completeGeminiCommand(body: unknown, now = Date.now()): Promise<{ ok: boolean; authorized?: boolean; choice?: GeminiApprovalChoice }> {
  const parsed = resultSchema.safeParse(body);
  if (!parsed.success) return { ok: false };
  const result = parsed.data;
  const command = commands.find(c => c.id === result.id);
  if (!command || command.tab !== result.tab || settled(command)) return { ok: false };
  command.updatedAt = now;
  if (result.stage === 'navigating') {
    if (command.stage !== 'claimed') return { ok: false };
    command.navigations += 1;
    if (command.navigations > MAX_NAVIGATIONS) finish(command, 'failed', 'navigation-loop');
    changed();
    return { ok: true };
  }
  if (result.stage === 'sending') {
    if (command.stage !== 'claimed') { changed(); return { ok: true, authorized: false }; }
    command.stage = 'sending';
    changed();
    return { ok: true, authorized: true };
  }
  if (result.stage === 'sent') {
    // A watch types nothing, so it needs no go-ahead to send: from claimed straight to following the reply.
    if (command.stage !== 'sending' && !(result.watch && command.stage === 'claimed')) return { ok: false };
    if (result.watch) command.watch = true;
    command.stage = 'sent'; command.sentAt = now;
    // Gemini has them; a recovery or a followed reply never attaches them again. The chat shows them (recordTurn).
    // shortcut: kept in memory only, so a restart mid-reply records the message without them; persist them if that matters.
    if (command.files?.length && !command.shown) command.shown = command.files;
    delete command.files;
    command.conversationId = result.conversationId ?? command.conversationId;
    changed();
    return { ok: true };
  }
  if (result.stage === 'approval') {
    // An empty one: the person answered it in Gemini.
    if (command.stage !== 'sent' || result.approval === undefined) return { ok: false };
    // The page repeats a waiting card every few seconds: its reply carries the person's answer from the app.
    const approval = result.approval || null;
    if (approval !== (command.approval ?? null)) { command.approval = approval; command.approvalChoice = null; changed(); }
    const choice = approval && command.approvalChoice?.ask === approval ? command.approvalChoice.choice : undefined;
    if (choice) command.approvalChoice = null;
    return { ok: true, ...(choice ? { choice } : {}) };
  }
  if (result.stage === 'thinking') {
    if (command.stage !== 'sent') return { ok: false };
    // Without a headline it only says the page is still working: updatedAt above keeps the send alive.
    if (!result.thinking) return { ok: true };
    const thoughts = command.thoughts ??= [];
    if (thoughts.at(-1) !== result.thinking) {
      thoughts.push(result.thinking);
      if (thoughts.length > MAX_THOUGHTS) thoughts.shift();
      changed();
    }
    return { ok: true };
  }
  if (result.stage === 'failed') {
    // A failure after Gemini accepted the prompt keeps that fact: it was sent, the answer failed.
    const error = result.error ?? 'failed';
    if (result.detail) logWarn(`gemini: ${command.kind} ${command.id.slice(0, 8)} ${error}: ${result.detail}`);
    const wasSent = command.stage === 'sent';
    // Gemini started writing in that tab after it took the send: nothing was typed, so it waits for a
    // free page again (the chat's own tab once Gemini is done) instead of failing "busy".
    if (command.kind === 'send' && command.stage === 'claimed' && error === 'busy') {
      Object.assign(command, { stage: 'queued', preferTab: command.tab ?? undefined, tab: null, updatedAt: now });
      changed();
      return { ok: true };
    }
    finish(command, 'failed', wasSent ? `sent; ${error}` : error);
    // The saved list said the model was there: read it again, so the picker shows what Gemini now says.
    if (command.kind === 'send' && (error === 'mode-unavailable' || error.startsWith('usage-limit'))) requestGeminiModes({ openPage: false });
    const conversationId = result.conversationId ?? command.conversationId;
    if (command.kind === 'send' && wasSent && conversationId) {
      command.conversationId = conversationId;
      // The chat keeps a sentence, with Gemini's own words (they say when the limit resets).
      const recorded = error.startsWith('usage-limit: ') ? `${GEMINI_ERRORS['usage-limit']} Gemini says: "${error.slice(13)}"` : error;
      await recordTurn(command, conversationId, result.turnId ?? null, null, recorded);
      // A reply stuck with nothing written (Gemini could not reach an app, live 2026-11-28) stays
      // stuck until its tab reloads: the app reloads it and asks Gemini to continue, a few times.
      const recoveries = command.recoveries ?? 0;
      if (error === 'stalled' && recoveries < MAX_RECOVERIES) {
        newCommand('send', { prompt: RECOVERY_PROMPT, conversationId, modeId: command.modeId, thinkingLevel: command.thinkingLevel,
          connector: command.connector, recoveryOf: command.id, recoveries: recoveries + 1, reload: true, ...(command.tab !== null ? { preferTab: command.tab } : {}) }, now);
        logInfo(`gemini: send ${command.id.slice(0, 8)} got stuck; reloading its tab and continuing (${recoveries + 1} of ${MAX_RECOVERIES})`);
      }
    }
    changed();
    return { ok: true };
  }
  // completed
  if (command.kind === 'inspect-modes') {
    const modes = z.array(modeSchema).safeParse(result.modes ?? []);
    const levels = z.array(levelSchema).safeParse(result.thinkingLevels ?? []);
    if (!modes.success || !modes.data.length || !levels.success) { finish(command, 'failed', 'mode-list-invalid'); changed(); return { ok: true }; }
    // A greyed-out model may show a note instead of its name: keep the name read while it was offered.
    const named = (mode: GeminiMode) => mode.model ?? catalog?.modes.find(old => old.id === mode.id && old.available)?.model ?? null;
    catalog = { modes: modes.data.map(mode => ({ ...mode, model: named(mode) })), thinkingLevels: levels.data, observedAt: now };
    modesFailure = null;
    persist();
    finish(command, 'completed');
    changed();
    return { ok: true };
  }
  if (command.kind === 'fill-app') {
    if (!result.outcome) { finish(command, 'failed', 'custom-apps-layout-unknown'); changed(); return { ok: true }; }
    command.outcome = result.outcome;
    // Remember which address Gemini has (read on its page) or was given (filled in), never the address itself.
    const given = result.outcome === 'filled' || result.outcome === 'connected' ? command.url : HTTPS_URL.safeParse(result.existingUrl).data;
    if (command.app === 'plugins') {
      // The Plugins app has its own address; Core's given and verified addresses stay as they are.
      if (given) settings.givenPluginsUrlHash = geminiUrlFingerprint(given);
      persist();
      finish(command, 'completed');
      changed();
      return { ok: true };
    }
    if (given) settings.givenUrlHash = geminiUrlFingerprint(given);
    // Verified: the page saw exactly one app with the name afterwards, holding this command's address.
    settings.verifiedUrlHash = result.verified && command.url && given === command.url ? geminiUrlFingerprint(command.url) : null;
    persist();
    finish(command, 'completed');
    changed();
    return { ok: true };
  }
  if (command.kind === 'send') {
    if (command.stage !== 'sent') return { ok: false };
    const conversationId = result.conversationId ?? command.conversationId;
    if (!conversationId) { finish(command, 'unknown', 'conversation-id-not-observed'); changed(); return { ok: true }; }
    command.conversationId = conversationId;
    command.answerChars = (result.answer ?? '').length;
    await recordTurn(command, conversationId, result.turnId ?? null, result.answer ?? '', null, result.answerHtml);
    finish(command, 'completed');
    // Gemini ran out of tool calls for this reply: the app says "continue" for the person, a few times in a row.
    const recoveries = command.recoveries ?? 0;
    if (geminiAskedToContinue(result.answer ?? '') && recoveries < MAX_RECOVERIES) {
      newCommand('send', { prompt: CONTINUE_PROMPT, conversationId, modeId: command.modeId, thinkingLevel: command.thinkingLevel,
        connector: command.connector, recoveryOf: command.id, recoveries: recoveries + 1, ...(command.tab !== null ? { preferTab: command.tab } : {}) }, now);
      logInfo(`gemini: send ${command.id.slice(0, 8)} stopped at Gemini's tool-call limit; continuing (${recoveries + 1} of ${MAX_RECOVERIES})`);
    }
    changed();
    return { ok: true };
  }
  finish(command, 'completed');
  changed();
  return { ok: true };
}

async function recordTurn(command: Command, nativeId: string, turnId: string | null, answer: string | null, error: string | null, html?: string): Promise<void> {
  const key = geminiConversationKey(nativeId);
  if (!key) return;
  const turn = turnId ?? `cos-${command.id}`;
  const sentAt = command.sentAt ?? command.createdAt;
  const model = modeLabel(command.modeId);
  const observations: ChatObservation[] = [
    { kind: 'turn_start', time: sentAt, turnId: turn },
    { kind: 'user_message', time: sentAt, messageId: `${turn}:user`, turnId: turn, text: command.prompt ?? '', authoredNow: true, ...(model ? { model } : {}) },
  ];
  const now = Date.now();
  if (answer !== null) {
    observations.push({ kind: 'assistant_message', time: now, messageId: `${turn}:answer`, turnId: turn, text: answer, final: true, state: 'final',
      ...(html ? { renderedHtml: html } : {}), ...(model ? { resolvedModel: model } : {}) });
  }
  if (error) observations.push({ kind: 'chat_error', time: now, turnId: turn, text: error, recoverable: false });
  observations.push({ kind: 'turn_end', time: now, turnId: turn, outcome: error ? 'failed' : 'completed' });
  try {
    const recorded = await recordChatObservations(key, observations);
    command.sessionId = recorded.sessionId;
    const shown = command.shown;
    delete command.shown;
    if (shown?.length && recorded.sessionId) await recordSentFiles(recorded.sessionId, `${turn}:user`, shown);
  } catch (cause) {
    logWarn(`gemini: could not record turn ${turn}: ${(cause as Error).message}`);
  }
}

/** The chat shows a sent message's images (as the composer does, webp) and names its other files. */
async function recordSentFiles(sessionId: string, messageId: string, files: GeminiFile[]): Promise<void> {
  const stored = (await readEvents(sessionId, { kinds: ['user_message'] }))
    .findLast(event => event.kind === 'user_message' && event.messageId === messageId);
  if (stored?.kind !== 'user_message') return;
  const assets: AssetRef[] = [];
  const attachments: InputAttachment[] = [];
  for (const [index, file] of files.entries()) {
    const data = Buffer.from(file.base64, 'base64');
    if (/^image\/(png|jpeg|webp|gif)$/.test(file.mimeType)) {
      try {
        const webp = await sharp(data, { limitInputPixels: 36_000_000 }).rotate()
          .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true }).webp().toBuffer();
        assets.push(await writeAsset(sessionId, webp, 'image/webp'));
        continue;
      } catch { /* an image sharp cannot read is named like any other file */ }
    }
    attachments.push({ id: `${messageId}:${index}`, name: file.name, size: data.length, mimeType: file.mimeType });
  }
  const { seq: _seq, ...event } = stored;
  await upsertMessageEvent(sessionId, { ...event, ...(assets.length ? { assets } : {}), ...(attachments.length ? { attachments } : {}) });
  notifyChanged(sessionId);
}

function modeLabel(modeId: string | null): string | null {
  if (!modeId) return null;
  const mode = catalog?.modes.find(m => m.id === modeId);
  return mode ? (mode.model ?? mode.title) : null;
}

export interface GeminiSendRequest {
  prompt: string;
  modeId?: string | null;
  thinkingLevel?: string | null;
  /** Continue this recorded conversation (`gemini:<id>` key or native id); omit for a new chat. */
  conversation?: string | null;
  /** @-mention this connected app (defaults to the configured connector name; null for none). */
  connector?: string | null;
  /** Files Gemini's page attaches to the message (ipc.ts reads them from the composer's attachments). */
  files?: GeminiFile[];
}

const base64Chars = (bytes: number) => Math.ceil(bytes / 3) * 4;
const sendSchema = z.object({
  prompt: z.string().trim().max(MAX_PROMPT),
  files: z.array(z.object({
    name: z.string().min(1).max(255),
    mimeType: z.string().max(120).regex(/^[\w.+-]+\/[\w.+-]+$/),
    base64: z.string().min(4).max(base64Chars(GEMINI_MAX_FILE_BYTES)).regex(/^[A-Za-z0-9+/]+={0,2}$/),
  }).strict()).max(GEMINI_MAX_FILES).optional(),
  modeId: z.string().max(80).regex(/^[A-Za-z0-9_-]+$/).nullable().optional(),
  thinkingLevel: z.string().max(20).nullable().optional(),
  conversation: z.string().max(80).nullable().optional(),
  connector: z.string().trim().max(80).nullable().optional(),
}).refine(request => request.prompt.length > 0 || !!request.files?.length)
  .refine(request => (request.files ?? []).reduce((sum, file) => sum + file.base64.length, 0) <= base64Chars(GEMINI_MAX_TOTAL_BYTES));

/** The app's name in Gemini when none is set (the name "Add it in Gemini for me" looks for). */
export const GEMINI_CORE_NAME = 'Gem Web Code Core';
/** Gemini names a custom app after the server's own name: chat-on-steroids-plugins (surfaces.ts). */
export const GEMINI_PLUGINS_NAME = 'Chat On Steroids Plugins';

/**
 * The app a send @-mentions by default: the set name, else the Core once it was added in Gemini.
 * Without a mention Gemini answers without the app's tools, so an app chat could not see any folder.
 */
function defaultConnector(): string | null {
  return settings.connectorName ?? (settings.givenUrlHash ? GEMINI_CORE_NAME : null);
}

/**
 * The thinking level a send asks for with this model: none when the model offers none (Auto) or
 * not the asked one, so Gemini keeps its own; the asked one when the model's levels are not known.
 */
function levelFor(mode: GeminiMode | null, level: string | null): string | null {
  if (!level || !mode || !Array.isArray(mode.levels)) return level;
  return mode.levels.find(offered => offered.toLowerCase() === level.toLowerCase()) ?? null;
}

/** Queue one prompt. Refuses a mode the account showed as unavailable instead of trying it. */
export function queueGeminiSend(input: GeminiSendRequest): { ok: true; id: string } | { ok: false; error: string } {
  const parsed = sendSchema.safeParse(input);
  if (!parsed.success) return { ok: false, error: 'invalid-request' };
  const request = parsed.data;
  const modeId = request.modeId === undefined ? settings.defaultModeId : request.modeId;
  const mode = modeId ? catalog?.modes.find(m => m.id === modeId) : null;
  if (modeId && mode && !mode.available) return { ok: false, error: mode.reason ?? 'mode-unavailable' };
  let conversationId: string | null = null;
  if (request.conversation) {
    const raw = request.conversation.startsWith('gemini:') ? request.conversation.slice(7) : request.conversation;
    if (!GEMINI_NATIVE_ID.test(raw)) return { ok: false, error: 'invalid-conversation' };
    conversationId = raw;
  }
  if (conversationId && commands.some(c => c.kind === 'send' && c.conversationId === conversationId && !settled(c))) {
    return { ok: false, error: 'conversation-busy' };
  }
  const wanted = request.thinkingLevel === undefined ? settings.defaultThinkingLevel : request.thinkingLevel;
  const command = newCommand('send', {
    prompt: request.prompt, modeId: modeId ?? null,
    thinkingLevel: levelFor(mode ?? null, wanted ?? null),
    connector: request.connector === undefined ? defaultConnector() : request.connector || null,
    conversationId,
    ...(request.files?.length ? { files: request.files } : {}),
  });
  return { ok: true, id: command.id };
}

/**
 * Ask a signed-in Gemini page to read the mode picker (never changes the selection). With
 * `openPage: false` it waits for a page the person opens instead of opening one.
 */
export function requestGeminiModes(options: { openPage?: boolean } = {}): { ok: true; id: string } {
  const openPage = options.openPage !== false;
  const pending = commands.find(c => c.kind === 'inspect-modes' && !settled(c));
  if (pending) { pending.openPage ||= openPage; return { ok: true, id: pending.id }; }
  return { ok: true, id: newCommand('inspect-modes', { openPage }).id };
}

export function stopGemini(conversation: string): { ok: boolean; error?: string } {
  const raw = conversation.startsWith('gemini:') ? conversation.slice(7) : conversation;
  if (!GEMINI_NATIVE_ID.test(raw)) return { ok: false, error: 'invalid-conversation' };
  newCommand('stop', { conversationId: raw });
  return { ok: true };
}

/**
 * Ask a signed-in Gemini page to add the custom app with this address: it deletes every app already
 * there under the connector's name with an old address (and duplicates), then adds and connects
 * the new one (gemini-content.js).
 */
export function queueGeminiFill(url: unknown, app: GeminiApp = 'core'): { ok: true; id: string } | { ok: false; error: string } {
  const parsed = HTTPS_URL.safeParse(url);
  if (!parsed.success) return { ok: false, error: 'invalid-url' };
  for (const old of commands.filter(c => c.kind === 'fill-app' && c.app === app && !settled(c))) finish(old, 'cancelled');
  const id = newCommand('fill-app', { url: parsed.data, app, connector: app === 'plugins' ? GEMINI_PLUGINS_NAME : settings.connectorName }).id;
  // The default browser opens the custom apps page in front; the page there takes the command.
  // Only that fixed page is opened, never the Core address (it ends in a secret token).
  // With the quiet window, its own copy of the extension opens the page there instead, behind everything.
  if (geminiUsesQuietBrowser()) { if (!livePages().length) startQuietBrowser(Date.now()); }
  else try { void Promise.resolve(openCustomApps()).catch(() => undefined); } catch { /* the extension's own fallback still opens it */ }
  return { ok: true, id };
}

/** Automatic re-adds for one address: the first and the retries after a failed one. */
export const AUTO_FILL_TRIES = 3;
export const AUTO_FILL_RETRY_MS = 2 * 60_000;

type AutoFill = { id: string; urlHash: string; at: number; tries: number };
/** Per connector, the automatic re-add queued last: its command, the fingerprint of the address it was for, and the tries so far. */
const autoFills: Record<GeminiApp, AutoFill | null> = { core: null, plugins: null };
/** Gemini's Core and Plugins addresses as last reported (ipc.ts); the sweep follows them too, so a retry needs no status change. */
let followedUrl: string | null = null;
let followedPluginsUrl: string | null = null;
/** The current address (fingerprint) and since when; Gemini's requests count for it only after that. */
let address: { urlHash: string; since: number } | null = null;
/** The last check that the address answers from outside, through the tunnel. */
let reach: { urlHash: string; ok: boolean; at: number } | null = null;
let probing = false;
export const REACH_OK_MS = 5 * 60_000;
export const REACH_RETRY_MS = 30_000;
/** How long after an address change a send waits for the tunnel to answer from outside. */
export const TUNNEL_WAIT_MS = GEMINI_TUNNEL_WAIT_MS;

/** Asks the address from outside once it was given to Gemini: again every REACH_OK_MS, or REACH_RETRY_MS after a failure. */
function checkReach(url: string, urlHash: string, now: number): void {
  if (probing || !settings.givenUrlHash) return;
  if (reach?.urlHash === urlHash && now - reach.at < (reach.ok ? REACH_OK_MS : REACH_RETRY_MS)) return;
  probing = true;
  let answer: Promise<unknown>;
  try { answer = Promise.resolve(probeAddress(url)); } catch { answer = Promise.resolve(false); }
  void answer.then(ok => ok === true, () => false).then(ok => {
    probing = false;
    if (address?.urlHash !== urlHash) return;
    const was = reach?.ok;
    reach = { urlHash, ok, at: Date.now() };
    if (!ok && was !== false) logWarn('gemini: the Core address did not answer through the tunnel');
    if (was !== ok) changed();
  });
}

/** When a failed or unobserved automatic re-add is tried again, or null when it is not. */
function autoFillRetryAt(fill: AutoFill): number | null {
  const last = commands.find(c => c.id === fill.id);
  // Cancelled means the person stopped it or pressed the button themselves: theirs to redo.
  if (!last || !['failed', 'unknown'].includes(last.stage) || fill.tries >= AUTO_FILL_TRIES) return null;
  return last.updatedAt + AUTO_FILL_RETRY_MS;
}

/**
 * A quick tunnel (trycloudflare) gets a new address at every start, which leaves Gemini's custom
 * app on the old one. Once the app was added before (givenUrlHash) and Gemini's connected Core
 * address differs, add it again for that address: never while a fill is pending; a failed or
 * unobserved re-add is tried again after AUTO_FILL_RETRY_MS, AUTO_FILL_TRIES in all per address
 * (each opens the custom apps page in front). Returns whether it queued.
 */
export function followGeminiAddress(url: string | null, now = Date.now()): boolean {
  followedUrl = url;
  if (!url || !HTTPS_URL.safeParse(url).success) return false;
  const urlHash = geminiUrlFingerprint(url);
  if (address?.urlHash !== urlHash) { address = { urlHash, since: now }; reach = null; changed(); }
  checkReach(url, urlHash, now);
  if (!settings.givenUrlHash) return false;
  if (urlHash === settings.givenUrlHash) return false;
  return autoAdd('core', url, urlHash, now);
}

/**
 * The Plugins connector follows its address like Core, once Gemini has Core (ipc.ts reports a
 * Plugins address only while plugins publish tools). Its first address is added too, so installing
 * a plugin is enough; an app already there with that address is only kept.
 */
export function followGeminiPluginsAddress(url: string | null, now = Date.now()): boolean {
  followedPluginsUrl = url;
  if (!url || !HTTPS_URL.safeParse(url).success || !settings.givenUrlHash) return false;
  const urlHash = geminiUrlFingerprint(url);
  if (urlHash === settings.givenPluginsUrlHash) return false;
  return autoAdd('plugins', url, urlHash, now);
}

/** Whether an app re-add in Gemini runs or is still due (with tries left) for a changed address. */
function readdPending(now = Date.now()): boolean {
  if (commands.some(c => c.kind === 'fill-app' && !settled(c))) return true;
  // A new quick tunnel can take a while to answer from outside: Gemini then cannot reach the apps and
  // its reply sticks (live 2026-11-28). Wait while the check says so, at most TUNNEL_WAIT_MS after a change.
  if (address && now - address.since < TUNNEL_WAIT_MS && reach?.urlHash === address.urlHash && !reach.ok) return true;
  const due = (app: GeminiApp, url: string | null, given: string | null): boolean => {
    if (!url || !settings.givenUrlHash || !HTTPS_URL.safeParse(url).success) return false;
    const urlHash = geminiUrlFingerprint(url);
    if (urlHash === given) return false;
    const last = autoFills[app];
    return last?.urlHash !== urlHash || last.tries < AUTO_FILL_TRIES;
  };
  return due('core', followedUrl, settings.givenUrlHash) || due('plugins', followedPluginsUrl, settings.givenPluginsUrlHash);
}

/** Queues the automatic add of one connector for this address: never while any fill is pending, AUTO_FILL_TRIES per address. */
function autoAdd(app: GeminiApp, url: string, urlHash: string, now: number): boolean {
  const last = autoFills[app];
  let tries = 1;
  if (urlHash === last?.urlHash) {
    const retryAt = autoFillRetryAt(last);
    if (retryAt === null || now < retryAt) return false;
    tries = last.tries + 1;
  }
  // One page fills one app at a time: a pending fill (the other connector's too) goes first.
  if (commands.some(c => c.kind === 'fill-app' && !settled(c))) return false;
  // A new quick tunnel can take a minute to answer from outside. An add before then fails: Gemini
  // cannot reach the app, so all 3 tries ended "verify-failed" within 30 s (live 2026-11-28). The add
  // waits for the check to say the tunnel answers, at most TUNNEL_WAIT_MS after the change (the sweep calls again).
  if (address && !(reach?.urlHash === address.urlHash && reach.ok) && now - address.since < TUNNEL_WAIT_MS) return false;
  const queued = queueGeminiFill(url, app);
  if (!queued.ok) return false;
  autoFills[app] = { id: queued.id, urlHash, at: now, tries };
  logInfo(`gemini ${app === 'plugins' ? 'Plugins app' : 'app'} address changed; re-adding it in Gemini (try ${tries} of ${AUTO_FILL_TRIES})`);
  changed();
  return true;
}

/** The person answered, in the app, the tool approval a send waits on; the page presses it on its next report. */
export function answerGeminiApproval(id: string, choice: GeminiApprovalChoice): { ok: boolean; error?: string } {
  const command = commands.find(c => c.id === id);
  if (!command || command.kind !== 'send' || settled(command) || !command.approval) return { ok: false, error: 'no-approval' };
  command.approvalChoice = { ask: command.approval, choice };
  return { ok: true };
}

/** Withdraw a command that no page has been authorized to send. */
export function cancelGeminiCommand(id: string): { ok: boolean; error?: string } {
  const command = commands.find(c => c.id === id);
  if (!command) return { ok: false, error: 'not-found' };
  if (!['queued', 'claimed'].includes(command.stage)) return { ok: false, error: 'already-sending' };
  finish(command, 'cancelled');
  changed();
  return { ok: true };
}

function newCommand(kind: Kind, fields: Partial<Command>, now = Date.now()): Command {
  const command: Command = {
    id: randomUUID(), kind, stage: 'queued', prompt: null, modeId: null, thinkingLevel: null, connector: null,
    conversationId: null, tab: null, navigations: 0, createdAt: now, updatedAt: now, sentAt: null, error: null,
    sessionId: null, answerChars: null, url: null, app: 'core', outcome: null, openPage: true, ...fields,
  };
  commands.push(command);
  sweep(now);
  changed();
  return command;
}

export function saveGeminiSettings(patch: unknown): { ok: boolean; error?: string } {
  // Saved files recover damaged fields as null (settingsSchema); a person's patch is refused instead.
  const parsed = z.object({
    connectorName: z.string().trim().min(1).max(80).nullable(),
    defaultModeId: z.string().max(80).regex(/^[A-Za-z0-9_-]+$/).nullable(),
    defaultThinkingLevel: z.string().max(20).nullable(),
    httpsTunnel: z.boolean(),
    givenUrlHash: FINGERPRINT.nullable(),
    namedTunnelHost: HOSTNAME.nullable(),
    fullAccess: z.boolean(),
    quietBrowser: z.boolean(),
  }).partial().strict().safeParse(patch);
  if (!parsed.success) return { ok: false, error: 'invalid-settings' };
  settings = { ...settings, ...Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined)) };
  persist();
  changed();
  return { ok: true };
}

/** Whether the person asked for Gemini's own https tunnel next to the OpenAI one. */
export function geminiWantsHttpsTunnel(): boolean { return settings.httpsTunnel; }

/** Whether Gemini's work goes to its own quiet Edge window only (the person's own Edge is left alone). */
export function geminiUsesQuietBrowser(): boolean { return settings.quietBrowser && quietBrowser !== null; }

/** Starts the quiet window when work waits and no page of it reports, at most every QUIET_START_EVERY_MS. */
function startQuietBrowser(now: number): void {
  if (!geminiUsesQuietBrowser() || now - quietStartedAt < QUIET_START_EVERY_MS) return;
  quietStartedAt = now;
  try { void Promise.resolve(quietBrowser!.start()).catch(() => undefined); } catch { /* tried again at the next sweep */ }
}

/** The hostname of the person's own Cloudflare tunnel for Gemini, or null for a quick tunnel. */
export function geminiNamedTunnelHost(): string | null { return settings.namedTunnelHost; }

/**
 * Pages the extension should open: when work waits and no Gemini page is reporting at all, or when a
 * send waited BUSY_OPEN_MS while every signed-in page was busy with other work (a chat tab
 * waiting on a tool approval holds its page until the person answers it).
 */
export function geminiPagesToOpen(now = Date.now()): string[] {
  const live = livePages(now);
  // A reply to follow whose chat no page shows (its tab was closed): its chat opens in a tab of its own.
  const lost = commands.find(c => c.stage === 'queued' && c.kind === 'send' && c.watch && c.conversationId &&
    !live.some(([, p]) => p.conversationId === c.conversationId));
  if (lost) return [`${PROVIDERS.gemini.origin}/app/${lost.conversationId}`];
  if (live.length) {
    const taken = busyTabs();
    const signedIn = live.filter(([, p]) => p.signIn === 'signed-in');
    const allBusy = signedIn.length > 0 && signedIn.every(([tab, p]) => taken.has(tab) || p.generating);
    const waiting = commands.find(c => c.stage === 'queued' && c.kind === 'send' && c.openPage && now - c.createdAt >= BUSY_OPEN_MS);
    return allBusy && waiting ? [`${PROVIDERS.gemini.origin}/app${waiting.conversationId ? `/${waiting.conversationId}` : ''}`] : [];
  }
  const waiting = commands.find(c => c.stage === 'queued' && c.kind !== 'stop' && c.openPage);
  if (!waiting) return [];
  // The default browser was asked first; the extension opens its own page only if none reported by then.
  if (waiting.kind === 'fill-app') return now - waiting.createdAt >= FILL_OPEN_FALLBACK_MS ? [GEMINI_CUSTOM_APPS_URL] : [];
  return [waiting.conversationId ? `${PROVIDERS.gemini.origin}/app/${waiting.conversationId}` : `${PROVIDERS.gemini.origin}/app`];
}

export function geminiStatus(now = Date.now()): GeminiStatus {
  const live = livePages(now);
  const signedIn = live.find(([, p]) => p.signIn === 'signed-in')?.[1] ?? null;
  const any = signedIn ?? live[0]?.[1] ?? null;
  const summary = (c: Command): GeminiCommandSummary => ({
    id: c.id, kind: c.kind, stage: c.stage, error: c.error, createdAt: c.createdAt, updatedAt: c.updatedAt,
    conversation: c.conversationId ? `gemini:${c.conversationId}` : null, sessionId: c.sessionId,
    modeId: c.modeId, promptPreview: c.prompt ? c.prompt.slice(0, 120) : null, answerChars: c.answerChars, outcome: c.outcome,
    ...(c.approval && !settled(c) ? { approval: c.approval } : {}),
    ...(c.thoughts?.length && !settled(c) ? { thinking: [...c.thoughts] } : {}),
    ...(c.recoveryOf ? { recoveryOf: c.recoveryOf } : {}),
    ...(c.app === 'plugins' ? { app: 'plugins' as const } : {}),
  });
  return {
    pages: live.length,
    signIn: any ? (live.some(([, p]) => p.signIn === 'signed-in') ? 'signed-in' : any.signIn) : null,
    account: signedIn?.account ?? null,
    selectedMode: signedIn?.selectedMode ?? null,
    localized: live.some(([, p]) => p.localized),
    errors: any?.errors.map(e => e.text) ?? [],
    quotaLimited: live.some(([, p]) => p.errors.some(e => e.quota)),
    catalog: catalog ? structuredClone(catalog) : null,
    modesFailure: modesFailure ? { ...modesFailure, retryAt: modesFailure.at + MODES_BACKOFF_MS } : null,
    settings: { ...settings },
    commands: commands.slice(-20).map(summary),
    autoFill: autoFills.core ? { id: autoFills.core.id, at: autoFills.core.at, retryAt: autoFillRetryAt(autoFills.core) } : null,
    pluginsAutoFill: autoFills.plugins ? { id: autoFills.plugins.id, at: autoFills.plugins.at, retryAt: autoFillRetryAt(autoFills.plugins) } : null,
    address: address ? { ...address } : null,
    reach: reach ? { ...reach } : null,
    quietAvailable: quietBrowser !== null,
  };
}

export function resetGeminiForTests(): void {
  limitReloadAt = -Infinity; quietBrowser = null; quietStartedAt = -Infinity; quietShownAt = -Infinity; quietAwaitingSignIn = false; inflightKey = ''; pages.clear(); commands = []; catalog = null; modesFailure = null; autoFills.core = null; autoFills.plugins = null; followedUrl = null; followedPluginsUrl = null; address = null; reach = null; probing = false;
  probeAddress = () => false;
  settings = { ...NO_SETTINGS };
  changed = () => {};
  openCustomApps = () => undefined;
  if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
}
