import type { SnapshotPosition, WorldAddress } from '@rawdesk/contracts/base';

type Page<T> = { rows: T[]; position: SnapshotPosition };
type Result<T> = Page<T> | 'denied' | undefined;

// Only the owner's unfiltered lists use this cache. The head must be read and authorized every time.
// The cursor contains the snapshot watermark and the last returned item, never the caller's credentials.
export class InboxPages<T> {
  private previous?: { key: string; rows: T[] };

  async read(world: WorldAddress, page: (cursor?: string) => Promise<Result<T>>): Promise<T[] | undefined> {
    const head = await page();
    if (head === 'denied') {
      delete this.previous;
      return [];
    }
    if (!head) return;
    const { position, rows } = head;
    const { target, connectionGeneration, watermark } = position;
    let cursor = position.nextCursor;
    if (cursor === undefined) {
      delete this.previous;
      return rows;
    }
    const cacheable = target?.worldId === world.worldId && target.deviceId === world.deviceId &&
      target.instanceId === world.instanceId && Number.isSafeInteger(connectionGeneration) && Number.isSafeInteger(watermark);
    const key = JSON.stringify([world.deviceId, world.instanceId, world.worldId, connectionGeneration, watermark, cursor]);
    if (cacheable && this.previous?.key === key) return this.previous.rows;
    const all = [...rows];
    const seen = new Set<string>();
    while (cursor !== undefined) {
      if (seen.has(cursor)) return;
      seen.add(cursor);
      const next = await page(cursor);
      if (next === 'denied') {
        delete this.previous;
        return [];
      }
      if (!next) return;
      const pos = next.position;
      if (cacheable && (pos.watermark !== watermark || pos.connectionGeneration !== connectionGeneration ||
          pos.target?.worldId !== world.worldId || pos.target.deviceId !== world.deviceId ||
          pos.target.instanceId !== world.instanceId)) return;
      all.push(...next.rows);
      cursor = pos.nextCursor;
    }
    if (cacheable) this.previous = { key, rows: all };
    return all;
  }
}
