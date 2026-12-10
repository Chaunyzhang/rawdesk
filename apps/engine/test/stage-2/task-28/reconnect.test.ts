import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { DriverCheckpoint, FormPending, SubagentReport } from '@rawdesk/contracts/driver';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { beginRoundReconnect, confirmRoundReconnect, requireReconnectedReport } from '../../../src/execution/dispatch.js';
import { ingestInterventionReport } from '../../../src/execution/intervene.js';
import { takeFormReply } from '../../../src/execution/provider-requests.js';
import { ingestSubagentReport, sessionResources } from '../../../src/execution/subagent-reports.js';
import { header, link, running } from '../task-11/fixture.js';

it('drains host 2 observations on host 3, retains the original child, and addresses replies only to host 3', async () => {
  const f = running();
  const { target, round, frame: { permit, tree } } = f;
  const id = round.attemptId;
  const original = f.row('execution.send', id)!.identity as TreeIdentityReport;
  function replace(driverLaunchId: string) {
    const { request } = f.write(tx => beginRoundReconnect(tx, id, link.engineLaunchId));
    const reconnected = { ...link, connectionGeneration: request.header.connectionGeneration };
    f.write(tx => confirmRoundReconnect(tx, id, reconnected, { ...original, activeRound: round, header: request.header, challenge: request.challenge },
      { kind: 'driver.checkpoint', driverLaunchId, header: request.header, challenge: request.challenge, tree, positions: [],
        capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false },
        liveRound: { target, consumptionId: permit.consumptionId, pendingRequests: [{ vendorRequestId: 'form' }] } }));
    return reconnected;
  }
  const host2 = { ...f.session, driverLaunchId: 'host-2' };
  const second = replace(host2.driverLaunchId);
  const form: FormPending = { kind: 'driver.formPending', target, session: host2, header: header('queued-form'),
    parameterDigest: 'fields', vendorRequestId: 'form', sourceRef: 'raw/form',
    fields: [{ kind: 'text', fieldId: 'a', label: 'A' }] };
  const child: SubagentReport = { kind: 'driver.subagent', session: host2, target, header: header('queued-child'),
    sourceRef: 'raw/start', event: 'start', child: { taskId: 'child', taskGeneration: 1 } };
  const host3 = { ...host2, driverLaunchId: 'host-3' };
  const { request } = f.write(tx => beginRoundReconnect(tx, id, link.engineLaunchId));
  const third = { ...link, connectionGeneration: request.header.connectionGeneration };
  let queued!: FormPending;
  let start!: SubagentReport;
  function drain(report: FormPending) {
    return f.write(tx => ingestInterventionReport(f.db, tx, f.budget, third, tree, report));
  }
  const dir = await mkdtemp(join(tmpdir(), 'rd28-drain-'));
  try {
    const hostModule = (name: string) => import(new URL('../../../../driver-host/src/' + name + '.ts', import.meta.url).href);
    const { CheckpointFile, enqueueHarnessReport } = await hostModule('checkpoint');
    const { EngineLink } = await hostModule('engine-link');
    const load = () => CheckpointFile.load(join(dir, 'checkpoint'), tree, 1, target.vendorSessionId);
    const old = await load();
    await old.update((state: { protocolRound?: DriverCheckpoint['liveRound'] }) => {
      state.protocolRound = { target, consumptionId: permit.consumptionId, pendingRequests: [{ vendorRequestId: 'form' }] };
      const { header: _f, ...observedForm } = form;
      const { header: _c, ...observedChild } = child;
      enqueueHarnessReport(state, observedForm);
      enqueueHarnessReport(state, observedChild);
    });
    await old.release();
    const next = await load();
    expect(next.snapshot().extraReports).toHaveLength(2);
    const engine = new EngineLink(next, host3.driverLaunchId, async () => ({ ...third.local, engineLaunchId: third.engineLaunchId }), () => true);
    const drained = Promise.withResolvers<void>();
    await engine.handshake({ ...third, generation: third.connectionGeneration,
      drained() { drained.resolve(); },
      async deliver(report: DriverCheckpoint | FormPending | SubagentReport) {
        if (report.kind === 'driver.checkpoint') {
          f.write(tx => confirmRoundReconnect(tx, id, third, { ...original, activeRound: round, header: request.header, challenge: request.challenge }, report));
          return {};
        }
        if (report.kind === 'driver.formPending') { queued = report; drain(report); }
        else { start = report; f.write(tx => ingestSubagentReport(f.db, tx, f.budget, third, tree, report)); }
      } }, { kind: 'driver.handshake', tree, challenge: request.challenge, header: request.header },
    { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false });
    await drained.promise;
    expect(next.snapshot().extraReports).toHaveLength(0);
    engine.release();
    expect(queued.session).toEqual(host2);
    expect(start.session).toEqual(host2);
  } finally { await rm(dir, { recursive: true, force: true }); }
  expect(drain(queued).commitSequence).toBe(drain(queued).commitSequence);
  const childAck = () => f.write(tx => ingestSubagentReport(f.db, tx, f.budget, third, tree, start));
  expect(childAck().commitSequence).toBe(childAck().commitSequence);
  expect(sessionResources(f.db, round.sessionId)).toEqual([expect.objectContaining({ target, requestId: 'child', state: 'live' })]);
  const forged = { ...queued, header: { ...queued.header, requestId: 'forged' } };
  expect(() => drain({ ...forged, session: { ...host2, driverLaunchId: 'never-confirmed' } })).toThrow('Wrong provider session');
  expect(() => drain({ ...forged, session: { ...host2, vendorInstanceId: 'other' } })).toThrow('Wrong provider session');
  const response = (connection: typeof third, session: typeof host2) => f.write(tx => takeFormReply(tx, connection,
    { ...queued, session }, 'reply', [{ fieldId: 'a', text: 'answer' }]));
  expect(() => response(second, host2)).toThrow();
  expect(() => response(third, host2)).toThrow();
  expect(response(third, host3)?.frame).toMatchObject({ session: host3, target, originalRequestId: 'form' });
  expect(() => f.write(tx => requireReconnectedReport(tx, id, second, tree, f.permission))).toThrow();
});
