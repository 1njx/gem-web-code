import type { AppApi } from '../preload/index.js';
import { t } from './i18n.js';

const SKIPPED = 'cos-voice-without-key';

/** The person chose to dictate without a Google key, so the microphone no longer asks for one. */
export function voiceKeySkipped(): boolean {
  try { return window.localStorage.getItem(SKIPPED) === '1'; } catch { return false; }
}

/**
 * Asks for the person's own Google API key: on the first microphone click, when Google refuses the
 * saved one, and on a right-click of the microphone. `chosen` runs after a key is saved or declined.
 */
export function initVoiceKeyDialog(api: Pick<AppApi, 'setDictationKey'>, chosen: () => void): (problem?: string) => void {
  const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const dialog = $<HTMLDialogElement>('voiceKeyDialog');
  const input = $<HTMLInputElement>('voiceKeyInput');
  const buttons = [$<HTMLButtonElement>('voiceKeySkip'), $<HTMLButtonElement>('voiceKeySave')];
  const error = $('voiceKeyError');
  const showError = (message: string): void => { error.hidden = !message; error.textContent = message && t(message); };

  /** An empty key forgets the saved one. */
  const choose = async (key: string): Promise<void> => {
    showError('');
    for (const button of buttons) button.disabled = true;
    try {
      const reply = await api.setDictationKey(key);
      if (!reply.ok) { showError(reply.error); return; }
      try { window.localStorage.setItem(SKIPPED, key ? '0' : '1'); } catch { /* It asks again next time. */ }
      // Escape while Google was answering means not now.
      if (!dialog.open) return;
      dialog.close();
      chosen();
    } finally { for (const button of buttons) button.disabled = false; }
  };
  $('voiceKeyForm').addEventListener('submit', event => {
    event.preventDefault();
    if (input.value.trim()) void choose(input.value); else input.focus();
  });
  buttons[0]!.addEventListener('click', () => { void choose(''); });
  dialog.addEventListener('close', () => { input.value = ''; });
  return (problem = '') => {
    showError(problem);
    if (!dialog.open) dialog.showModal();
    input.focus();
  };
}
