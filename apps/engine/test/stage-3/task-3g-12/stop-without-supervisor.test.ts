import type { BroadcastChannel } from 'node:worker_threads';
import { expect, it, onTestFinished, vi } from 'vitest';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import * as transport from '../../../src/execution/broker.js';
import { ingestInterventionReport } from '../../../src/execution/intervene.js';
import type { roundControls } from '../../../src/execution/round-control.js';
import { ingestSubagentReport, sessionResources } from '../../../src/execution/subagent-reports.js';
import { put } from '../../../src/execution/wake.js';
import { workCommands } from '../../../src/execution/work-commands.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { editor, execution, fixture, host, link, opened, owner, world } from '../task-21/fixture.js';

// A colleague with no organization link to editor asks to stop one of editor's vendor children.
// The caller is any authenticated same-world role. The parent round, the original child,
// the connection generation and the driver's measured capability still pick the target.
function childRound() {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const { round, tree, permit, budget, launch } = opened(f);
  const header = (requestId: string) => ({ ...launch.header, sender: execution, receiver: host, requestId });
  const session = { tree, driverLaunchId: 'fixture-driver', vendorInstanceId: 'vendor' };
  const target = { round, vendorSessionId: 'vendor', vendorConnectionGeneration: 1 };
  const runtime = { execution, authMode: 'subscription' as const, accountRef: permit.binding.accountRef,
    accountConfigVersion: permit.binding.accountConfigVersion, driverId: 'codex', platform: process.platform, configurationDigest: 'cfg',
    actualHostBuild: 'build', actualDriverVersion: '1', actualExecutableVersion: '1' };
  f.write(tx => ingestInterventionReport(f.db, tx, budget, link, tree, { kind: 'driver.roundOpenedV2', header: header('opened'),
    target, session, runtime, openRequestId: launch.header.requestId, sourceRef: 'raw/open',
    workspaceIdentity: { workspace: launch.workspace, volumeId: 'fixture', fileId: '.' } }));
  f.write(tx => put(tx, { domain: 'execution.hostCommands', id: tree.launchId }, { tree, driverLaunchId: session.driverLaunchId, link,
    capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: true,
      accountProbe: false, accountIdentityAnchor: false } }));
  f.write(tx => ingestSubagentReport(f.db, tx, budget, link, tree, { kind: 'driver.subagent', session, target,
    header: header('child'), child: { taskId: 'native-child', taskGeneration: 1 }, event: 'start', sourceRef: 'raw/child' }));
  const { subagentId } = sessionResources(f.db, round.sessionId)[0]!;
  const broker = vi.spyOn(transport, 'broker');
  onTestFinished(() => broker.mockRestore());
  broker.mockImplementation(async (_options, payload) => {
    const action = (payload as { peerExecution?: { action?: string } }).peerExecution?.action;
    if (action === 'childStopMeasurement') return { feature: 'subagent.independentStop', state: 'supported', sourceRef: 'measured', runtime };
    if (action === 'execute') return { state: 'vendorAccepted', sourceRef: 'accepted' };
    throw new Error('Unexpected host call ' + action);
  });
  const options = { launch: link.engineLaunchId, instance: host } as Parameters<typeof roundControls>[0]['options'];
  const work = workCommands({ options, world, db: f.db, writer: f.writer, commit: worldCommit(f.writer, world, owner),
    committed: { postMessage: vi.fn() } as unknown as BroadcastChannel, liveControls: new Map(), schedule() {},
    mutations: new Map(), artifactStore: {} as never, decisionsChanged() {} });
  const stop = (caller: Parameters<NonNullable<ReturnType<typeof work.handlers.get>>>[1], commandId: string) =>
    work.handlers.get('occupancy.stopSubagent')!({ method: 'occupancy.stopSubagent', protocolMajor: 1, commandId,
      target: editor, params: { parent: target, subagentId } }, caller);
  return { f, tree, stop, broker };
}

function roleCaller(role: RoleAddress, tree: SessionToken['tree']) {
  return sessionCaller({ tokenDigest: 'digest-' + role.roleId, role, sessionId: 'session-' + role.roleId, execution: host, tree,
    scope: 'world', worldId: role.worldId, revoked: false, occupancyGeneration: 1 });
}

it('lets an unlinked same-world role stop one vendor child, and refuses a role from another world', async () => {
  const { f, tree, stop, broker } = childRound();
  const colleague = { ...world, roleId: 'colleague' };
  f.write(tx => f.configure(tx, colleague, { scope: 'world', worldId: world.worldId }, '同事', 1));
  expect(f.db.prepare(`SELECT 1 FROM current_rows WHERE domain='organization.role'
    AND json_array_length(value_json, '$.organization.values.relations') > 0`).all()).toEqual([]);

  await expect(stop(roleCaller({ ...colleague, worldId: 'other' }, tree), 'stop-stranger')).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(broker.mock.calls.map(([, payload]) => (payload as { peerExecution: { action: string } }).peerExecution.action))
    .toEqual(['childStopMeasurement']);

  const receipt = await stop(roleCaller(colleague, tree), 'stop-colleague');
  expect(receipt).toMatchObject({ status: 'applied', result: { impact: 'childOnly', state: 'requested', sourceRef: 'accepted' } });
  expect(broker.mock.calls.at(-1)![1]).toMatchObject({ peerExecution: { action: 'execute',
    frame: { intent: { kind: 'stopSubagent', child: { taskId: 'native-child', taskGeneration: 1 } } } } });
});
