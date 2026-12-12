import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentResetCredits } from '@rawdesk/contracts/harness';

type Option = NonNullable<AgentResetCredits['options']>[number];
type Grant = {
  id: string; resets_left: number; ends_at?: string | null; usable_now?: boolean; paused?: boolean;
  gives_back_weekly?: boolean; type?: string; clears?: string[];
};

function kindOf(grant: Grant): Option['kind'] {
  if (grant.gives_back_weekly) return 'fable';
  if (grant.type === 'session' || grant.type === 'weekly' || grant.type === 'full') return grant.type;
  const session = grant.clears?.includes('five_hour');
  const weekly = grant.clears?.some(window => window !== 'five_hour');
  return session && !weekly ? 'session' : weekly && !session ? 'weekly' : 'full';
}

function usable(grant: Grant, now: number) {
  if (!grant || typeof grant.id !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(grant.id) ||
      !Number.isSafeInteger(grant.resets_left) || grant.resets_left < 0 || grant.paused || grant.usable_now !== true ||
      grant.clears !== undefined && !Array.isArray(grant.clears)) return false;
  if (grant.ends_at == null) return true;
  if (typeof grant.ends_at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(grant.ends_at)) return false;
  const [year, month, day] = grant.ends_at.slice(0, 10).split('-').map(Number);
  return Date.parse(grant.ends_at) > now && day! <= new Date(Date.UTC(year!, month!, 0)).getUTCDate();
}

export async function readResetCredits(configDir: string, version: string, platform = process.platform): Promise<AgentResetCredits | undefined> {
  if (platform === 'darwin') return;
  try {
    const signal = AbortSignal.timeout(10000);
    const file = await readFile(join(configDir, '.credentials.json'), { encoding: 'utf8', signal });
    const token = JSON.parse(file).claudeAiOauth?.accessToken?.trim();
    if (!token) return;
    const response = await fetch('https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1', {
      signal, redirect: 'error', headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20',
        'user-agent': `claude-cli/${version} (external, cli)` },
    });
    if (!response.ok) return;
    const { cedar_ember: credits } = await response.json() as {
      cedar_ember?: { eligible: boolean; grants?: Grant[]; next_grant_id?: string | null };
    };
    if (credits?.eligible !== true) return;
    const now = Date.now();
    const grants = (credits.grants ?? []).filter(grant => usable(grant, now));
    const next = grants.find(grant => grant.id === credits.next_grant_id);
    if (!next) return { availableCount: 0 };
    const options: Option[] = [];
    for (const kind of ['session', 'weekly', 'fable', 'full'] as const) {
      const group = grants.filter(grant => grant.resets_left && kindOf(grant) === kind);
      const first = group[0];
      if (first) options.push({ kind, creditId: first.id, availableCount: group.reduce((count, grant) => count + grant.resets_left, 0),
        ...(first.ends_at && { expiresAt: new Date(first.ends_at).toISOString() }) });
    }
    return { availableCount: grants.reduce((count, grant) => count + grant.resets_left, 0), nextCreditId: next.id,
      ...(next.ends_at && { nextExpiresAt: new Date(next.ends_at).toISOString() }), options };
  } catch { return; }
}
