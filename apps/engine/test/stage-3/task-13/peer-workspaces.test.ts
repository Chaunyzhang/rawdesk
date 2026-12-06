import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { expect, it, vi } from 'vitest';
import { workspaceCommands, workspaceReaders } from '../../../src/execution/peer-workspaces.js';
import { broker } from '../../../src/execution/broker.js';

vi.mock('../../../src/execution/broker.js', async original => ({
  ...await original<typeof import('../../../src/execution/broker.js')>(),
  broker: vi.fn(),
}));

const local = { deviceId: 'desk', instanceId: 'station' };
const remote = { deviceId: 'remote', instanceId: 'holder' };
const company = { ...local, companyId: 'studio' };
const location = { holder: remote, rootId: 'drafts', relativePath: '.' };
const owner = { principal: 'owner' as const, source: local, sourceGeneration: 1, subjectId: 'owner' };
const seat = { ...company, roleId: 'editor' };
const role = { principal: 'role' as const, source: local, sourceGeneration: 4, subjectId: 'editor',
  session: { role: seat, execution: local, occupancyGeneration: 4 } as SessionToken };
const signal = new AbortController().signal;
const options = { instance: local } as Parameters<typeof workspaceReaders>[0];

function request(method: string, params: Record<string, unknown>, commandId = 'call'): WireCommandEnvelope {
  return { method, params, commandId, target: remote, protocolMajor: 1 };
}

it('binds Git graph to the unique owner company and an H-26 read to the authenticated role company', async () => {
  const readers = workspaceReaders(options);
  const selected = vi.fn();
  const position = { snapshotId: 'snapshot', target: remote, filter: {}, watermark: 1, connectionGeneration: 3, complete: true };
  vi.mocked(broker).mockReset().mockResolvedValueOnce({ position, repository: location, commits: [] })
    .mockResolvedValueOnce({ position, directory: { volumeId: '1', fileId: '2' }, entries: [] });
  const graph = request('workspaces.gitGraph', location);
  const find = request('workspaces.find', { under: location, query: 'draft', match: 'name' });
  const query = async (wire: WireCommandEnvelope, caller: typeof owner | typeof role, companyIds: string[]) =>
    (await readers[wire.method]!(wire, { caller, signal, companyIds, company: selected })[Symbol.asyncIterator]().next()).value;
  await expect(query(graph, owner, ['studio', 'another']))
    .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'workspace.company' } });
  expect(broker).not.toHaveBeenCalled();
  expect(await query(graph, owner, ['studio'])).toMatchObject({ repository: location });
  expect(await query(find, role, ['studio', 'another'])).toMatchObject({ position });
  expect(selected.mock.calls).toEqual([['studio'], ['studio']]);
  expect(vi.mocked(broker).mock.calls.map(([, payload]) => payload)).toEqual([
    { workspaces: { companyId: 'studio', wire: graph, occurrence: undefined } },
    { workspaces: { companyId: 'studio', wire: find, occurrence: undefined } },
  ]);
});

it('records a role write intent before dispatch and reconciles unknown into a durably replayed conflict', async () => {
  const db = openCompanyDatabase({ path: ':memory:', company });
  const commands = new Map(workspaceCommands(options, company, companyTransactions(db, company), new Map()));
  const identity = { volumeId: '1', fileId: '2' };
  const current = { location: { ...location, relativePath: 'draft.txt' }, identity, version: 2, digest: 'a'.repeat(64) };
  const proposed = { ...current, location: { ...current.location, relativePath: 'draft-conflict.txt' }, version: 3, digest: 'b'.repeat(64) };
  const wire = request('workspaces.write', { location: current.location, parent: identity, base: current,
    writeMode: 'replace', bytesBase64: 'YQ==' });
  const unknown = { commandId: wire.commandId, state: 'unknown', reason: 'PUBLICATION_UNCONFIRMED' };
  const conflict = { commandId: wire.commandId, state: 'conflict', current, proposed };
  const action = (domain: string) => db.prepare('SELECT version,value_json FROM current_rows WHERE domain=?').get(domain);
  const occurrences: string[] = [];
  try {
    vi.mocked(broker).mockReset().mockImplementation(async (_options, payload) => {
      const route = (payload as { workspaces: { wire: WireCommandEnvelope; companyId: string; occurrence: string } }).workspaces;
      expect(route.wire).toEqual(wire);
      expect(route.companyId).toBe(company.companyId);
      expect(action('workspaces.action')).toBeDefined();
      occurrences.push(route.occurrence);
      return (occurrences.length === 1 ? unknown : conflict) as never;
    });
    expect(await commands.get('workspaces.write')!(wire, role)).toMatchObject({ status: 'received', result: unknown });
    expect(JSON.parse(String(action('workspaces.fileAction')!.value_json)).receipt.state).toBe('unknown');
    const final = await commands.get('workspaces.write')!(wire, role);
    expect(final).toMatchObject({ status: 'applied', result: conflict });
    expect(await commands.get('workspaces.write')!(wire, role)).toEqual(final);
    expect(action('workspaces.fileAction')).toMatchObject({ version: 2 });
    expect(JSON.parse(String(action('workspaces.fileAction')!.value_json)).receipt).toMatchObject({ state: 'conflict', current, proposed });
    expect(occurrences).toHaveLength(2);
    expect(new Set(occurrences).size).toBe(1);
  } finally { db.close(); }
});
