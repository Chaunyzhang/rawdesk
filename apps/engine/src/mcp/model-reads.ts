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

type Seen = { token: string; stamp: string | undefined; hash: string; at: number; hinted?: boolean };
const limit = 512;
const ttl = 90_000;

// No transcripts or credentials retained. A new round, changed target,
// explicit full read or cache eviction always allows a fresh answer.
export function modelReads(revision: ReturnType<typeof readRevision>, now = Date.now) {
  const signals = readSignals();
  const seen = new Map<string, Seen>();
  const loads = new Map<string, Promise<unknown>>();
  return {
    observe: signals.observe,
    forget(token: string) {
      signals.forget(token);
      for (const [key, entry] of seen) if (entry.token === token) seen.delete(key);
    },
    async read(wire: WireCommandEnvelope, session: SessionToken, load: () => Promise<unknown>, waitMs = 0,
      active?: (token: string) => boolean): Promise<unknown> {
      if (!waitMs || !active) return snapshot(wire, session, load);
      const target = wire.method === 'occupancy.status' ? 'role:' + wire.target.roleId : 'job:' + wire.params.assignmentId;
      // Arm before the asynchronous read to include commits racing the snapshot.
      const attempt = revision(session.role.roleId)?.attempt;
      const watch = signals.watch(session, target, waitMs, attempt);
      try {
        const result = await snapshot(wire, session, load);
        if (!result || typeof result !== 'object' || !('view' in result) || result.view !== 'unchanged') return result;
        await watch.ready;
        if (!active(session.tokenDigest) || revision(session.role.roleId)?.attempt !== attempt)
          throw localFailure('ACCESS_DENIED', wire.commandId);
        return snapshot(wire, session, load);
      } finally { watch.close(); }
    },
  };

  async function snapshot(wire: WireCommandEnvelope, session: SessionToken, load: () => Promise<unknown>) {
    const roleId = wire.method === 'occupancy.status' ? wire.target.roleId : undefined;
    const assignmentId = wire.method === 'assignments.read' ? wire.params.assignmentId : undefined;
    const current = revision(session.role.roleId, roleId);
    if (!current) return contextView(wire, await load(), session.role);
    const token = session.tokenDigest;
    const key = JSON.stringify([token, current.attempt, wire.method, wire.target, wire.params]);
    const prior = seen.get(key);
    const recent = prior && now() - prior.at < ttl ? prior : undefined;
    // Return the guidance once per unchanged run, including after an explicit wait.
    const unchanged = (entry: Seen) => {
      const hint = !entry.hinted;
      entry.hinted = true;
      return { view: 'unchanged', roleId, assignmentId,
        ...(hint && { next: '等交货可结束本轮，来信唤醒。诊断用 waitMs，重读用 fullResult=true' }) };
    };
    if (current.stamp && recent?.stamp === current.stamp) return unchanged(recent);

    // Assignment visibility depends on grants, corrections and attachments.
    // Always run that authorized reader, even on an identical request.
    // Parallel requests for the same public status share a single load until that revision changes.
    // Never share an error or a receipt tied to another command ID.
    const loadKey = roleId && current.stamp ? JSON.stringify([key, current.stamp]) : undefined;
    if (loadKey) {
      const running = loads.get(loadKey);
      if (running) {
        const shared = await running.catch(() => undefined);
        if (shared && typeof shared === 'object' && !('error' in shared) && !('status' in shared) && !('remoteOriginal' in shared))
          return contextView(wire, shared, session.role);
      }
    }
    const reading = load();
    if (loadKey) loads.set(loadKey, reading);
    let raw: unknown;
    try { raw = await reading; }
    finally { if (loadKey && loads.get(loadKey) === reading) loads.delete(loadKey); }
    const result = contextView(wire, raw, session.role);
    if (!result || typeof result !== 'object' || 'error' in result || 'status' in result || 'remoteOriginal' in result)
      return result;
    const { commitSequence: _watermark, ...content } = result as Record<string, unknown>;
    const hash = createHash('sha256').update(JSON.stringify(content)).digest('base64');
    const after = revision(session.role.roleId, roleId);
    if (!after || after.attempt !== current.attempt || after.stamp !== current.stamp) return result;
    const equal = recent?.hash === hash;
    seen.delete(key);
    if (seen.size >= limit) seen.delete(seen.keys().next().value!);
    const entry: Seen = { token, stamp: after.stamp, hash, at: equal ? recent.at : now(), hinted: equal && !!recent?.hinted };
    seen.set(key, entry);
    return equal ? unchanged(entry) : result;
  }
}
