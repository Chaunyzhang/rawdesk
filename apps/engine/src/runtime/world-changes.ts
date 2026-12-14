import { once } from 'node:events';
import { watch } from 'node:fs';
import { join } from 'node:path';
import { BroadcastChannel } from 'node:worker_threads';
import type { WorldChange } from '@rawdesk/contracts/base';
import type { WorldCommit } from '@rawdesk/sqlite-store/writer';
import type { ReadWorld } from './world-runtime.js';

// This is a hint for an authenticated owner. No row values or user content leave the writer.
type Hint = Pick<WorldChange, 'areas' | 'roleIds'> & { sequence?: number };
// Instance-level supervisor changes are independent of any one world's transaction cursor.
const inventory = new EventTarget();
export function inventoryChanged(message: unknown) {
  const event = message as { kind?: string; area?: string } | null;
  if (event?.kind === 'inventoryChanged' && (event.area === 'accounts' || event.area === 'catalog'))
    inventory.dispatchEvent(new Event(event.area));
}

export function changeChannel(launch: string, worldId: string) {
  return new BroadcastChannel(launch + '/' + worldId + '/desktopChanges');
}

export function committedAreas(change: WorldCommit): Hint {
  const areas = new Set<string>();
  const roles = new Set<string>();
  let everyRole = false;
  function add(...keys: string[]) { for (const key of keys) areas.add(key); }
  function mark(domain: string, id: string, value?: Record<string, unknown>) {
    if (domain === 'notifications.settings') return add('notifications');
    if (domain.startsWith('organization.') || domain.startsWith('privacy.') ||
      domain.startsWith('devices.') || domain.startsWith('session.')) return add('all');
    if (domain.startsWith('budget.')) return add('usage', 'manage');
    if (domain.startsWith('owner-inbox.') || domain.startsWith('approvals.')) return add('inbox', 'manage', 'chat');
    if (domain.startsWith('assignments.') || domain.startsWith('artifacts.') || domain.startsWith('workspaces.'))
      return add('tasks', 'chat', 'manage', 'inbox');
    if (domain.startsWith('conversations.') || domain.startsWith('memory.')) return add('chat', 'inbox', 'tasks', 'manage');
    if (domain.startsWith('wakeups.')) return add('manage', 'chat', 'inbox', 'tasks');
    if (domain.startsWith('occupancy.') || domain.startsWith('execution.')) {
      add('status', 'manage', 'chat', 'tasks', 'inbox');
      if (domain === 'occupancy.current' || /[Aa]ccount|[Bb]inding|[Ll]ogin/.test(domain)) add('bindings');
      const role = domain === 'occupancy.current' || domain === 'occupancy.dispatch' ||
        domain === 'occupancy.summary' || domain === 'occupancy.mcpServers' ? id :
        (value?.binding as { round?: {role?: {roleId?: string}} } | undefined)?.round?.role?.roleId;
      if (role && roles.size < 256) roles.add(role);
      else everyRole = true;
      return;
    }
    add('all');
  }
  for (const { ref, next } of change.rows.values()) mark(ref.domain, ref.id, next.value);
  for (const ref of change.deleted) mark(ref.domain, ref.id);
  if (change.hasEvents) add('chat', 'inbox', 'manage', 'tasks');
  // These maintenance transactions can change mail visibility directly in SQL.
  // Keep any broader scope (e.g. device changes) inferred from their explicit rows.
  if (change.method === 'memory.reconcilePending' || change.method === 'envelope.delete')
    add('chat', 'inbox', 'tasks', 'manage');
  if (!areas.size) add('all');
  return { sequence: change.sequence, areas: areas.has('all') ? ['all'] : [...areas],
    ...(!everyRole && roles.size && { roleIds: [...roles] }) };
}

// Install listeners before the initial snapshot. A slow reader only retains one bounded union.
// On a skipped sequence or reconnect the client must reauthorize and reread its active projections.
export async function* worldChanges(world: ReadWorld, engineLaunchId: string, worldId: string, root: string,
  signal: AbortSignal): AsyncGenerator<WorldChange> {
  const channel = changeChannel(engineLaunchId, worldId);
  let waiting = new AbortController();
  let position = -1;
  let through = -1;
  let firstBuffered: number | undefined;
  const areas = new Set<string>();
  const roles = new Set<string>();
  let everyRole = false;
  const merge = (hint: Hint) => {
    if (hint.sequence !== undefined) {
      if (hint.sequence <= through) return;
      if (position < 0) firstBuffered ??= hint.sequence;
      if (through >= 0 && through + 1 !== hint.sequence) areas.add('all');
      through = hint.sequence;
    }
    for (const area of hint.areas) areas.add(area);
    if (hint.areas.includes('status') && !hint.roleIds?.length) everyRole = true;
    for (const id of hint.roleIds ?? []) {
      if (roles.size < 256) roles.add(id);
      else everyRole = true;
    }
    waiting.abort();
  };
  channel.onmessage = ({ data }) => merge(data as Hint);
  const directory = new AbortController();
  for (const area of ['accounts', 'catalog'])
    inventory.addEventListener(area, () => merge({ areas: [area] }), { signal: directory.signal });
  let lost = false;
  const disconnect = () => { lost = true; waiting.abort(); };
  let accounts: ReturnType<typeof watch> | undefined;
  function observeAccounts() {
    accounts?.close();
    try {
      accounts = watch(join(root, 'agent-accounts'), { persistent: false }, (_, name) => {
        if (!name || name === 'settings.json' || name === 'automatic') merge({ areas: ['accounts'] });
      });
      accounts.on('error', disconnect);
    } catch (error) {
      // The directory is created on first use. The parent watcher below handles that transition.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') disconnect();
    }
  }
  try {
    // Supervisor snapshots are replaced atomically. Watch the parent, not the old inode.
    const files = watch(root, { persistent: false, signal: directory.signal }, (_, name) => {
      if (!name || name === 'agent-accounts') {
        observeAccounts();
        merge({ areas: ['accounts'] });
      }
      if (!name || ['execution.json', 'agent-models.json'].includes(name))
        merge({ areas: ['catalog'] });
      if (!name || name === 'plugins') merge({ areas: ['plugins'] });
    });
    files.on('error', disconnect);
    observeAccounts();
    const snapshot = await world.read({ head: true });
    if (!snapshot.installed) return;
    position = snapshot.watermark;
    if (firstBuffered !== undefined && firstBuffered > position + 1) areas.add('all');
    through = Math.max(position, through);
    yield { engineLaunchId, worldId, commitSequence: position, afterSequence: position, areas: ['snapshot'] };
    while (!signal.aborted && !lost) {
      if (!areas.size) {
        await once(AbortSignal.any([signal, waiting.signal]), 'abort');
        continue;
      }
      waiting = new AbortController();
      const frame = { worldId, engineLaunchId, afterSequence: position, commitSequence: through,
        areas: areas.has('all') ? ['all', ...[...areas].filter(a => a === 'plugins' || a === 'catalog' || a === 'accounts')] : [...areas],
        ...(!everyRole && roles.size && { roleIds: [...roles] }) };
      position = through;
      roles.clear();
      areas.clear();
      everyRole = false;
      yield frame;
    }
  } finally {
    accounts?.close();
    directory.abort();
    channel.close();
  }
}
