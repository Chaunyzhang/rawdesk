import type { DatabaseSync } from 'node:sqlite';

// Prepare lazily so diagnostics never delay opening a world or fail its startup.
export function writerGauges(db: DatabaseSync, closing: () => boolean, clock = Date.now) {
  let pages: ReturnType<DatabaseSync['prepare']> | undefined;
  let free: typeof pages;
  let size: typeof pages;
  let pending: typeof pages;
  let revision: typeof pages;
  let previous: { local: number; external: number } | undefined;
  let firstSeen = new Map<string, number>();
  let oldest = Infinity;
  return {
    db() {
      if (closing()) return;
      const pageSize = Number((size ??= db.prepare('PRAGMA page_size')).get()!.page_size);
      const pageCount = Number((pages ??= db.prepare('PRAGMA page_count')).get()!.page_count);
      const freelistPages = Number((free ??= db.prepare('PRAGMA freelist_count')).get()!.freelist_count);
      return { freelistPages, pages: pageCount, allocatedBytes: pageCount * pageSize, freeBytes: freelistPages * pageSize };
    },
    backlog() {
      if (closing()) return;
      const now = clock();
      // Small queues only need the partial index. For large ones, distinguish direct
      // writes here (total_changes) from writes by other connections (data_version).
      // Read the stamp before scanning so a concurrent commit cannot go unnoticed.
      const stamp = firstSeen.size < 256 ? undefined : (revision ??= db.prepare(
        'SELECT total_changes() AS local, data_version AS external FROM pragma_data_version',
      )).get() as typeof previous;
      if (!previous || !stamp || previous.local !== stamp.local || previous.external !== stamp.external) {
        const live = new Map<string, number>();
        let min = Infinity;
        pending ??= db.prepare("SELECT id FROM current_rows WHERE domain='wakeups.mail' AND value_json ->> '$.status'='pending'");
        for (const { id } of pending.iterate()) {
          const key = String(id);
          // No timestamp is stored for a pending wakeup. Age starts at first observation.
          const at = firstSeen.get(key) ?? now;
          live.set(key, at);
          min = Math.min(min, at);
        }
        firstSeen = live;
        oldest = min;
        previous = stamp;
      }
      return { pendingMail: firstSeen.size, oldestMailAgeMs: firstSeen.size ? now - oldest : 0 };
    },
  };
}
