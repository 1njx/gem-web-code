/** Gemini web provider state shared by main, preload and renderer (owner: src/main/gemini.ts). */
export interface GeminiMode {
  /** Gemini's stable `data-mode-id`. */
  id: string;
  /** The picker's title, e.g. "Deeper analysis". */
  title: string;
  /** The model the option names, e.g. "Gemini 4 Neon"; null for Auto. */
  model: string | null;
  available: boolean;
  selected: boolean;
  /** Why it is unavailable as the page showed it, e.g. "requires-upgrade". */
  reason: string | null;
  /** What Gemini says beside a model it greys out, e.g. when a used-up model is back; in the page's language. */
  note?: string | null;
  /** The thinking levels Gemini offers with this model ([] for none, e.g. Auto); null when not read. */
  levels?: string[] | null;
}

export interface GeminiThinkingLevel { label: string; selected: boolean; available: boolean }

export interface GeminiCommandSummary {
  id: string;
  kind: 'send' | 'inspect-modes' | 'stop' | 'fill-app';
  stage: 'queued' | 'claimed' | 'sending' | 'sent' | 'completed' | 'failed' | 'cancelled' | 'unknown';
  error: string | null;
  createdAt: number;
  updatedAt: number;
  conversation: string | null;
  sessionId: string | null;
  modeId: string | null;
  promptPreview: string | null;
  answerChars: number | null;
  /** fill-app only: 'filled' (form filled, the person clicks Next), 'current' or 'old' (Gemini already has the app). */
  outcome?: string | null;
  /** send: the tool approval Gemini waits on in its tab, while it waits. */
  approval?: string;
  /** send: Gemini's thinking headlines so far, newest last, while it works. */
  thinking?: string[];
  /** send: the app queued this one by itself to continue that send, whose reply got stuck. */
  recoveryOf?: string;
  /** fill-app: set when it adds the Plugins connector instead of Core. */
  app?: 'plugins';
}

export interface GeminiStatus {
  /** Gemini pages that reported within the last minute. */
  pages: number;
  signIn: 'signed-in' | 'signed-out' | 'unknown' | null;
  account: { name: string | null; plan: string | null } | null;
  selectedMode: string | null;
  /** A Gemini page uses a non-English UI; custom apps and this integration need English. */
  localized: boolean;
  errors: string[];
  quotaLimited: boolean;
  catalog: { modes: GeminiMode[]; thinkingLevels: GeminiThinkingLevel[]; observedAt: number } | null;
  /** The last failed read of Gemini's models (GEMINI_ERRORS code); no automatic read before retryAt. */
  modesFailure?: { error: string; at: number; retryAt: number } | null;
  settings: {
    connectorName: string | null; defaultModeId: string | null; defaultThinkingLevel: string | null; httpsTunnel?: boolean;
    /** geminiUrlFingerprint of the address last given for Gemini's custom app (copied, filled in, or read there). */
    givenUrlHash?: string | null;
    /** geminiUrlFingerprint of the address last given for the Plugins custom app. */
    givenPluginsUrlHash?: string | null;
    /** geminiUrlFingerprint of the address Gemini's list showed exactly once under the name after the last add. */
    verifiedUrlHash?: string | null;
    /** The hostname of the person's own Cloudflare tunnel for Gemini; its token is in the secret store. */
    namedTunnelHost?: string | null;
    /** Full access: the page presses Gemini's "Always allow" on this app's tool approvals. */
    fullAccess?: boolean;
    /** Gemini works in its own quiet Edge window, never the person's own Edge (Windows). */
    quietBrowser?: boolean;
  };
  /** Whether this computer can run Gemini's own quiet Edge window (Windows with Edge). */
  quietAvailable?: boolean;
  commands: GeminiCommandSummary[];
  /** When an MCP request from Gemini's connector client (User-Agent "Google") last arrived this run. */
  connectorSeenAt?: number | null;
  /** When Gemini last called one of this app's tools in this run (null: never). */
  toolCallSeenAt?: number | null;
  /** The fill-app the app queued by itself because the Core address changed (quick tunnel), this run. */
  autoFill?: { id: string; at: number; retryAt?: number | null } | null;
  /** The same for the Plugins connector, this run. */
  pluginsAutoFill?: { id: string; at: number; retryAt?: number | null } | null;
  /** When Gemini last listed this app's tools in this run (null: never). */
  toolsListedAt?: number | null;
  /** When this app's Plugins server last got a request this run (any client); the renderer's cached state lags it. */
  pluginsSeenAt?: number | null;
  /** Gemini's current Core address (fingerprint) and since when, this run. */
  address?: { urlHash: string; since: number } | null;
  /** The last check that the Core address answers from outside, through the tunnel. */
  reach?: { urlHash: string; ok: boolean; at: number } | null;
}

/**
 * A short fingerprint of a connector address, to tell whether it changed without storing it: the
 * address ends in a secret path token. shortcut: 53-bit non-cryptographic hash, enough to notice a
 * changed address; use SHA-256 if it ever has to prove anything.
 */
export function geminiUrlFingerprint(url: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < url.length; i++) {
    const ch = url.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

/** Plain-language text for a command error code; unknown codes are shown as Gemini/the page gave them. */
/** One file a Gemini message carries to Gemini's page, whole: its bytes as base64. */
export interface GeminiFile { name: string; mimeType: string; base64: string }
export const GEMINI_MAX_FILES = 10;
export const GEMINI_MAX_FILE_BYTES = 20 * 1024 * 1024;
/** All of one message's files: the extension hands them to its page in one message (Chrome caps those at 64 MiB). */
export const GEMINI_MAX_TOTAL_BYTES = 30 * 1024 * 1024;

/** How long after an address change Gemini's apps wait for a new tunnel to answer from outside. */
export const GEMINI_TUNNEL_WAIT_MS = 5 * 60_000;

export const GEMINI_ERRORS: Record<string, string> = {
  'attachment-failed': 'Gemini did not take the attached files. Try again, or send fewer or smaller files.',
  'files-too-big': 'Gemini takes up to 10 files per message, 20 MB each and 30 MB in all.',
  'files-unreadable': 'An attached file could not be read. Attach it again.',
  'signed-out': 'Gemini is signed out in the browser. Sign in at gemini.google.com.',
  'page-not-english': 'The Gemini page is not in English. Custom MCP apps and this integration require Gemini in English.',
  'mode-unavailable': "Gemini would not switch to that model; it may have reached its usage limit. Pick another model or try again later.",
  'usage-limit': "Gemini has reached its usage limit, so it did not answer. Wait until it resets (Gemini says when) or pick another model.",
  'requires-upgrade': 'That Gemini model needs a higher Google AI plan on this account.',
  'thinking-level-unavailable': 'That thinking level is not offered for the selected model.',
  'connector-not-offered': 'Gemini did not offer a connected app with that name. Check the app name in Settings → Gemini, or add the app to Gemini again from there.',
  'composer-unavailable': "Gemini's message box was not ready. Try sending again.",
  'send-not-accepted': 'Gemini did not accept the message. Try sending it again.',
  'withdrawn': 'The message was withdrawn before it was sent.',
  'busy': 'Gemini was still answering in that chat.',
  'answer-timeout': 'Gemini showed no progress for 30 minutes.',
  'stalled': "Gemini's reply got stuck several times in a row, so the app stopped retrying. Reload the Gemini tab and send your message again.",
  'no-ready-gemini-page': 'No signed-in, idle Gemini page took the message within 3 minutes.',
  'gemini-page-not-connected': "No Gemini page is connected. Open gemini.google.com, signed in, in your own browser with the Gem Web Code extension (Google does not allow signing in inside the app's built-in browser).",
  'page-did-not-respond': 'The Gemini page stopped responding before sending.',
  'send-outcome-not-observed': 'The page was told to send but never confirmed. Check the Gemini chat; it was not sent again.',
  'answer-not-observed': 'The message was sent but the answer was not observed.',
  'conversation-id-not-observed': 'Gemini answered but the chat id could not be read.',
  'navigation-loop': 'The Gemini page kept navigating instead of opening the chat.',
  'mode-picker-unreadable': 'The Gemini model picker could not be read.',
  'no-model-picker': "Gemini's model picker was not on the page. Gemini draws it only once its tab has been on screen: bring the Gemini tab to the front, then press Refresh (or wait for the next automatic read).",
  'mode-list-invalid': "Gemini's model picker did not look as expected, so no models were read.",
  'invalid-request': 'The request was not valid.',
  'invalid-conversation': 'That is not a Gemini chat.',
  'conversation-busy': 'Gemini is still answering in this chat. Send your next message once the answer arrives.',
  'custom-apps-layout-unknown': "Gemini's custom apps page did not look as expected, so nothing was filled in. Add the app by hand: click Custom, paste the address, then Next.",
  'invalid-url': 'Gemini needs an https address. Finish the Tunnel step first.',
  'delete-failed': "Gemini did not delete the app with the old address after 3 tries. Delete it by hand (open it, More options, Delete, then Remove), then press the button again.",
  'connect-failed': "Gemini did not finish connecting the app. Check the open Gemini tab, or add the app by hand: click Custom, paste the address, then Next and Connect.",
  'verify-failed': "After adding, Gemini's custom apps did not show exactly one app with this name and address. Check the list in Gemini (delete any extra copy), then press the button again.",
};

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/**
 * When Gemini's limit text says the limit ends, in local time: "Limit resets Nov 30, 9:22 PM",
 * "… until 10:22 PM", "until tomorrow at 1 AM". Null when it names no time.
 * shortcut: English wording only (the integration needs the English page); widen it when Gemini words it otherwise.
 */
export function geminiLimitResetAt(text: string, now = Date.now()): number | null {
  const clock = /\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\b\.?|\b(\d{1,2}):(\d{2})\b/i.exec(text);
  if (!clock) return null;
  let hour = Number(clock[1] ?? clock[4]);
  const minute = Number(clock[2] ?? clock[5] ?? 0);
  const half = clock[3]?.toLowerCase();
  if (half) hour = hour % 12 + (half === 'p' ? 12 : 0);
  if (hour > 23 || minute > 59) return null;
  const at = new Date(now);
  at.setHours(hour, minute, 0, 0);
  const date = new RegExp(`\\b(${MONTHS.join('|')})[a-z]*\\.?\\s+(\\d{1,2})\\b`, 'i').exec(text);
  const weekday = new RegExp(`\\b(${WEEKDAYS.join('|')})\\b`, 'i').exec(text);
  if (date) {
    at.setMonth(MONTHS.indexOf(date[1]!.toLowerCase()), Number(date[2]));
    // A date without a year more than half a year back is next year's (Dec 31 read in January is not).
    if (at.getTime() < now - 183 * 86_400_000) at.setFullYear(at.getFullYear() + 1);
  } else if (/\btomorrow\b/i.test(text)) {
    at.setDate(at.getDate() + 1);
  } else if (weekday) {
    at.setDate(at.getDate() + (WEEKDAYS.indexOf(weekday[1]!.toLowerCase()) - at.getDay() + 7) % 7);
    if (at.getTime() <= now) at.setDate(at.getDate() + 7);
  } else if (at.getTime() <= now) {
    at.setDate(at.getDate() + 1);
  }
  return at.getTime();
}

export interface GeminiLimitNotice {
  /** The model Gemini limited; null when it did not say. */
  model: string | null;
  /** When the limit ends; null when Gemini's words name no time (shown while Gemini still greys the model out). */
  resetsAt: number | null;
  /** Gemini's own words. */
  said: string;
}

/** Gemini's usage limits still in force: models its picker greys out for a limit, and sends it refused for one. */
export function geminiLimitNotices(status: GeminiStatus | null, now = Date.now()): GeminiLimitNotice[] {
  if (!status) return [];
  const notices = new Map<string, GeminiLimitNotice>();
  const add = (notice: GeminiLimitNotice) => {
    const key = notice.model ?? '';
    const known = notices.get(key);
    if (!known || (notice.resetsAt ?? 0) > (known.resetsAt ?? 0)) notices.set(key, notice);
  };
  const modes = status.catalog?.modes ?? [];
  for (const mode of modes) {
    if (mode.available || !mode.note || !/\blimit\b|quota/i.test(mode.note)) continue;
    const resetsAt = geminiLimitResetAt(mode.note, status.catalog!.observedAt);
    if (resetsAt === null || resetsAt > now) add({ model: mode.model ?? mode.title, resetsAt, said: mode.note });
  }
  for (const command of status.commands) {
    const said = command.stage === 'failed' ? /^(?:sent; )?usage-limit: ([^]+)$/.exec(command.error ?? '')?.[1] : undefined;
    const resetsAt = said ? geminiLimitResetAt(said, command.updatedAt) : null;
    // A refusal that names no time has no end to wait for here; its toast said it.
    if (!said || resetsAt === null || resetsAt <= now) continue;
    const mode = modes.find(m => m.id === command.modeId);
    add({ model: mode ? mode.model ?? mode.title : null, resetsAt, said });
  }
  return [...notices.values()].sort((a, b) => (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity));
}
