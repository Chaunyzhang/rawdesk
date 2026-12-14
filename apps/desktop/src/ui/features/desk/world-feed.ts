import type { WorldChange } from '@rawdesk/contracts/base';
import type { RuntimeApi } from '../../../preload/desk.js';

// The UI may still be reading an older projection. Keep only the union since that read.
export function mergeWorldChanges(prior: WorldChange | undefined, next: WorldChange): WorldChange {
  if (!prior) return next;
  if (next.engineLaunchId !== prior.engineLaunchId || next.worldId !== prior.worldId ||
      prior.commitSequence !== next.afterSequence) return { ...next, areas: ['all', 'catalog', 'plugins'] };
  const areas = [...new Set([...prior.areas, ...next.areas])];
  const scoped = (frame: WorldChange) => !frame.areas.includes('status') || !!frame.roleIds?.length;
  const roles = new Set([...(prior.roleIds ?? []), ...(next.roleIds ?? [])]);
  const merged: WorldChange = { worldId: next.worldId, engineLaunchId: next.engineLaunchId,
    commitSequence: next.commitSequence, afterSequence: prior.afterSequence, areas };
  if (scoped(prior) && scoped(next) && roles.size && roles.size <= 256) merged.roleIds = [...roles];
  return merged;
}

export class WorldFeed {
  ready = false;
  private token?: object;
  private cancel?: () => void;
  private pending?: WorldChange;
  private legacy = false;
  take() {
    const batch = this.pending;
    delete this.pending;
    return batch;
  }
  reset() {
    delete this.token;
    delete this.pending;
    this.ready = this.legacy = false;
    this.cancel?.();
    delete this.cancel;
  }
  listen(api: RuntimeApi | undefined, id: string, wake: () => void, lost: () => void) {
    if (!api?.followWorld || this.token || this.legacy) return;
    const token = this.token = {};
    this.cancel = api.followWorld(id, value => {
      if (token !== this.token || value.worldId !== id) return;
      this.ready = true;
      this.pending = mergeWorldChanges(this.pending, value);
      wake();
    }, error => {
      if (token !== this.token) return;
      this.legacy = error?.code === 'PROTOCOL_UNSUPPORTED' || error?.code === 'INVALID_ARGUMENT';
      this.ready = false;
      delete this.token;
      delete this.pending;
      delete this.cancel;
      lost();
    });
  }
}
