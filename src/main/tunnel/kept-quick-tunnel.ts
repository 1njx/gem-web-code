/**
 * A quick tunnel that outlives the app (2026-12-13). Every restart or update used to get a new
 * trycloudflare address: a Gemini turn calling the app's tools at that moment failed, and Gemini's
 * apps pointed at the old address until they were added again, minutes later. Now the running
 * cloudflared is left running at quit and noted here; the next start takes it over, listening on the
 * same local port with the same path tokens, so the address never changes. It runs from a copy outside
 * the install folder, because an update replaces that folder's files.
 *
 * It is started detached (Node otherwise puts it in a job object Windows ends with the app) and writes
 * its output to a log file instead of the app's pipes (live 2026-12-13).
 *
 * shortcut: Windows only, the one platform tried live; on macOS and Linux check that quitting leaves
 * its process group running before turning it on there.
 */
import { promises as fs } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { terminateProcessTree } from '../exec.js';
import { logInfo } from '../logger.js';

export interface KeptQuickTunnel {
  pid: number;
  /** The trycloudflare hostname. Not a secret on its own: every path on it ends in a secret token. */
  host: string;
  /** The local origin cloudflared forwards to, e.g. http://127.0.0.1:51234. */
  origin: string;
  /** cloudflared's own metrics address (127.0.0.1:port), which names its quick tunnel's hostname. */
  metrics: string;
  at: number;
}

const keptSchema = z.object({
  pid: z.number().int().positive(),
  host: z.string().regex(/^[a-z0-9-]+\.trycloudflare\.com$/),
  origin: z.string().regex(/^http:\/\/127\.0\.0\.1:\d{2,5}$/),
  metrics: z.string().regex(/^127\.0\.0\.1:\d{2,5}$/),
  at: z.number().positive(),
}).strict();

export const keepQuickTunnelSupported = (): boolean => process.platform === 'win32';

/** A loopback port free right now, for cloudflared's metrics server. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

/** The hostname the cloudflared serving these metrics tunnels to, or null when nothing answers. */
export async function quickTunnelHost(metrics: string, timeoutMs = 2000): Promise<string | null> {
  try {
    const res = await fetch(`http://${metrics}/quicktunnel`, { signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json().catch(() => null) as { hostname?: unknown } | null;
    return res.ok && typeof body?.hostname === 'string' && body.hostname ? body.hostname : null;
  } catch {
    return null;
  }
}

/** The tunnel the last run left, when it still runs with the address it had; the note is dropped otherwise. */
export async function readKeptQuickTunnel(file: string): Promise<KeptQuickTunnel | null> {
  let kept: KeptQuickTunnel;
  try {
    kept = keptSchema.parse(JSON.parse(await fs.readFile(file, 'utf8')));
  } catch {
    await fs.rm(file, { force: true }).catch(() => {});
    return null;
  }
  if (await quickTunnelHost(kept.metrics) === kept.host) return kept;
  await fs.rm(file, { force: true }).catch(() => {});
  return null;
}

/**
 * Ends a kept tunnel nobody takes over and drops its note. Its process is ended only while its own
 * metrics still name its hostname, so a process id Windows gave to something else is never touched.
 */
export async function forgetKeptQuickTunnel(file: string, kept: KeptQuickTunnel | null): Promise<void> {
  if (kept && await quickTunnelHost(kept.metrics) === kept.host) {
    await terminateProcessTree(kept.pid).catch(() => {});
    logInfo('quick tunnel from the last run ended: not taken over');
  }
  await fs.rm(file, { force: true }).catch(() => {});
}

export async function noteKeptQuickTunnel(file: string, kept: KeptQuickTunnel): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(keptSchema.parse(kept)), 'utf8');
}

/**
 * The cloudflared to run for a tunnel that may outlive the app: a copy in binDir, named by size and
 * time so an updated cloudflared gets its own. Older copies are removed unless still running. Falls
 * back to the shipped one when the copy cannot be made.
 */
export async function keptBinary(binary: string, binDir: string): Promise<string> {
  try {
    const stat = await fs.stat(binary);
    const name = `cloudflared-${stat.size}-${Math.floor(stat.mtimeMs)}${path.extname(binary)}`;
    const target = path.join(binDir, name);
    await fs.mkdir(binDir, { recursive: true });
    if ((await fs.stat(target).catch(() => null))?.size !== stat.size) {
      await fs.copyFile(binary, `${target}.part`);
      await fs.rename(`${target}.part`, target);
    }
    for (const other of await fs.readdir(binDir)) {
      // A copy still running is locked on Windows and stays.
      if (other !== name && other.startsWith('cloudflared-')) await fs.rm(path.join(binDir, other), { force: true }).catch(() => {});
    }
    return target;
  } catch {
    return binary;
  }
}
