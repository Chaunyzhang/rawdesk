import { expect, it, vi } from 'vitest';
import { agentPaths } from '../../../src/agent-discovery.js';
import { startAgentInventory } from '../../../src/agent-inventory.js';

it('keeps drive letters, quoted Path entries and the official Windows native payloads', () => {
  const { candidates, configDir } = agentPaths('codex', { platform: 'win32', home: 'C:\\Users\\Agent',
    env: { Path: 'relative; "D:\\CLI Tools" ;D:\\npm', LOCALAPPDATA: 'D:\\Local' }, arch: 'arm64' });
  expect([...candidates][0]).toBe('D:\\CLI Tools\\codex.exe');
  expect(candidates).toContain('D:\\npm\\node_modules\\@openai\\codex-win32-arm64\\vendor\\aarch64-pc-windows-msvc\\codex\\codex.exe');
  expect(candidates).toContain('D:\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe');
  expect(configDir).toBe('C:\\Users\\Agent\\.codex');
});

it.each(['darwin', 'linux'] as const)('uses POSIX paths for %s', platform => {
  const { candidates, configDir } = agentPaths('codex', { platform, home: '/home/a',
    env: { PATH: 'relative: /custom/bin :/next', CODEX_HOME: '/custom/config' } });
  expect([...candidates][0]).toBe('/custom/bin/codex');
  expect(candidates).toContain('/home/a/.local/bin/codex');
  expect(candidates).toContain('/home/a/.npm-global/bin/codex');
  expect(candidates.has('/opt/homebrew/bin/codex')).toBe(platform === 'darwin');
  expect(candidates.has('/Applications/Codex.app/Contents/Resources/codex')).toBe(platform === 'darwin');
  expect(configDir).toBe('/custom/config');
});

it('retries an unsuccessful initial scan on the next list and logs its original cause', async () => {
  const error = Error('test discovery failure');
  const discover = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce([]);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const inventory = startAgentInventory('', '', { deviceId: 'd', instanceId: 'i' }, new AbortController().signal, discover);
    await expect(inventory.list()).rejects.toBe(error);
    await expect(inventory.list()).resolves.toMatchObject({ agents: [] });
    expect(log).toHaveBeenCalledWith('Local agent inventory', error);
  } finally { log.mockRestore(); }
});
