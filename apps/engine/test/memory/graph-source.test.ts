import { expect, it } from 'vitest';
import type { GraphParams } from '@rawdesk/contracts/original';
import { getValidator } from '@rawdesk/contracts/original/validate';
import { originalRecord } from '@rawdesk/memory/originals';
import { readOriginalGraph } from '@rawdesk/search-views/original-links';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';

it('opens the authorized original by the chat source and its exact holder', () => {
  const holder = { deviceId: 'desk', instanceId: 'dev' };
  const target = { ...holder, worldId: 'studio' };
  const source = { holder, sourceId: 'mail-1' };
  const record = originalRecord({ ...source, role: { ...target, roleId: 'worker' }, kind: 'message',
    author: { ...target, kind: 'owner', subjectId: 'owner' }, body: '原话。', scope: 'node', worldId: target.worldId, scopeId: 'biz',
    occurredAtMs: 1, commandId: 'send-1', conversationId: 'owner/worker' });
  const request = { protocolMajor: 1, method: 'memory.graph' as const, target, commandId: 'read' };
  const valid = getValidator();
  const db = openWorldDatabase({ world: target, path: ':memory:' });
  try {
    db.prepare("INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES ('memory.original',?,1,?,1)")
      .run(record.recordId, JSON.stringify(record));
    const read = (params: GraphParams, allowed = true) => {
      const wire = { ...request, params };
      expect(valid(wire)).toBe(true);
      return readOriginalGraph(db, wire, { canRead: () => allowed, canFollow: () => true }, 1);
    };
    expect(read({ source })).toMatchObject({ status: 'ok', items: [record], position: { filter: { source } } });
    expect(read({ recordId: record.recordId }).items).toEqual([record]);
    expect(read({ source: { ...source, holder: { ...holder, instanceId: 'other' } } }).items).toEqual([]);
    expect(read({ source }, false).items).toEqual([]);
    expect(valid({ ...request, params: { source, recordId: record.recordId } })).toBe(false);
  } finally {
    db.close();
  }
});
