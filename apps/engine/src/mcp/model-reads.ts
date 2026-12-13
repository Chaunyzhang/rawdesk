import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { readSignals } from './read-signals.js';
import { contextView } from './context-view.js';

// Only the public, local status with no handoff selector has a closed set of
// dependencies. Match final-reader's public snapshot, including absent rows.
// Never use the world watermark here: even archiving the read advances it.
export function readRevision(db: DatabaseSync) {
  const round = db.prepare(`SELECT value_json ->> '$.attemptId' AS id FROM current_rows
    WHERE domain='occupancy.current' AND id=?`);
  const revision = db.prepare(`SELECT json_array(
    (SELECT commit_sequence FROM current_rows WHERE domain='occupancy.current' AND id=?),
    (SELECT a.commit_sequence FROM current_rows c JOIN current_rows a
      ON a.domain='occupancy.attempt' AND a.id=(c.value_json ->> '$.attemptId')
      WHERE c.domain='occupancy.current' AND c.id=?),
    (SELECT commit_sequence FROM current_rows WHERE domain='occupancy.dispatch' AND id=?),
    (SELECT commit_sequence FROM current_rows WHERE domain='occupancy.summary' AND id=?),
    (SELECT commit_sequence FROM current_rows WHERE domain='occupancy.mcpServers' AND id=?)
  ) AS stamp`);
  return (caller: string, target?: string) => {
    const attempt = round.get(caller)?.id;
    if (typeof attempt !== 'string') return;
    const stamp = target && revision.get(target, target, target, target, target)?.stamp;
    return { attempt, stamp: typeof stamp === 'string' ? stamp : undefined };
  };
}

type Seen = { token: string; stamp: string | undefined; hash: string; at: number; hinted?: boolean; repeatedAt?: number };
type InFlight = { users: number; loads: Map<string, Promise<unknown>> };
const limit = 512;
const ttl = 90_000;
// Allow one immediate confirmation. Measure from the last reply so alternating
// targets still qualify even when a previous call waited for its full deadline.
const burstMs = 30_000;
// The discovery schema accepts a 30s request. Manual and automatic waits
// share one shorter deadline, including the initial authorized refresh.
const maxWaitMs = 10_000;

function shareable(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !('error' in value) && !('status' in value) && !('remoteOriginal' in value);
}

// Only a public local status has a closed set of dependencies. Never share
// assignments, failures or a receipt tied to another caller's command ID.
async function loadStatus(loads: InFlight['loads'], key: string, load: () => Promise<unknown>) {
  const running = loads.get(key);
  if (running) {
    const shared = await running.catch(() => undefined);
    return shareable(shared) ? shared : load();
  }
  const reading = load();
  loads.set(key, reading);
  try { return await reading; }
  // Include waiters resumed by the same commit, even when the reader's
  // promise resolved synchronously just before the notification.
  finally { queueMicrotask(() => loads.delete(key)); }
}

// No transcripts or credentials retained. A new round, changed target,
// explicit full read or cache eviction always allows a fresh answer.
export function modelReads(revision: ReturnType<typeof readRevision>, now = () => performance.now()) {
  const signals = readSignals();
  const seen = new Map<string, Seen>();
  const pending = new Map<string, InFlight>();
  return {
    observe: signals.observe,
    forget(token: string) {
      pending.delete(token);
      signals.forget(token);
      for (const [key, entry] of seen) if (entry.token === token) seen.delete(key);
    },
    async read(wire: WireCommandEnvelope, session: SessionToken, load: () => Promise<unknown>, waitMs?: number,
      active?: (token: string) => boolean, fullResult = false): Promise<unknown> {
      const roleId = wire.method === 'occupancy.status' ? wire.target.roleId : undefined;
      const assignmentId = wire.method === 'assignments.read' ? wire.params.assignmentId : undefined;
      const caller = session.role.roleId;
      const token = session.tokenDigest;
      const present = (raw: unknown) => fullResult ? raw : contextView(wire, raw, session.role);
      if (active && !active(token)) throw localFailure('ACCESS_DENIED', wire.commandId);
      const first = revision(caller, roleId);
      if (!first) {
        const raw = await load();
        if (active && !active(token)) throw localFailure('ACCESS_DENIED', wire.commandId);
        return present(raw);
      }
      const { attempt } = first;
      // Key validated addresses by value, including when the model reorders fields.
      const { deviceId, instanceId, worldId } = wire.target;
      const query = JSON.stringify([token, attempt, wire.method, deviceId, instanceId, worldId, wire.target.roleId, assignmentId]);
      // A diagnostic can wait on an earlier summary. Its refresh must not
      // consume a change for a subsequent summary or reset the hint budget.
      const key = fullResult ? query + ':full' : query;
      const entry = seen.get(key) ?? (fullResult ? seen.get(query) : undefined);
      const time = now();
      const repeat = waitMs === undefined && active && entry?.repeatedAt !== undefined && time - entry.repeatedAt <= burstMs;
      // Refresh at the hard TTL even in an ongoing burst. Only a confirmed
      // identical answer can carry the backoff and its one-time hint forward.
      const prior = entry && (time - entry.at < ttl || repeat) ? entry : undefined;
      const duration = waitMs !== undefined ? Math.min(waitMs, maxWaitMs)
        : repeat && prior?.stamp === first.stamp ? maxWaitMs : 0;
      const target = roleId ? 'role:' + roleId : 'job:' + assignmentId;
      const group = pending.get(token) ?? { users: 0, loads: new Map<string, Promise<unknown>>() };
      pending.set(token, group);
      group.users++;
      const recheck = () => {
        const current = revision(caller, roleId);
        if (pending.get(token) !== group || current?.attempt !== attempt || (active && !active(token)))
          throw localFailure('ACCESS_DENIED', wire.commandId);
        return current;
      };
      // Register before any async read. Keep this call's baseline even if an
      // immediate diagnostic reads the new state before our wake runs.
      const watch = duration && active && prior ? signals.watch(session, target, duration, attempt) : undefined;
      try {
        let current = first;
        let waited = false;
        let same = prior;
        for (;;) {
          // A matching public status stamp can skip a pre-wait read, but an
          // explicit original always needs a fresh result, even on timeout.
          const needOriginal = fullResult && (!watch || waited);
          if (needOriginal || !same || !roleId || !current.stamp || current.stamp !== same.stamp || time - same.at >= ttl) {
            // Visibility of assignment deliveries and attachments can change
            // without a version bump. Authorize again both before and after waiting.
            const previous = seen.get(key);
            const raw = roleId && current.stamp
              ? await loadStatus(group.loads, JSON.stringify([query, current.stamp]), load) : await load();
            const after = recheck();
            // Hash the authorized assignment before projecting. Older deliveries,
            // clipped text and attachment visibility can change independently.
            // Status summaries can skip hashing the entire hidden launch prompt.
            const snapshot = roleId ? present(raw) : raw;
            if (!shareable(snapshot)) return snapshot;
            if (after.stamp !== current.stamp || (!roleId && !waited && watch?.settled)) {
              // An assignment has no reliable stamp. If the signal raced its
              // first read, recheck once even if that result already changed.
              if (!watch || waited) return present(raw);
              waited = true;
              current = after;
              continue;
            }
            const { commitSequence: _watermark, ...content } = snapshot;
            const hash = createHash('sha256').update(JSON.stringify(content)).digest('base64');
            const equal = same?.hash === hash;
            const latest = seen.get(key);
            const next: Seen = { ...(equal && same), token, stamp: current.stamp, hash, at: now() };
            // An earlier read may finish after a newer one. Never roll the
            // cache back, and only count a burst once for equivalent readers.
            if (latest === previous) {
              seen.delete(key);
              if (seen.size >= limit) seen.delete(seen.keys().next().value!);
              seen.set(key, next);
            }
            if (!equal || needOriginal) return roleId ? snapshot : present(raw);
            same = latest !== previous && latest?.hash === hash && latest.stamp === current.stamp ? latest : next;
          }
          if (watch && !waited) {
            await watch.ready;
            current = recheck();
            waited = true;
            continue;
          }
          const hint = !same.hinted;
          same.hinted = true;
          if (waitMs === undefined) same.repeatedAt = now();
          return { view: 'unchanged', roleId, assignmentId,
            ...(hint && { next: '来信会唤醒。短时重复查询可等更新最多 10 秒。立即查用 tools_call(waitMs=0)，原文用 fullResult=true' }) };
        }
      } finally {
        watch?.close();
        if (--group.users === 0 && pending.get(token) === group) pending.delete(token);
      }
    },
  };
}
