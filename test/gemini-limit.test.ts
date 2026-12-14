import { describe, expect, it } from 'vitest';
import { geminiLimitNotices, geminiLimitResetAt, type GeminiStatus } from '../src/shared/gemini.js';

const local = (month: number, day: number, hour: number, minute = 0, year = 2026) => new Date(year, month, day, hour, minute).getTime();
const now = local(11, 13, 20); // Dec 13 2026, 8 PM

describe('geminiLimitResetAt', () => {
  it('reads the times Gemini names', () => {
    expect(geminiLimitResetAt('Limit resets Dec 14, 9:22 PM', now)).toBe(local(11, 14, 21, 22));
    expect(geminiLimitResetAt("You've reached your limit for 2.5 Pro until 10:22 PM.", now)).toBe(local(11, 13, 22, 22));
    expect(geminiLimitResetAt('until 7:15 PM', now)).toBe(local(11, 14, 19, 15)); // passed today: tomorrow
    expect(geminiLimitResetAt('resets tomorrow at 1 AM', now)).toBe(local(11, 14, 1));
    expect(geminiLimitResetAt('until Monday, 08:30', now)).toBe(local(11, 14, 8, 30));
    expect(geminiLimitResetAt('Limit resets Jan 2, 12:00 AM', now)).toBe(local(0, 2, 0, 0, 2027));
    expect(geminiLimitResetAt('Limit resets …', now)).toBeNull();
    expect(geminiLimitResetAt('Gemini 3 Pro is at its limit', now)).toBeNull();
  });
});

describe('geminiLimitNotices', () => {
  const status = (over: Partial<GeminiStatus>): GeminiStatus => ({
    pages: 1, signIn: 'signed-in', account: null, selectedMode: null, localized: false, errors: [], quotaLimited: false,
    catalog: null, settings: { connectorName: null, defaultModeId: null, defaultThinkingLevel: null }, commands: [], ...over,
  });
  const mode = (id: string, model: string, note: string | null, available = false) =>
    ({ id, title: id, model, available, selected: false, reason: null, note });

  it('lists limited models and refused sends until their reset', () => {
    const s = status({
      catalog: { observedAt: now, thinkingLevels: [], modes: [mode('pro', 'Gemini 3 Pro', 'Limit resets 9:22 PM'), mode('fast', 'Gemini 3 Flash', null, true)] },
      commands: [{
        id: 'c1', kind: 'send', stage: 'failed', error: "usage-limit: You've reached your limit for Thinking until 11 PM", createdAt: now, updatedAt: now,
        conversation: null, sessionId: null, modeId: 'think', promptPreview: null, answerChars: null,
      }],
    });
    expect(geminiLimitNotices(s, now)).toEqual([
      { model: 'Gemini 3 Pro', resetsAt: local(11, 13, 21, 22), said: 'Limit resets 9:22 PM' },
      { model: null, resetsAt: local(11, 13, 23), said: "You've reached your limit for Thinking until 11 PM" },
    ]);
    // Gone once each resets.
    expect(geminiLimitNotices(s, local(11, 13, 21, 30)).map(n => n.model)).toEqual([null]);
    expect(geminiLimitNotices(s, local(11, 13, 23, 1))).toEqual([]);
    expect(geminiLimitNotices(null, now)).toEqual([]);
  });
});
