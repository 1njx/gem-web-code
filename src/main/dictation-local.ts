/**
 * On-device dictation: NVIDIA's Parakeet TDT 0.6b v3 (CC-BY-4.0), run by sherpa-onnx (Apache-2.0).
 * No account, key or setting is needed, and audio never leaves this computer.
 *
 * The first microphone click downloads one pinned release of each into the app's data folder. Every
 * file is checked against the size and SHA-256 below before it is used, and nothing runs until all of
 * them match. Until then, and on PCs or languages the model does not cover, Windows dictation is used.
 */
import { utilityProcess, type UtilityProcess } from 'electron';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WorkerReply, WorkerRequest } from './dictation-worker.js';

const MODEL = 'https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/' +
  'ed5d745623472f97cfc2e6c2916ee248798fc5a8/';
export type VoiceAsset = { file: string; url: string; size: number; sha256: string };
const model = (file: string, size: number, sha256: string): VoiceAsset => ({ file, url: MODEL + file, size, sha256 });
export const VOICE_ASSETS: readonly VoiceAsset[] = [
  { file: 'runtime.tgz', url: 'https://registry.npmjs.org/sherpa-onnx-win-x64/-/sherpa-onnx-win-x64-2.0.4.tgz',
    size: 9_321_134, sha256: 'c06fd841b2b3c62b2c4f31b47a5262c4924d30872c2f4b6ba415f8cc40e44cee' },
  model('tokens.txt', 93_939, 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d'),
  model('joiner.int8.onnx', 6_355_277, 'cbd02f3696e9944970111fb439d9c3fd365a80374565f13f2b9c7007d253fc98'),
  model('decoder.int8.onnx', 11_845_274, '0222a86147299d4dee90edf95b6d13827edb42ad8b7c9cf0b2582f030937c0b5'),
  model('encoder.int8.onnx', 652_282_294, '1afbe69c1ffdabee94755f42e4daf1d93549131a3da11356bda84fcef0f2c479')
];
/** The model's languages. Others (Chinese, Japanese, Korean, ...) stay with Windows dictation. */
const LANGUAGES = new Set('bg cs da de el en es et fi fr hr hu it lt lv mt nl pl pt ro ru sk sl sv uk'.split(' '));
/** The loaded model holds about a gigabyte, so its process ends after this long without dictation. */
const IDLE_MS = 10 * 60_000;
/** A download that receives nothing for this long has stalled. */
const STALL_MS = 60_000;

let root: string | null = null;
let fetcher: typeof fetch = fetch;
let language = 'en';
let downloading: Promise<void> | null = null;
let percent = 0;
let watcher: ((state: number | 'failed') => void) | null = null;
/** Set when the model cannot run here; Windows dictation is used for the rest of this run. */
let broken = false;
let worker: UtilityProcess | null = null;
let idle: NodeJS.Timeout | null = null;
let sessions = 0;
let current: { id: number; reply: (message: WorkerReply | { type: 'failed' }) => void } | null = null;

export function initLocalDictation(userData: string, fetchWith: typeof fetch, systemLanguage: string): void {
  root = path.join(userData, 'voice', 'parakeet-v3');
  fetcher = fetchWith;
  language = systemLanguage.slice(0, 2).toLowerCase();
}

export type LocalState = 'unsupported' | 'ready' | 'absent' | 'downloading';
export function localDictationState(platform = process.platform, arch = process.arch): LocalState {
  if (!root || broken || platform !== 'win32' || arch !== 'x64' || !LANGUAGES.has(language)) return 'unsupported';
  if (downloading) return 'downloading';
  return fs.existsSync(path.join(root, 'ready')) ? 'ready' : 'absent';
}

/** Downloads one asset beside its place and renames it in only when size and checksum match. */
export async function downloadVerified(asset: VoiceAsset, target: string, fetchWith: typeof fetch,
  progress: (bytes: number) => void): Promise<void> {
  const abort = new AbortController();
  let stall = setTimeout(() => abort.abort(), STALL_MS);
  const part = `${target}.part`;
  // shortcut: a dropped connection restarts this file; add Range resume if people report it.
  const handle = await fs.promises.open(part, 'w');
  try {
    const response = await fetchWith(asset.url, { signal: abort.signal });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      clearTimeout(stall);
      stall = setTimeout(() => abort.abort(), STALL_MS);
      size += chunk.byteLength;
      if (size > asset.size) throw new Error('larger than expected');
      hash.update(chunk);
      await handle.write(chunk);
      progress(chunk.byteLength);
    }
    if (size !== asset.size || hash.digest('hex') !== asset.sha256) throw new Error('checksum mismatch');
  } catch (error) {
    await handle.close();
    await fs.promises.rm(part, { force: true });
    throw new Error(`Could not download ${asset.file}: ${(error as Error).message}`);
  } finally { clearTimeout(stall); }
  await handle.close();
  await fs.promises.rename(part, target);
}

async function install(directory: string): Promise<void> {
  await fs.promises.mkdir(directory, { recursive: true });
  const total = VOICE_ASSETS.reduce((sum, asset) => sum + asset.size, 0);
  let done = 0;
  const report = (bytes: number): void => {
    done += bytes;
    const next = Math.min(99, Math.floor(done * 100 / total));
    if (next !== percent) watcher?.(percent = next);
  };
  for (const asset of VOICE_ASSETS) {
    const target = path.join(directory, asset.file);
    // A file only has its final name once its checksum matched.
    if ((await fs.promises.stat(target).catch(() => null))?.size === asset.size) report(asset.size);
    else await downloadVerified(asset, target, fetcher, report);
  }
  // Windows' own tar; the archive unpacks to `package\`.
  await promisify(execFile)(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'),
    ['-xzf', path.join(directory, 'runtime.tgz'), '-C', directory], { windowsHide: true });
  await fs.promises.writeFile(path.join(directory, 'ready'), '');
}

/** Starts the download unless it is running; `notify` hears each percent, then 100 or `failed`. */
export function downloadLocalDictation(notify: (state: number | 'failed') => void,
  onError: (error: Error) => void): number {
  watcher = notify;
  if (!downloading && root) {
    percent = 0;
    downloading = install(root).then(
      () => { downloading = null; watcher?.(100); },
      (error: Error) => { downloading = null; onError(error); watcher?.('failed'); });
  }
  return percent;
}

function endWorker(): void {
  if (idle) clearTimeout(idle);
  idle = null;
  worker?.kill();
  worker = null;
}

function startWorker(directory: string): UtilityProcess {
  const threads = Math.max(2, Math.min(8, Math.floor(os.availableParallelism() / 2)));
  const child = utilityProcess.fork(path.join(__dirname, 'dictation-worker.js'),
    [path.join(directory, 'package'), directory, String(threads)], { serviceName: 'Voice recognition' });
  child.on('message', (message: WorkerReply) => { if (current?.id === message.session) current.reply(message); });
  child.once('exit', () => {
    // Ending it ourselves clears `worker` first, so this is a model that would not load or a crash.
    if (worker !== child) return;
    worker = null;
    broken = true;
    current?.reply({ type: 'failed' });
  });
  return child;
}

export type LocalSession = { audio(samples: Float32Array): void; stop(): void; close(): void };
export function openLocalSession(reply: (message: WorkerReply | { type: 'failed' }) => void): LocalSession {
  if (idle) clearTimeout(idle);
  idle = null;
  const id = ++sessions;
  current = { id, reply };
  worker ??= startWorker(root!);
  const post = (message: WorkerRequest): void => { if (current?.id === id) worker?.postMessage(message); };
  // Load the model now rather than when the first audio arrives.
  post({ type: 'audio', session: id, samples: new Float32Array(0) });
  return {
    audio: samples => post({ type: 'audio', session: id, samples }),
    stop: () => post({ type: 'stop', session: id }),
    close: () => {
      if (current?.id !== id) return;
      current = null;
      idle = setTimeout(endWorker, IDLE_MS);
      idle.unref();
    }
  };
}

export function disposeLocalDictation(): void {
  current = null;
  endWorker();
}
