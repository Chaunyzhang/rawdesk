import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, onTestFinished } from 'vitest';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, DomainChanges, RowRef } from '@rawdesk/command-runtime/ports';
import { checkSessionWrite, registerSessionToken, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { MessageAuthor, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { companyAddressFor } from '@rawdesk/organization/preset';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { controls, maxControlIdBytes } from '../../../src/runtime/owner-control.js';
import { companyReaders, groups, readTools, sessionReadContext } from '../../../src/runtime/readers.js';
import { readCompanyView } from '../../../src/runtime/company-views.js';
import type { Start } from '../../../src/runtime/writer-config.js';
import { createSessionTools } from '../../../src/mcp/server.js';
import { mailHandlers, readRoster } from '../../../src/server.js';

export function companyProof() {
  const instance = { deviceId: 'i9-host', instanceId: 'i9-dev' };
  const owner = { source: instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 } satisfies AuthenticatedCaller;
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const create = { method: 'organization.create', protocolMajor: 1, commandId: 'create', target: instance,
    params: { workspace, presetId: 'default' } } as const;
  const company = companyAddressFor(create, owner);
  const directory = mkdtempSync(join(tmpdir(), 'rd-i9-'));
  let db: ReturnType<typeof openCompanyDatabase> | undefined;
  onTestFinished(() => {
    try { db?.close(); } finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const database = db = openCompanyDatabase({ company, path: join(directory, 'company.sqlite'), testSkipFullfsync: true });
  const writer = companyTransactions(database, company, checkSessionWrite);
  const presets = fileURLToPath(new URL('../../../../../presets', import.meta.url));
  const handler = mailHandlers(presets, company, directory);
  expect(execute(writer, create, owner, handler(create.method)).status).toBe('applied');
  const readRow = (ref: RowRef) => {
    const row = database.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> };
  };
  const apply = (changes: DomainChanges) => {
    const commandId = randomUUID();
    writer.commit({ method: 'test.seed', protocolMajor: 1, commandId, target: company, params: {} }, owner, tx => {
      tx.apply(changes);
      return { commandId, status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
  };
  const author = (subjectId: string): MessageAuthor => ({ ...company, kind: 'role', subjectId });
  const caller = (roleId: string) => {
    const token = { role: { ...company, roleId }, execution: instance, tree: { treeId: roleId, launchId: 'i9', treeGeneration: 1 },
      occupancyGeneration: 1, sessionId: roleId, businessId: 'business' };
    const digest = roleId.padEnd(64, '0');
    apply(registerSessionToken(token, digest));
    return sessionCaller({ ...token, tokenDigest: digest, revoked: false });
  };
  const request = (method: string, params: Record<string, unknown>, expectedVersion?: number): WireCommandEnvelope =>
    ({ method, protocolMajor: 1, commandId: randomUUID(), target: company, params,
      ...(expectedVersion === undefined ? {} : { expectedVersion }) });
  const read = snapshotReader(database);
  const context = sessionReadContext(company, async query => read(query));
  const options = { instance, launch: 'i9', endpoint: { instanceId: instance.instanceId, instanceRoot: directory } } as Start;
  const control = controls(options, new SharedArrayBuffer(4 + maxControlIdBytes + 65));
  const unexpected = () => { throw new Error('Unused reader'); };
  const readers = companyReaders(options, control, {
    finalReader: () => ({
      async request(query) {
        if (query.kind !== 'public') throw new Error('Unexpected reader query');
        database.exec('BEGIN');
        try { return readCompanyView(database, { company, readRow }, query); }
        finally { database.exec('ROLLBACK'); }
      },
      close: async () => {},
    }),
    companyReader: unexpected, closeFinalReaders: async () => [],
  });
  const tools = createSessionTools(groups, readTools(readers, context));

  return { database, directory, company, owner, author, caller, apply, request, handler, writer, tools,
    roster: () => readRoster(company, context.company(company.companyId)),
    write: (wire: WireCommandEnvelope, actor: AuthenticatedCaller = owner, command: CommandHandler = handler(wire.method)) =>
      execute(writer, wire, actor, command),
    async query(wire: WireCommandEnvelope, caller: AuthenticatedCaller = owner) {
      const group = groups.find(group => Object.hasOwn(group.operations, wire.method))!;
      expect(group.getValidator()(wire)).toBe(true);
      for await (const result of readers[wire.method]!(wire, { ...context, caller })) return result;
      throw new Error('Query returned no result');
    },
  };
}
