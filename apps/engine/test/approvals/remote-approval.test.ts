import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { grantRef } from '@rawdesk/privacy/grant';
import { trustRef } from '@rawdesk/privacy/device-trust';
import type { ManagedToolSource } from '@rawdesk/system-integrations/git/managed-tools';
import { world, host, editor } from '../stage-2/task-4/fixture.js';
import { put } from '../../src/execution/wake.js';
import { launchRef, type Launch, type PeerRoute } from '../../src/execution/peer-placement.js';
import * as transport from '../../src/execution/broker.js';
import { approvalWorld } from '../stage-3/task-19/world.js';

it.each(['approve twice', 'expire', 'reject', 'disconnect before release', 'lose result', 'revoked credential', 'interrupt', 'stale observation', 'invalid request', 'git tool result', 'vendor tool result'])(
  'commits and settles only the original request when asked to %s', async scenario => {
    const root = mkdtempSync(join(tmpdir(), 'rd-decision-'));
    const remoteRoot = join(root, 'executor'), localRoot = join(root, 'world');
    mkdirSync(remoteRoot); mkdirSync(localRoot);
    const permissions = vi.fn(), otherPermissions = vi.fn();
    const controls = new Map([[editor.roleId, { attemptId: 'attempt', permissions, drive: () => undefined }],
      ['other', { attemptId: 'other', permissions: otherPermissions, drive: () => undefined }]]);
    const db = approvalWorld(localRoot, true, controls);
    const execution = { deviceId: 'executor', instanceId: 'red' };
    const round = { role: editor, occupancyGeneration: 3, sessionId: 'session', roundId: 'round', attemptId: 'attempt' };
    const tree = { treeId: 'original-tree', treeGeneration: 1, launchId: 'original-launch' };
    const binding = { round, scope: 'node' as const, worldId: world.worldId, scopeId: 'a', execution, settingsVersion: '1', ruleVersion: 1 };
    const launch = { tree, header: { connectionGeneration: 2, engineLaunchId: 'host-process' }, permit: { intentId: 'intent', consumptionId: 'turn-charge', permitId: 'permit', binding } } as Launch;
    const address = { address: execution, mode: 'executor' as const, fingerprint: 'a'.repeat(64), allowedWorlds: [world] };
    const peer = { world, execution, engineLaunchId: 'host-process', connectionGeneration: 2, trustVersion: 1,
      subject: { peer: address, connectionGeneration: 2 } } as PeerRoute;
    const vendor = scenario.endsWith('tool result');
    const requestTarget = { round, vendorSessionId: 'thread', vendorRoundId: 'turn', vendorConnectionGeneration: 1 };
    const vendorRequest = { kind: 'vendor' as const, toolCallId: 'call', vendorRequestId: 'vendor-request', target: requestTarget };
    const id = JSON.stringify([round.attemptId, 'action', vendor ? 'raw-output' : tree.launchId, 'call']);
    const source: ManagedToolSource = { tree, round, binding: { actionId: id, request: vendor ? vendorRequest : { kind: 'session', connectionId: tree.launchId,
      requestId: 'call' }, parameterDigest: 'original-argv', expiresAtMs: Date.now() + 60_000 }, coverage: [],
      observed: { operation: 'test.count', parameters: { file: 'count' }, target: { kind: 'object', objectId: 'count', version: 'first' } } };
    if (scenario === 'git tool result') source.observed.operation = 'git.commit';
    const grant = grantRef({ scope: 'node', worldId: world.worldId, scopeId: 'a', execution, credentialRef: 'test-token' });
    if (scenario === 'revoked credential') source.credentialRef = 'test-token';
    const counter = join(remoteRoot, 'count');
    const call = (method: string, fields: object = {}, route = peer) =>
      db.action({ peer: route, launch, value: { method, source, ...fields } }) as Promise<any>;
    try {
      db.commit('seed', tx => {
        if (vendor) put(tx, { domain: 'execution.finalEvidence', id }, { round, kind: 'action', originalRef: 'raw-output',
          body: JSON.stringify({ ...vendorRequest, parameterDigest: source.binding.parameterDigest }) });
        if (source.credentialRef) put(tx, grant, { granted: true });
        put(tx, trustRef(execution), { peer: address, paired: true, decisionId: 'pair', connectionGeneration: 2 });
        put(tx, launchRef(round.attemptId), launch);
        put(tx, { domain: 'budget.reservation', id: 'intent' }, { permit: launch.permit, state: 'reserved' });
        put(tx, { domain: 'budget.permitUse', id: 'permit' }, { permitId: 'permit', intentId: 'intent', consumptionId: 'turn-charge', attemptId: round.attemptId });
        const testWorkspace = { ownerDeviceId: 'mac', rootId: 'test', relativePath: '.' };
        const nodeRoots = { preferredRoot: testWorkspace, roots: [{ kind: 'folder', workspace: testWorkspace }] };
        put(tx, { domain: 'organization.node', id: 'a' }, {
          roots: nodeRoots,
          organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
            values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'a' }, roots: nodeRoots } },
        });
        put(tx, { domain: 'organization.role', id: editor.roleId }, { scope: 'node', worldId: world.worldId, scopeId: 'a' });
        put(tx, { domain: 'occupancy.current', id: editor.roleId }, { role: editor, sessionId: round.sessionId, occupancyGeneration: 3, attemptId: round.attemptId });
        put(tx, { domain: 'occupancy.attempt', id: round.attemptId }, { binding, state: 'inRound' });
        put(tx, { domain: 'execution.mailIntent', id: round.attemptId }, { round, tree, execution, scope: 'node', worldId: world.worldId, scopeId: 'a', credentials: source.credentialRef ? [[source.credentialRef, 1]] : [], conversationId: 'desk/editor', commandId: 'open', causeId: 'mail' });
      });
      expect(await db.rules(source.observed.operation)).toMatchObject({ status: 'applied' });
      if (scenario === 'invalid request') {
        const packet = (binding: object) => db.action({ peer, launch, value: { method: 'admit', source: { ...source, binding } } });
        for (const request of [{ kind: 'unsupported' }, { kind: 'session', requestId: '', connectionId: tree.launchId }]) {
          await expect(packet({ ...source.binding, request })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
        }
        await expect(packet({})).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
        expect(db.commit('test.lookup', tx => tx.readRow({ domain: 'approvals.action', id }))).toBeFalsy();
        return;
      }
      expect(await call('admit')).toMatchObject({ kind: 'card', card: { approval: { state: 'pending' } } });
      for (const method of ['prior', 'admit', 'status', 'closed', 'checkRelease', 'record']) {
        await expect(call(method, { result: { actionId: id, state: 'confirmed', consumptionId: 'invented' } },
          { ...peer, execution: host })).rejects.toBeDefined();
      }
      const decision = db.decision(id, scenario === 'reject' ? '保持原稿' : undefined);
      if (vendor) {
        expect(db.decideHere(decision, { peer, launch, source })).toMatchObject({ status: 'applied' });
        const gate = await call('admit');
        expect(gate.kind).toBe('dispatch');
        const report = { kind: 'driver.toolResult' as const, target: requestTarget, sourceRef: 'raw-result', toolCallId: 'call', body: 'finished',
          activity: { kind: 'toolResult' as const, isError: false }, header: { sender: execution, receiver: host, protocolMajor: 1,
            requestId: 'reported', connectionGeneration: 2, engineLaunchId: 'host-process' } };
        db.toolResult({ ...report, activity: { ...report.activity, isError: true } });
        expect(db.card(id).result).toBeUndefined();
        db.toolResult(report);
        const result = db.card(id).result;
        if (scenario === 'git tool result') expect(result).toBeUndefined();
        else expect(result).toMatchObject({ state: 'confirmed', consumptionId: gate.dispatch.consumption.consumptionId, evidenceRef: 'raw-result' });
      } else if (scenario === 'stale observation') {
        const observed = { launch, source, peer: { ...peer, engineLaunchId: 'replacement' } };
        expect(db.observedRequest(id, observed)).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
        expect(db.observedCard(id, observed).approval.state).toBe('requestClosed');
        expect(db.decideHere(decision, observed)).toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT' } });
        expect(db.audit(decision.commandId)).toEqual([{ result: 'denied' }]);
        expect(db.card(id).approval.state).toBe('requestClosed');
      } else if (scenario === 'interrupt') {
        const send = vi.spyOn(transport, 'broker').mockResolvedValue({});
        try {
          expect(await db.interrupt(round)).toMatchObject({ status: 'applied' });
          expect(db.card(id).approval.state).toBe('requestClosed');
          expect(send.mock.calls.map(([, packet]) => packet)).toEqual([{ peerExecution: {
            method: 'approval', world, execution, query: { actionId: id, changed: true } } }]);
          expect(permissions).toHaveBeenCalledOnce();
          expect(otherPermissions).not.toHaveBeenCalled();
        } finally { send.mockRestore(); }
      } else if (scenario === 'disconnect before release') {
        db.lost(execution, 2);
        await expect(call('admit')).rejects.toBeDefined();
        expect(db.card(id).approval.state).toBe('requestClosed');
      } else if (scenario === 'expire') {
        const time = vi.spyOn(Date, 'now').mockReturnValue(source.binding.expiresAtMs);
        try { expect(await call('admit')).toMatchObject({ kind: 'card', card: { approval: { state: 'expired' } } }); }
        finally { time.mockRestore(); }
      } else {
        expect(db.decideHere(decision, { peer, launch, source })).toMatchObject({ status: 'applied' });
        if (scenario === 'revoked credential') {
          db.commit('revoke', tx => put(tx, grant, { granted: false }));
          expect(await call('admit')).toMatchObject({ kind: 'card', card: { approval: { state: 'targetChanged' } } });
        }
        if (scenario === 'approve twice') db.decideHere(decision, { peer, launch, source });
        for (let delivery = 0; delivery < 2; delivery++) {
          const gate = await call('admit');
          if (gate.kind === 'dispatch') {
            expect(await call('checkRelease')).toEqual({});
            appendFileSync(counter, 'applied\n');
            const result = { actionId: id, consumptionId: gate.dispatch.consumption.consumptionId, state: 'confirmed', evidenceRef: 'count' };
            if (scenario === 'lose result') {
              db.lost(execution, 2);
              const card = db.card(id);
              expect(card.result?.state).toBe('unknown');
              expect(db.commit('read', tx => tx.readRow({ domain: 'owner-inbox.item', id: card.approval.itemId })?.value.status)).toBe('open');
              db.reconnect(execution, 3);
              const next = { ...peer, connectionGeneration: 3, subject: { ...peer.subject, connectionGeneration: 3 } };
              await expect(call('admit', {}, next)).rejects.toBeDefined();
              await expect(call('record', { result: { ...result, consumptionId: 'wrong' } }, next)).rejects.toBeDefined();
              expect(readFileSync(counter, 'utf8')).toBe('applied\n');
              await call('record', { result }, next);
              expect(db.card(id).result).toMatchObject(result);
              break;
            }
            await call('record', { result });
          }
        }
        if (scenario === 'reject') {
          expect(db.card(id).approval.state).toBe('rejected');
          expect(db.correction('保持原稿')).toHaveLength(1);
          const message = db.card(id).action.binding.mailbox;
          expect(message.role).toEqual(editor);
          expect(db.card(id).decision?.reason).toBe('保持原稿');
        }
      }
      expect(existsSync(counter) ? readFileSync(counter, 'utf8').trim().split('\n').length : 0)
        .toBe(scenario === 'approve twice' || scenario === 'lose result' ? 1 : 0);
    } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
  });
