import { describe, expect, it } from 'vitest';
import { QUIET_MARK, QUIET_START_URL, quietEdgeArgs } from '../src/main/gemini-browser.js';

describe('quiet Edge command line', () => {
  it('uses its own profile, loads the extension at start, keeps drawing while covered, and marks its first page', () => {
    const args = quietEdgeArgs('C:\\Users\\pat\\AppData\\Roaming\\app\\gemini-browser', 'C:\\Users\\pat\\AppData\\Roaming\\app\\extension');
    expect(args).toContain('--user-data-dir=C:\\Users\\pat\\AppData\\Roaming\\app\\gemini-browser');
    expect(args).toContain('--load-extension=C:\\Users\\pat\\AppData\\Roaming\\app\\extension');
    // Edge 158 still loads the extension from the command line with this feature off (checked live 2026-12-12).
    expect(args.find(a => a.startsWith('--disable-features='))!.split('=')[1]!.split(',')).toEqual(expect.arrayContaining(['DisableLoadExtensionCommandLineSwitch', 'CalculateNativeWinOcclusion']));
    expect(args).toEqual(expect.arrayContaining(['--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--no-first-run']));
    expect(args.at(-1)).toBe(QUIET_START_URL);
    expect(QUIET_START_URL).toContain(QUIET_MARK);
  });
});

describe('quiet profile extension check', () => {
  it("reads Edge's own files: off while Edge lists a disable reason for the extension's folder, on otherwise", async () => {
    const { promises: fs } = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { quietExtensionOff } = await import('../src/main/gemini-browser.js');
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'gwc-quiet-'));
    const ext = path.join(profile, 'extension');
    await fs.mkdir(path.join(profile, 'Default'), { recursive: true });
    const write = (entry: Record<string, unknown>) => fs.writeFile(path.join(profile, 'Default', 'Secure Preferences'),
      JSON.stringify({ extensions: { settings: { other: { path: 'C:\\elsewhere', disable_reasons: [1] }, ours: { path: ext.toUpperCase(), location: 8, ...entry } } } }));
    // Live 2026-12-12: Edge 158 turned off the extension loaded at start until Developer mode was on.
    await write({ disable_reasons: [16777216] });
    expect(await quietExtensionOff(profile, ext)).toBe(true);
    await write({});
    expect(await quietExtensionOff(profile, ext)).toBe(false);
    await fs.rm(profile, { recursive: true, force: true });
    expect(await quietExtensionOff(profile, ext)).toBe(false);
  });
});

describe("a Gemini message's files", () => {
  it('reads images held as data URLs, and refuses unreadable or oversized ones with their codes', async () => {
    const { readGeminiFilesFrom } = await import('../src/main/session/input-attachments.js');
    const png = Buffer.from('PNGDATA').toString('base64');
    expect(await readGeminiFilesFrom(undefined, [{ name: 'red.png', dataUrl: `data:image/png;base64,${png}` }]))
      .toEqual([{ name: 'red.png', mimeType: 'image/png', base64: png }]);
    await expect(readGeminiFilesFrom(undefined, [{ name: 'x', dataUrl: 'https://example.com/x.png' }])).rejects.toThrow('files-unreadable');
    await expect(readGeminiFilesFrom([{ id: 'nope' }], undefined)).rejects.toThrow('files-unreadable');
    const big = 'A'.repeat(Math.ceil(21 * 1024 * 1024 / 3) * 4);
    await expect(readGeminiFilesFrom(undefined, [{ name: 'big.png', dataUrl: `data:image/png;base64,${big}` }])).rejects.toThrow('files-too-big');
  });
});
