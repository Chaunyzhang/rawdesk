import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readResetCredits } from '../../src/claude-credits.js';

it('reads only usable Claude reset grants, skipping macOS and treating failed reads as absent', async () => {
  const config = mkdtempSync(join(tmpdir(), 'rawdesk-credit-'));
  const grant = { id: 'credit', usable_now: true, resets_left: 2, clears: ['five_hour'] };
  const request = vi.fn().mockResolvedValueOnce(Response.json({ cedar_ember: { eligible: true, next_grant_id: grant.id,
    grants: [grant, { ...grant, paused: true }, { ...grant, ends_at: '2020-01-01T00:00:00Z' }] } })).mockRejectedValue(Error());
  vi.stubGlobal('fetch', request);
  try {
    writeFileSync(join(config, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'fixture' } }));
    expect(await readResetCredits(config, '1.2.3', 'darwin')).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    expect(await readResetCredits(config, '1.2.3', 'linux')).toEqual({ availableCount: 2, nextCreditId: 'credit',
      options: [{ kind: 'session', creditId: 'credit', availableCount: 2 }] });
    expect(request).toHaveBeenCalledWith('https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1',
      expect.objectContaining({ headers: { authorization: 'Bearer fixture', 'anthropic-beta': 'oauth-2025-04-20',
        'user-agent': 'claude-cli/1.2.3 (external, cli)' }, signal: expect.any(AbortSignal) }));
    expect(await readResetCredits(config, '1.2.3', 'linux')).toBeUndefined();
  } finally { vi.unstubAllGlobals(); rmSync(config, { recursive: true, force: true }); }
});
