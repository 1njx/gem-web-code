import { execFile } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { findPowerShell } from './exec.js';
import { logInfo, logWarn } from './logger.js';

/**
 * Gemini's own quiet Edge window (Windows).
 *
 * Gemini only moves on in a tab that is drawn, so the app used to bring the person's Edge to the front
 * for each message and each "add the app in Gemini", which pulled them out of whatever they were
 * watching (2026-12-12). Instead the app runs a separate Edge with its own profile, kept behind the
 * other windows and never activated:
 * - Edge's own occlusion check is off (CalculateNativeWinOcclusion), so a covered window still draws;
 * - the extension is loaded at start (--load-extension, still accepted by Edge 158 with
 *   DisableLoadExtensionCommandLineSwitch off, checked live 2026-12-12), so Developer mode never matters;
 * - the first page carries QUIET_MARK, from which that copy of the extension knows it is the quiet one.
 * The person signs in to Google there once; the app shows the window only while it is signed out.
 */

/** In the first page's address: the extension in this profile reports itself as the quiet one. */
export const QUIET_MARK = 'gwc-quiet=1';
export const QUIET_START_URL = `https://gemini.google.com/app?${QUIET_MARK}`;

export function edgeExecutable(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]
    .filter((dir): dir is string => !!dir)
    .map(dir => path.join(dir, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  return candidates.find(file => existsSync(file)) ?? null;
}

/** The command line of the quiet Edge: its own profile folder, the extension, and drawing while covered. */
export function quietEdgeArgs(profileDir: string, extensionDir: string, url = QUIET_START_URL): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    `--load-extension=${extensionDir}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch,CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling',
    '--no-first-run',
    '--no-default-browser-check',
    url,
  ];
}

/**
 * Starts the quiet Edge minimized, then shows it behind every other window without activating it, and
 * gives the focus back to the window that had it. `show` instead brings it to the front (to sign in).
 * An Edge already running with this profile only takes the address (a new tab) and is placed the same way.
 */
const PLACE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @"
using System; using System.Runtime.InteropServices;
public class GwcQuiet {
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr p);
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool f);
[DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);
}
"@
$profile = $env:GWC_PROFILE
$before = [GwcQuiet]::GetForegroundWindow()
# The browser process of this profile owns the window (renderers have none).
function Find-Window {
  $ids = Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($profile) -and -not $_.CommandLine.Contains('--type=') } | ForEach-Object { $_.ProcessId }
  foreach ($id in $ids) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if ($p -and $p.MainWindowHandle -ne 0) { return $p } }
  return $null
}
function To-Front($w) {
  $fg = [GwcQuiet]::GetWindowThreadProcessId([GwcQuiet]::GetForegroundWindow(), [IntPtr]::Zero); $me = [GwcQuiet]::GetCurrentThreadId()
  [void][GwcQuiet]::AttachThreadInput($me, $fg, $true); [GwcQuiet]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [GwcQuiet]::keybd_event(0x12,0,2,[UIntPtr]::Zero)
  [void][GwcQuiet]::ShowWindow($w, 9); [void][GwcQuiet]::SetForegroundWindow($w)
  [void][GwcQuiet]::AttachThreadInput($me, $fg, $false)
}
$edge = Find-Window
# Started only when not running: an address handed to a running Edge opens one more tab each time.
if (-not $edge -and $env:GWC_LAUNCH -eq '1') {
  $argv = $env:GWC_ARGS | ConvertFrom-Json
  Start-Process -FilePath $env:GWC_EDGE -ArgumentList ($argv | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -WindowStyle Minimized | Out-Null
  for ($i = 0; $i -lt 60 -and -not $edge; $i++) { Start-Sleep -Milliseconds 250; $edge = Find-Window }
}
if (-not $edge) { 'result:no-window'; exit 0 }
$window = $edge.MainWindowHandle
if ($env:GWC_SHOW -eq '1') { To-Front $window; 'result:shown'; exit 0 }
if ($env:GWC_DEVMODE -eq '1') {
  # Edge turns off an extension loaded at start while its Developer mode is off (live 2026-12-12): turned
  # on in this profile's own extensions page. A narrow window keeps the switch behind "Extensions menu".
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
  To-Front $window
  Start-Sleep -Milliseconds 400
  if ([GwcQuiet]::GetForegroundWindow() -ne $window) { 'result:not-in-front' } else {
    if (-not $edge.MainWindowTitle.StartsWith('Extensions')) {
      [System.Windows.Forms.SendKeys]::SendWait('^t'); Start-Sleep -Milliseconds 500
      [System.Windows.Forms.SendKeys]::SendWait('edge://extensions{ENTER}')
    }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($window)
    $toggleable = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::IsTogglePatternAvailableProperty), $true
    function Find-Named([string]$name, [int]$ms, [bool]$toggle) {
      $named = New-Object System.Windows.Automation.PropertyCondition ([System.Windows.Automation.AutomationElement]::NameProperty), $name
      $cond = if ($toggle) { New-Object System.Windows.Automation.AndCondition $named, $toggleable } else { $named }
      for ($end = (Get-Date).AddMilliseconds($ms); (Get-Date) -lt $end; Start-Sleep -Milliseconds 250) { $f = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond); if ($f) { return $f } }
      return $null
    }
    $dev = Find-Named 'Developer mode' 6000 $true
    if (-not $dev) {
      $menu = Find-Named 'Extensions menu' 1000 $false
      if ($menu) { ([System.Windows.Automation.InvokePattern]$menu.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern)).Invoke(); $dev = Find-Named 'Developer mode' 4000 $true }
    }
    if (-not $dev) { 'result:no-developer-mode-switch' } else {
      $pattern = [System.Windows.Automation.TogglePattern]$dev.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern)
      'developer-mode:' + $pattern.Current.ToggleState
      if ($pattern.Current.ToggleState -ne 'On') { $pattern.Toggle(); Start-Sleep -Milliseconds 1500 }
      if (Find-Named 'Developer mode' 1000 $true) { [System.Windows.Forms.SendKeys]::SendWait('^w') }
      'result:developer-mode-on'
    }
  }
}
# SW_SHOWNOACTIVATE, then the bottom of the z-order: SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE.
[void][GwcQuiet]::ShowWindow($window, 4)
[void][GwcQuiet]::SetWindowPos($window, [IntPtr]1, 0, 0, 0, 0, 0x13)
if ([GwcQuiet]::GetForegroundWindow() -eq $window -and $before -ne [IntPtr]::Zero -and $before -ne $window) { [void][GwcQuiet]::SetForegroundWindow($before) }
'result:behind'
`;

function runPlace(env: Record<string, string>): Promise<string> {
  const shell = findPowerShell();
  if (process.platform !== 'win32' || !shell) return Promise.resolve('result:not-windows');
  return new Promise(resolve => {
    execFile(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PLACE_SCRIPT],
      { windowsHide: true, timeout: 45_000, env: { ...process.env, ...env } },
      (error, stdout) => {
        const lines = String(stdout ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => /^[a-z-]+:/.test(line));
        resolve(lines.length ? lines.join(', ') : `result:failed ${error?.message.slice(0, 160) ?? 'no output'}`);
      });
  });
}

/**
 * Whether the quiet profile has the extension from `extensionDir` turned off (Edge's own files, read only).
 * shortcut: the Default profile only; the quiet Edge never makes another.
 */
export async function quietExtensionOff(profileDir: string, extensionDir: string): Promise<boolean> {
  const wanted = path.resolve(extensionDir).toLowerCase();
  for (const file of ['Secure Preferences', 'Preferences']) {
    let settings: unknown;
    try {
      settings = (JSON.parse(await fs.readFile(path.join(profileDir, 'Default', file), 'utf8')) as { extensions?: { settings?: unknown } })?.extensions?.settings;
    } catch {
      continue;
    }
    for (const entry of Object.values((settings && typeof settings === 'object' ? settings : {}) as Record<string, { path?: unknown; disable_reasons?: unknown; state?: unknown }>)) {
      if (typeof entry?.path !== 'string' || path.resolve(entry.path).toLowerCase() !== wanted) continue;
      const reasons = entry.disable_reasons;
      return (typeof reasons === 'number' && reasons !== 0) || (Array.isArray(reasons) && reasons.length > 0) || entry.state === 0;
    }
  }
  return false;
}

/** Developer mode is turned on in the quiet profile at most this often; each try shows the window a moment. */
export const DEVMODE_RETRY_MS = 10 * 60_000;
let devModeTriedAt = -Infinity;

/**
 * Starts the quiet Edge behind every window, or places the running one there. When Edge turned the
 * extension off in that profile, Developer mode is turned on in its own extensions page first: the
 * person agreed to that (2026-12-11), and it is the app's own profile, never theirs.
 */
export async function startQuietEdge(profileDir: string, extensionDir: string, now = Date.now()): Promise<string> {
  const edge = edgeExecutable();
  if (!edge) return 'result:no-edge';
  const env = { GWC_LAUNCH: '1', GWC_EDGE: edge, GWC_PROFILE: profileDir, GWC_ARGS: JSON.stringify(quietEdgeArgs(profileDir, extensionDir)) };
  let result = await runPlace(env);
  if (await quietExtensionOff(profileDir, extensionDir) && now - devModeTriedAt >= DEVMODE_RETRY_MS) {
    devModeTriedAt = now;
    result = await runPlace({ ...env, GWC_DEVMODE: '1' });
  }
  (result.endsWith('result:behind') ? logInfo : logWarn)(`gemini browser: started the quiet Edge (${result})`);
  return result;
}

/** Sends the running quiet Edge behind every window (after the person signed in there). */
export async function hideQuietEdge(profileDir: string): Promise<string> {
  const result = await runPlace({ GWC_PROFILE: profileDir });
  logInfo(`gemini browser: signed in; the quiet Edge goes behind the other windows again (${result})`);
  return result;
}

/** Brings the quiet Edge to the front, for the person to sign in to Google there. */
export async function showQuietEdge(profileDir: string): Promise<string> {
  const result = await runPlace({ GWC_SHOW: '1', GWC_PROFILE: profileDir });
  logInfo(`gemini browser: showing the quiet Edge to sign in (${result})`);
  return result;
}
