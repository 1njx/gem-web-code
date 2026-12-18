/**
 * Opt-in speech-to-text for Windows. With the person's own Google API key, Google's speech model runs
 * (`dictation-google.ts`); without one, the on-device model in `dictation-local.ts` when it can. The
 * window records for both and sends the audio here. Until the model is downloaded, and where it cannot run,
 * Windows' own dictation engine is used (Windows.Media.SpeechRecognition, which Windows runs online
 * when the person's "Online speech recognition" setting is on), else the offline System.Speech
 * recognizer. CoS saves no audio and sends it nowhere but to Google, only with that key.
 *
 * The Windows process is spawned only when the user clicks the microphone. The child
 * event loop never reads stdin (a synchronous Windows Console reader can block
 * recognition events). It watches the owning app PID so a crash or forced quit
 * cannot leave the microphone listening; only an explicit Stop allows grace.
 */
import { app, ipcMain, net, type BrowserWindow, type WebContents } from 'electron';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DictationEvent } from '../shared/dictation.js';
import { parseDictationEvent } from '../shared/dictation.js';
import {
  disposeLocalDictation, downloadLocalDictation, localDictationState, openLocalSession, type LocalSession
} from './dictation-local.js';
import { checkGoogleKey, openGoogleSession, type GoogleReply } from './dictation-google.js';
import { logWarn } from './logger.js';
import { clearSecret, cleanApiKey, getSecret, setSecret } from './secrets.js';

const SCRIPT = [
  "$ErrorActionPreference='Stop'",
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
  '$cosParentPid = __COS_PARENT_PID__',
  "$cosStopFile = '__COS_STOP_FILE__'",
  'function Send([string]$type,[string]$value,[string]$engine) {',
  "  $data = if($type -eq 'status') { @{type='status';status=$value} } elseif($type -eq 'error') { @{type='error';message=$value} } else { @{type=$type;text=$value} }",
  '  if($engine) { $data.engine = $engine }',
  '  [Console]::Out.WriteLine(($data | ConvertTo-Json -Compress -Depth 3))',
  '  [Console]::Out.Flush()',
  '}',
  'function Inner($e) { while($e.InnerException) { $e = $e.InnerException }; $e }',
  'function Explain([string]$why) {',
  "  if($why -eq 'MicrophoneUnavailable') { 'No microphone is available. Connect one, or allow microphone access in Windows settings.' }",
  "  elseif($why -eq 'NetworkFailure') { 'Windows speech recognition lost its internet connection.' }",
  "  elseif($why -eq 'AudioQualityFailure') { 'The microphone signal was too poor to recognize speech.' }",
  "  else { 'Windows speech recognition stopped unexpectedly.' }",
  '}',
  "# Windows PowerShell cannot subscribe to WinRT events, so Windows' dictation engine runs in a small",
  '# C# class compiled here. It writes the same JSON lines; PowerShell keeps the loop, Stop and the',
  "# owner watch. The references are the system's own metadata, so no SDK is needed.",
  "$cosRecognizerSource = @'",
  'using System;',
  'using System.Text;',
  'using System.Threading;',
  'using Windows.Foundation;',
  'using Windows.Media.SpeechRecognition;',
  'public static class CosDictation {',
  '  static SpeechRecognizer recognizer;',
  '  static SpeechContinuousRecognitionSession session;',
  '  public static volatile string Ended;',
  '  static string Json(string type, string text) {',
  "    var b = new StringBuilder(\"{\\\"type\\\":\\\"\" + type + \"\\\",\\\"text\\\":\\\"\");",
  '    foreach (var c in text) {',
  "      if (c == '\"' || c == '\\\\') b.Append('\\\\').Append(c);",
  "      else if (c < ' ') b.AppendFormat(\"\\\\u{0:x4}\", (int)c);",
  '      else b.Append(c);',
  '    }',
  "    return b.Append(\"\\\"}\").ToString();",
  '  }',
  '  static T Await<T>(IAsyncOperation<T> op) {',
  '    while (op.Status == AsyncStatus.Started) Thread.Sleep(10);',
  '    if (op.Status != AsyncStatus.Completed) throw op.ErrorCode ?? new OperationCanceledException();',
  '    return op.GetResults();',
  '  }',
  '  static void Await(IAsyncAction op, int milliseconds) {',
  '    var until = DateTime.UtcNow.AddMilliseconds(milliseconds);',
  '    while (op.Status == AsyncStatus.Started && DateTime.UtcNow < until) Thread.Sleep(10);',
  '    if (op.Status == AsyncStatus.Error) throw op.ErrorCode;',
  '  }',
  '  public static void Start() {',
  "    // No constraint added: the recognizer's default is Windows' dictation topic.",
  '    recognizer = new SpeechRecognizer();',
  '    var compiled = Await(recognizer.CompileConstraintsAsync());',
  '    if (compiled.Status != SpeechRecognitionResultStatus.Success) throw new InvalidOperationException("Dictation is not available: " + compiled.Status);',
  '    session = recognizer.ContinuousRecognitionSession;',
  '    session.AutoStopSilenceTimeout = TimeSpan.FromMinutes(10);',
  '    recognizer.HypothesisGenerated += (s, e) => {',
  '      var text = e.Hypothesis.Text;',
  '      if (!string.IsNullOrWhiteSpace(text)) Console.Out.WriteLine(Json("partial", text));',
  '    };',
  '    session.ResultGenerated += (s, e) => {',
  '      var result = e.Result;',
  '      if (result.Status == SpeechRecognitionResultStatus.Success && result.Confidence != SpeechRecognitionConfidence.Rejected &&',
  '          !string.IsNullOrWhiteSpace(result.Text)) Console.Out.WriteLine(Json("final", result.Text));',
  '    };',
  '    session.Completed += (s, e) => { Ended = e.Status.ToString(); };',
  '    Await(session.StartAsync(), 15000);',
  '  }',
  '  // Stop reports the phrase in progress, then Completed sets Ended.',
  '  public static void Stop() { try { Await(session.StopAsync(), 3000); } catch { } }',
  '  public static void Cancel() { try { if (session != null) Await(session.CancelAsync(), 2000); } catch { } }',
  '  public static void Dispose() { if (recognizer != null) recognizer.Dispose(); }',
  '}',
  "'@",
  'function CompileRecognizer {',
  '  $runtime = [System.Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()',
  '  $options = New-Object System.CodeDom.Compiler.CompilerParameters',
  '  $options.ReferencedAssemblies.AddRange([string[]]@(',
  "    \"$env:windir\\System32\\WinMetadata\\Windows.Foundation.winmd\",",
  "    \"$env:windir\\System32\\WinMetadata\\Windows.Media.winmd\",",
  '    "${runtime}System.Runtime.dll",',
  '    "${runtime}System.Runtime.InteropServices.WindowsRuntime.dll"))',
  '  $options.GenerateInMemory = $true',
  '  $compiled = (New-Object Microsoft.CSharp.CSharpCodeProvider).CompileAssemblyFromSource($options, $cosRecognizerSource)',
  "  if($compiled.Errors.HasErrors) { throw ('Recognizer did not compile: ' + (($compiled.Errors | ForEach-Object { $_.ErrorText }) -join '; ')) }",
  '}',
  '$modern = $false',
  '$legacy = $null',
  '$engine = $null',
  '$stopping = $false',
  'try {',
  '  if(-not (Get-Process -Id $cosParentPid -ErrorAction SilentlyContinue)) { exit 0 }',
  '  # BEGIN recognizer',
  '  try {',
  '    CompileRecognizer',
  '    $modern = $true',
  '    [CosDictation]::Start()',
  "    $engine = 'modern'",
  "    Send 'status' 'listening' 'modern'",
  '  } catch {',
  '    $hr = (Inner $_.Exception).HResult',
  '    if($modern) { [CosDictation]::Dispose(); $modern = $false }',
  '    # 0x80070005: Windows blocks microphone access for desktop apps; the fallback would hit the same',
  '    # wall. Online speech recognition off (0x80045509) and anything else fall back to System.Speech.',
  "    if($hr -eq 0x80070005) { throw 'Windows blocks microphone access for desktop apps. Allow it in Windows settings.' }",
  '  }',
  '  if(-not $engine) {',
  '    Add-Type -AssemblyName System.Speech',
  '    $available = @([System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers())',
  "    if($available.Count -eq 0) { throw 'No Windows speech recognizer is installed. Install a Windows speech language pack.' }",
  '    $culture = [System.Globalization.CultureInfo]::CurrentUICulture',
  '    $choice = $available | Where-Object { $_.Culture.Name -eq $culture.Name } | Select-Object -First 1',
  '    if(-not $choice) { $choice = $available | Where-Object { $_.Culture.TwoLetterISOLanguageName -eq $culture.TwoLetterISOLanguageName } | Select-Object -First 1 }',
  '    if(-not $choice) { $choice = $available[0] }',
  '    $legacy = [System.Speech.Recognition.SpeechRecognitionEngine]::new($choice)',
  '    $legacy.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())',
  "    try { $legacy.SetInputToDefaultAudioDevice() } catch { throw 'No microphone is available. Connect one, or allow microphone access in Windows settings.' }",
  "    $null = Register-ObjectEvent -InputObject $legacy -EventName SpeechRecognized -SourceIdentifier 'CoSDictationFinal'",
  "    $null = Register-ObjectEvent -InputObject $legacy -EventName SpeechHypothesized -SourceIdentifier 'CoSDictationPartial'",
  "    $null = Register-ObjectEvent -InputObject $legacy -EventName RecognizeCompleted -SourceIdentifier 'CoSDictationDone'",
  '    $legacy.RecognizeAsync([System.Speech.Recognition.RecognizeMode]::Multiple)',
  "    $engine = 'legacy'",
  "    Send 'status' 'listening' 'legacy'",
  '  }',
  '  # END recognizer',
  '  while($true) {',
  '    $item = Wait-Event -Timeout 1',
  '    if(-not (Get-Process -Id $cosParentPid -ErrorAction SilentlyContinue)) { break }',
  '    # Stop: the recognizer finishes the phrase in progress and reports it before it ends.',
  '    if(-not $stopping -and (Test-Path -LiteralPath $cosStopFile)) {',
  '      $stopping = $true',
  "      if($engine -eq 'modern') { [CosDictation]::Stop() }",
  "      elseif($engine -eq 'legacy') { $legacy.RecognizeAsyncStop() }",
  '      else { break }',
  '    }',
  "    if($engine -eq 'modern') {",
  '      $why = [CosDictation]::Ended',
  '      if($why) {',
  "        if(@('Success','UserCanceled','TimeoutExceeded','PauseLimitExceeded') -notcontains $why) { Send 'error' (Explain $why) }",
  '        break',
  '      }',
  '    }',
  '    if(-not $item) { continue }',
  '    $done = $false',
  '    try {',
  '      $e = $item.SourceEventArgs',
  "      if($item.SourceIdentifier -eq 'CoSDictationFinal') {",
  "        if($e.Result -and -not [string]::IsNullOrWhiteSpace($e.Result.Text)) { Send 'final' $e.Result.Text }",
  "      } elseif($item.SourceIdentifier -eq 'CoSDictationPartial') {",
  "        if($e.Result -and -not [string]::IsNullOrWhiteSpace($e.Result.Text)) { Send 'partial' $e.Result.Text }",
  "      } elseif($item.SourceIdentifier -eq 'CoSDictationDone') {",
  '        $done = $true',
  "        if($e.Error) { Send 'error' $e.Error.Message }",
  '      }',
  '    } finally { Remove-Event -EventIdentifier $item.EventIdentifier -ErrorAction SilentlyContinue }',
  '    if($done) { break }',
  '  }',
  "} catch { Send 'error' $_.Exception.Message }",
  'finally {',
  "  foreach($id in 'CoSDictationFinal','CoSDictationPartial','CoSDictationDone') { Unregister-Event -SourceIdentifier $id -ErrorAction SilentlyContinue }",
  "  if($engine -eq 'modern') { if(-not $stopping) { [CosDictation]::Cancel() }; [CosDictation]::Dispose() }",
  '  if($legacy) { try { $legacy.RecognizeAsyncCancel() } catch { }; $legacy.Dispose() }',
  "  Send 'status' 'stopped'",
  '}',
  'exit 0'
].join('\r\n');

type OwnedProcess = {
  child: ChildProcessWithoutNullStreams;
  owner: WebContents;
  stopping: boolean;
  lineBuffer: string;
  killTimeout: NodeJS.Timeout | null;
  /** Created on Stop; the recognizer polls for it, then finishes the phrase in progress. */
  stopFile: string;
  /** The last `listening` status, sent again while the better model downloads. */
  listening?: DictationEvent;
};

type LocalRecording = { owner: WebContents; session: LocalSession; end: () => void; stopTimeout: NodeJS.Timeout | null };

/** Time the recognizer gets to report the last phrase after Stop before it is ended. */
const STOP_GRACE_MS = 4_000;
/** The first recording after a start also waits for the model to load. */
const LOCAL_STOP_GRACE_MS = 15_000;

let recording: WebContents | null = null;
/** The window that may open the microphone now: only while its own recording runs. */
export function dictationMicrophoneOwner(): WebContents | null { return recording; }

const KEY_REFUSED = 'Google did not accept this key. Check that you copied all of it. A new key can take a minute to work.';

/** Separate registration to keep the main IPC allowlist fixed and narrow. */
export function registerDictationIpc(getWindow: () => BrowserWindow | null): void {
  let active: OwnedProcess | null = null;
  let local: LocalRecording | null = null;
  /** Shown beside a Windows recording while the better model is fetched. */
  let download: number | 'failed' | null = null;

  /** Google failed on the last recording, so the next one uses this PC's own voice recognition. */
  let skipGoogle = false;

  const send = (row: OwnedProcess, event: DictationEvent): void => {
    const window = getWindow();
    if (active !== row || !window || window.isDestroyed() || window.webContents !== row.owner ||
      row.owner.isDestroyed()) return;
    if (event.type === 'status' && event.status === 'listening') {
      row.listening = event;
      row.owner.send('dictation:event', download === null ? event : { ...event, download });
    } else row.owner.send('dictation:event', event);
  };
  const ownWindow = (sender: WebContents): boolean => {
    const window = getWindow();
    return !!window && !window.isDestroyed() && sender === window.webContents;
  };
  const startCapture = (owner: WebContents, open: (reply: (message: GoogleReply | { type: 'failed' }) => void) => LocalSession): void => {
    const deliver = (value: DictationEvent | null): void => {
      const window = getWindow();
      if (value && window && !window.isDestroyed() && window.webContents === owner && !owner.isDestroyed())
        owner.send('dictation:event', value);
    };
    const end = (): void => {
      if (local !== row) return;
      if (row.stopTimeout) clearTimeout(row.stopTimeout);
      row.session.close();
      local = null;
      recording = null;
      deliver({ type: 'status', status: 'stopped' });
    };
    const row: LocalRecording = { owner, end, stopTimeout: null, session: open(message => {
      if (local !== row) return;
      if (message.type === 'stopped') end();
      else if (message.type === 'failed') {
        const google = 'badKey' in message;
        if (google && !message.badKey) skipGoogle = true;
        deliver(google && message.badKey ? { type: 'error', message: KEY_REFUSED, key: true } : { type: 'error', message: google
          ? 'Google voice is not available right now. Click the microphone again to use the voice recognition on this PC.'
          : 'Voice recognition could not start. Click the microphone again to use Windows dictation.' });
        end();
      } else deliver(parseDictationEvent(JSON.stringify({ type: message.type, text: message.text })));
    }) };
    local = row;
    recording = owner;
    owner.once('destroyed', end);
  };
  const stop = (row: OwnedProcess): void => {
    if (row.stopping) return;
    row.stopping = true;
    try { fs.writeFileSync(row.stopFile, ''); } catch { /* The grace timer still ends it. */ }
    row.killTimeout = setTimeout(() => {
      if (active === row) row.child.kill();
    }, STOP_GRACE_MS);
    row.killTimeout.unref();
  };

  ipcMain.handle('dictation:audio', async (event, samples: unknown) => {
    // Half a second at most; the window sends 128 ms at a time.
    if (local && !local.stopTimeout && event.sender === local.owner &&
      samples instanceof Float32Array && samples.length <= 8_000) local.session.audio(samples);
    return { ok: true as const, data: undefined };
  });
  app.once('before-quit', () => {
    disposeLocalDictation();
    if (!active) return;
    // An unref'ed Stop grace timer cannot be relied on once Electron quits.
    // Terminate the child synchronously; the PID watcher covers app crashes.
    active.stopping = true;
    if (active.killTimeout) {
      clearTimeout(active.killTimeout);
      active.killTimeout = null;
    }
    active.child.kill();
    fs.rmSync(active.stopFile, { force: true });
  });
  /** Saves the person's Google key once Google accepts it; an empty one forgets it. It is never read back out. */
  ipcMain.handle('dictation:key', async (event, value: unknown) => {
    if (!ownWindow(event.sender) || typeof value !== 'string' || value.length > 500)
      return { ok: false as const, error: KEY_REFUSED };
    const key = cleanApiKey(value);
    try {
      // Declining a key works without secure storage too: there is nothing to forget then.
      if (!key) { if (await getSecret('googleVoiceApiKey')) await clearSecret('googleVoiceApiKey'); }
      else {
        const answer = await checkGoogleKey(key, (url, init) => net.fetch(url as string, init));
        if (answer !== 'ok') return { ok: false as const, error: answer === 'refused' ? KEY_REFUSED
          : 'Could not reach Google. Check your internet connection and try again.' };
        await setSecret('googleVoiceApiKey', key);
        skipGoogle = false;
      }
    } catch (error) { return { ok: false as const, error: (error as Error).message }; }
    return { ok: true as const, data: undefined };
  });
  // `withoutKey`: the person chose to dictate without a Google key, so they are not asked for one.
  ipcMain.handle('dictation:start', async (event, withoutKey?: unknown) => {
    if (!ownWindow(event.sender))
      return { ok: false as const, error: 'Dictation can only start from the CoS window' };
    if (process.platform !== 'win32')
      return { ok: false as const, error: 'Microphone dictation currently requires Windows' };
    if (active || local)
      return { ok: false as const, error: 'Dictation is already running' };
    const key = await getSecret('googleVoiceApiKey');
    if (!key && withoutKey !== true) return { ok: true as const, data: { status: 'key' as const } };
    // Another start may have passed the check above while the key was read.
    if (active || local) return { ok: false as const, error: 'Dictation is already running' };
    if (key && !skipGoogle) {
      startCapture(event.sender, reply => openGoogleSession(key, reply));
      return { ok: true as const, data: { status: 'starting' as const, capture: true } };
    }
    skipGoogle = false;
    const voice = localDictationState();
    if (voice === 'ready') {
      try { startCapture(event.sender, openLocalSession); } catch {
        return { ok: false as const, error: 'Voice recognition could not start. Click the microphone again to use Windows dictation.' };
      }
      return { ok: true as const, data: { status: 'starting' as const, capture: true } };
    }
    download = voice === 'unsupported' ? null : downloadLocalDictation(state => {
      download = state;
      if (active?.listening && !active.stopping) send(active, active.listening);
    }, error => logWarn(`voice model: ${error.message}`));
    const stopFile = path.join(os.tmpdir(), `cos-dictation-${process.pid}-${randomUUID()}.stop`);
    const script = SCRIPT.replace('__COS_PARENT_PID__', String(process.pid))
      .replace('__COS_STOP_FILE__', () => stopFile.replaceAll("'", "''"));
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive',
        '-EncodedCommand', encoded], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch {
      return { ok: false as const, error: 'Could not launch the Windows speech recognizer' };
    }
    const row: OwnedProcess = { child, owner: event.sender, stopping: false, lineBuffer: '', killTimeout: null, stopFile };
    active = row;
    send(row, { type: 'status', status: 'starting' });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (active !== row) return;
      row.lineBuffer += chunk;
      if (row.lineBuffer.length > 32_768) { stop(row); return; }
      let index = row.lineBuffer.indexOf('\n');
      while (index >= 0) {
        const line = row.lineBuffer.slice(0, index).trim();
        row.lineBuffer = row.lineBuffer.slice(index + 1);
        const parsed = parseDictationEvent(line);
        if (parsed) send(row, parsed);
        index = row.lineBuffer.indexOf('\n');
      }
    });
    child.stderr.resume(); // Avoid a blocked stdout pipe; never log spoken text.
    child.once('error', () => {
      fs.rmSync(row.stopFile, { force: true });
      if (!row.stopping) send(row, { type: 'error', message: 'Windows speech recognition could not start' });
      if (active === row) {
        if (row.killTimeout) clearTimeout(row.killTimeout);
        send(row, { type: 'status', status: 'stopped' });
        active = null;
      }
    });
    child.once('exit', (code, signal) => {
      if (row.killTimeout) clearTimeout(row.killTimeout);
      fs.rmSync(row.stopFile, { force: true });
      if (active !== row) return;
      if (!row.stopping && code !== 0 && signal !== 'SIGTERM')
        send(row, { type: 'error', message: 'Windows speech recognition exited unexpectedly' });
      send(row, { type: 'status', status: 'stopped' });
      active = null;
    });
    event.sender.once('destroyed', () => { if (active === row) stop(row); });
    return { ok: true as const, data: { status: 'starting' as const } };
  });
  ipcMain.handle('dictation:stop', async event => {
    if (!ownWindow(event.sender)) return { ok: false as const, error: 'Dictation is not owned by this window' };
    if (active) stop(active);
    if (local && !local.stopTimeout) {
      recording = null;
      local.stopTimeout = setTimeout(local.end, LOCAL_STOP_GRACE_MS);
      local.stopTimeout.unref();
      local.session.stop();
    }
    return { ok: true as const, data: undefined };
  });
}
