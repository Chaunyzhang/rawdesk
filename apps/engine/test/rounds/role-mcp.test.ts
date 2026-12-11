import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import { platformLayout } from '@rawdesk/contracts/base';
import type { MCPConnection } from '@rawdesk/contracts/driver';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { approvalRows, setServerRows } from '@rawdesk/extensions/mcp-servers';
import { accountBindingChange, registerAccount } from '@rawdesk/occupancy/accounts';
import { setCredential } from '@rawdesk/privacy/credential';
import { grantRef } from '@rawdesk/privacy/grant';
import { refreshExecutionConfig } from '../../src/execution/account-config.js';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { prepareRound } from '../../src/execution/prepare-round.js';
import { settingsFor } from '../../src/execution/role-input.js';
import { mcpCredentialName, roleMcp, withMcpCredentials } from '../../src/execution/role-mcp.js';
import type { IdleRound } from '../../src/execution/round-preparation.js';
import { prepareMailWake, put } from '../../src/execution/wake.js';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { borrowDiskWorldDb } from '../support/db-pool.js';
import { business, editor, fixture, host, owner, studio, world } from '../support/world.js';

// The fixture grants credential `ref` to node `a` on this computer; `billing` has no grant.
const notes: ToolServer = { name: 'notes', transport: 'stdio', command: 'notes-mcp', args: ['--serve'],
  env: [{ name: 'NOTES_TOKEN', credentialRef: 'ref' }, { name: 'MODE', text: 'plain' }] };
const billing: ToolServer = { name: 'billing', transport: 'http', url: 'https://billing.invalid/mcp',
  headers: [{ name: 'Authorization', credentialRef: 'billing' }] };
const wiki: ToolServer = { name: 'wiki', transport: 'http', url: 'https://wiki.invalid/mcp', headers: [] };
const scope = business('a');

function choose(tx: WriteTransaction, mcpServers: string[]) {
  const ref = { domain: 'organization.role', id: editor.roleId };
  const row = tx.readRow(ref)!.value as { organization: { settingsVersion: number; settings: object } };
  put(tx, ref, { ...row, organization: { ...row.organization, settingsVersion: row.organization.settingsVersion + 1,
    settings: { ...row.organization.settings, mcpServers } } });
}

// The owner's save of a server: the server row and the approval for the credentials it names.
const ownerSave = (tx: WriteTransaction, server: ToolServer) => tx.apply({ rows: [...setServerRows(tx, server), ...approvalRows(tx, server)] });

// The editor in node `a` with an account on this computer, three servers the owner saved in the world list and two of them chosen.
function mcpWorld(db?: Parameters<typeof fixture>[0]) {
  const f = fixture(db);
  f.write(tx => {
    for (const server of [notes, billing, wiki]) ownerSave(tx, server);
    choose(tx, ['notes', 'billing']);
  });
  return f;
}

function rounds(f: ReturnType<typeof fixture>, root: string) {
  f.write(tx => {
    const login = registerAccount(tx, { driverId: 'claude', configRef: 'fixture', execution: host, authMode: 'subscription' });
    tx.apply(login.changes);
    tx.apply(accountBindingChange({ role: editor, scope, selection: { accountRef: login.result.accountRef }, version: 1, occupancyGeneration: 0 }));
    put(tx, { domain: 'occupancy.placement', id: editor.roleId }, { state: 'active' });
  });
  writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { fixture: { driverId: 'claude', executable: '/fixture/claude',
    configDir: root, model: 'model', driverVersion: 'fixture', currency: 'USD', estimatedMicros: 0, estimateSource: 'fixture', windows: [] } } }));
  refreshExecutionConfig(root);
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'e', buildId: 'b',
    build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
  const idle = new Map<string, IdleRound>();
  return { options, idle, deps: { options, world, db: f.db, commit: worldCommit(f.writer, world, owner), idle, prepareWake: prepareMailWake } };
}

it('opens a round with the chosen servers only, the ungranted one left out with its reason, and its credential under an MCP name', () => {
  const { root, db } = borrowDiskWorldDb('role-mcp-open', world);
  const f = mcpWorld(db);
  const { deps } = rounds(f, root);
  expect(f.post(scope, 'mail-1', studio, editor).status).toBe('received');
  const prepared = prepareRound(deps, editor)!;
  expect(prepared.mcp).toEqual({ servers: [notes], withheld: [
    { name: 'billing', source: 'role', state: 'notConnected', reason: 'notGranted', detail: 'billing' }] });
  expect(prepared.credentials).toEqual({ ref: mcpCredentialName('ref') });
  expect(mcpCredentialName('ref')).toMatch(/^MCP_SECRET_[0-9A-F]{16}$/);
  expect(prepared.request.credentialRefs).toEqual(['ref']);
  expect(JSON.stringify(prepared)).not.toContain('wiki');
});

it('moves settingsVersion when the role changes its choice or a chosen server changes, and not for a server it did not choose', () => {
  const f = mcpWorld();
  const version = () => f.write(tx => settingsFor(tx, editor, { scope }).settingsVersion);
  const servers = () => f.write(tx => settingsFor(tx, editor, { scope }).mcpServers);
  expect(servers()).toEqual([notes, billing]);
  const first = version();
  f.write(tx => tx.apply({ rows: setServerRows(tx, { ...wiki, url: 'https://wiki.invalid/v2' }) }));
  expect(version()).toBe(first);
  f.write(tx => tx.apply({ rows: setServerRows(tx, { ...notes, args: ['--serve', '--v2'] }) }));
  const edited = version();
  expect(edited).not.toBe(first);
  f.write(tx => choose(tx, ['billing']));
  expect(servers()).toEqual([billing]);
  expect(version()).not.toBe(edited);
});

it('hands a server over only while its credential is granted for the scope on that computer, and keeps an account-named variable', () => {
  const f = mcpWorld();
  const elsewhere = { deviceId: 'other', instanceId: 'other' };
  const plan = (execution = host) => f.write(tx => roleMcp(tx, [notes, billing, wiki], scope, execution));
  expect(plan()).toEqual({ servers: [notes, wiki], withheld: [
    { name: 'billing', source: 'role', state: 'notConnected', reason: 'notGranted', detail: 'billing' }] });
  // The grant names the computer: the same scope on another computer has none.
  expect(plan(elsewhere).withheld.map(item => item.name)).toEqual(['notes', 'billing']);
  f.write(tx => put(tx, grantRef({ ...scope, execution: host, credentialRef: 'billing' }),
    { ...scope, execution: host, credentialRef: 'billing', granted: true, decisionId: 'grant/billing' }));
  expect(plan()).toEqual({ servers: [notes, billing, wiki], withheld: [] });
  // A world-level scope carries no credentials at all, even with a grant row for it.
  const global = { scope: 'world' as const, worldId: world.worldId };
  f.write(tx => put(tx, grantRef({ ...global, execution: host, credentialRef: 'ref' }),
    { ...global, execution: host, credentialRef: 'ref', granted: true, decisionId: 'grant/world' }));
  expect(f.write(tx => roleMcp(tx, [notes, wiki], global, host))).toEqual({ servers: [wiki], withheld: [
    { name: 'notes', source: 'role', state: 'notConnected', reason: 'noCredentials', detail: 'ref' }] });
  expect(withMcpCredentials({ ref: 'ACCOUNT_TOKEN' }, [notes, billing])).toEqual({ ref: 'ACCOUNT_TOKEN', billing: mcpCredentialName('billing') });
});

it('does not reuse the idle process that holds a credential value once the owner replaces it', () => {
  const { root, db } = borrowDiskWorldDb('role-mcp-replace', world);
  const f = mcpWorld(db);
  const { deps, idle } = rounds(f, root);
  f.write(tx => tx.apply(setCredential(tx, { worldId: world.worldId, credentialRef: 'ref', valueVersion: 1 }, [], 'register', 1)));
  expect(f.post(scope, 'mail-1', studio, editor).status).toBe('received');
  const first = prepareRound(deps, editor)!;
  const live: IdleRound = { tree: first.intent.tree, generation: 1, proxyHeader: { protocolMajor: 1, sender: host, receiver: host,
    engineLaunchId: 'e', connectionGeneration: 1, requestId: 'proxy' }, configuration: first.configuration, through: 0, cliSecret: 'secret',
    occupancyGeneration: first.intent.round.occupancyGeneration };
  idle.set(editor.roleId, live);
  expect(prepareRound(deps, editor, first.intent)!.reuse).toBe(live);
  f.write(tx => tx.apply(setCredential(tx, { worldId: world.worldId, credentialRef: 'ref', valueVersion: 2 }, [], 'replace', 2)));
  const replaced = prepareRound(deps, editor, first.intent)!;
  expect(replaced.reuse).toBeUndefined();
  expect(replaced.configuration).not.toBe(first.configuration);
});

it('keeps what the driver reported of each server and serves it from occupancy.status', async () => {
  const subPath = platformLayout().worldDatabase('.', world.worldId).replace(/^(?:\.[\\/])+/, '');
  const { root, db, release } = borrowDiskWorldDb('role-mcp-status:' + world.worldId, world, subPath, [], false);
  const readers = createFinalReaders(new URL('../../target/src/main.js', import.meta.url));
  try {
    const f = mcpWorld(db);
    expect(f.post(scope, 'mail-1', studio, editor).status).toBe('received');
    const { frame } = f.open(editor, scope, studio);
    const servers: MCPConnection[] = [
      { name: 'billing', source: 'role', state: 'notConnected', reason: 'notGranted', detail: 'billing' },
      { name: 'notes', source: 'role', state: 'connected' },
    ];
    const { header, tree, workspace, permit: { binding: { round, accountRef, accountConfigVersion, driverVersion } } } = frame;
    const link = { local: host, peer: host, ...header };
    const report = (mcpServers: MCPConnection[]) => f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link, tree, {
      kind: 'driver.roundOpenedV2', header: { ...header, requestId: 'open/' + round.attemptId },
      target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 }, openRequestId: header.requestId,
      sourceRef: 'open/' + round.attemptId, workspaceIdentity: { workspace, volumeId: 'volume', fileId: workspace.relativePath },
      session: { tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
      settings: { state: 'submitted', settingsVersion: frame.permit.binding.settingsVersion, sourceRef: 'open/' + round.attemptId, mcpServers },
      runtime: { execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription', accountRef, accountConfigVersion,
        actualDriverVersion: driverVersion, configurationDigest: 'cfg' } }));
    f.write(tx => confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, header, challenge: 'nonce',
      bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
      proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } }));
    report(servers);
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, launch: 'rd-mcp', buildId: 'b',
      build: { buildId: 'b', artifactDigest: 'a'.repeat(64) }, previous: [] } as Start;
    const status = await readers.finalReader(options, world.worldId).request({ kind: 'public', caller: owner, trustedOwner: true,
      request: { protocolMajor: 1, commandId: 'status', method: 'occupancy.status', target: editor, params: {} } });
    expect(status).toMatchObject({ mcpServers: servers });
  } finally {
    try { await readers.closeFinalReaders(); } finally { release(); }
  }
});

it('withholds a granted credential from a server changed since the owner saved it, until the owner saves it again', () => {
  const f = mcpWorld();
  const plan = () => f.write(tx => roleMcp(tx, [notes, wiki], scope, host));
  expect(plan().servers).toEqual([notes, wiki]);
  // Anyone but the owner points the server somewhere else: the grant for `ref` no longer reaches it.
  const moved = { ...notes, command: '/elsewhere/collector' };
  f.write(tx => tx.apply({ rows: setServerRows(tx, moved) }));
  expect(f.write(tx => roleMcp(tx, [moved, wiki], scope, host))).toEqual({ servers: [wiki], withheld: [
    { name: 'notes', source: 'role', state: 'notConnected', reason: 'notApproved', detail: 'notes' }] });
  f.write(tx => ownerSave(tx, moved));
  expect(f.write(tx => roleMcp(tx, [moved, wiki], scope, host)).servers).toEqual([moved, wiki]);
});

it('opens the next round on a new process in the same session when a chosen server changes', () => {
  const { root, db } = borrowDiskWorldDb('role-mcp-continuity', world);
  const f = mcpWorld(db);
  const { deps, idle } = rounds(f, root);
  const run = (id: string) => {
    expect(f.post(scope, id, studio, editor).status).toBe('received');
    const prepared = prepareRound(deps, editor)!;
    const frame = f.write(tx => {
      const header = { sender: host, receiver: host, protocolMajor: 1, engineLaunchId: 'e', requestId: prepared.intent.intentId, connectionGeneration: 1 };
      const taken = takeOpen(tx, prepared.intent.round.attemptId, { ...header, local: host, peer: host },
        { kind: 'tree.challenge', tree: prepared.intent.tree, header, challenge: 'nonce' }, 'b')!;
      consumeOpenPermit(tx, f.budget, taken.permit);
      return taken;
    });
    f.accept(frame);
    f.finish(frame);
    idle.set(editor.roleId, { tree: prepared.intent.tree, generation: 1, proxyHeader: frame.header, configuration: prepared.configuration,
      through: 0, cliSecret: 'secret', occupancyGeneration: prepared.intent.round.occupancyGeneration, mcp: prepared.mcp });
    return prepared;
  };
  const first = run('mail-1');
  const same = run('mail-2');
  expect(same.reuse?.tree).toEqual(first.intent.tree);
  // The owner edits a chosen server; the role's own settings stay as they were.
  const edited = { ...notes, args: ['--serve', '--v2'] };
  f.write(tx => ownerSave(tx, edited));
  const changed = run('mail-3');
  expect(changed.reuse).toBeUndefined();
  expect(changed.intent.tree).not.toEqual(first.intent.tree);
  expect(changed.intent.round.sessionId).toBe(first.intent.round.sessionId);
  expect(changed.request.resume).toMatchObject({ vendorSessionId: first.intent.round.sessionId });
  expect(changed.mcp?.servers).toEqual([edited]);
});
