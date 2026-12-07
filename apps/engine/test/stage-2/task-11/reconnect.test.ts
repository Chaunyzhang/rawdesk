import { expect, it } from 'vitest';
import { acquireWriter, acquiredWriter, releaseWriter, startInstalledWriter } from '@rawdesk/command-runtime/activation';
import { execute } from '@rawdesk/command-runtime/execute';
import type { DriverCheckpoint, FormPending } from '@rawdesk/contracts/driver';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { beginRoundReconnect, confirmRoundReconnect } from '../../../src/execution/dispatch.js';
import { ingestInterventionReport, interruptHandler, takeHarnessInterrupt, takeHarnessMail } from '../../../src/execution/intervene.js';
import { currentRoundLink, takeFormReply, takePermissionReply } from '../../../src/execution/provider-requests.js';
import { put } from '../../../src/execution/wake.js';
import { resumeCheckpoint } from '../../../src/runtime/handoff.js';
import { world, editor, owner, repo } from '../task-4/fixture.js';
import { decide, header, link, requested, running, scope } from './fixture.js';

it.each(['replacement host', 'engine handoff'])('keeps original requests live after a confirmed %s without another roundOpened', mode => {
  const f = running();
  const { tree, permit } = f.frame;
  const { round, target } = f;
  const id = round.attemptId;
  const resumed = { ...link, engineLaunchId: 'next', connectionGeneration: 2 };
  const session = mode === 'replacement host' ? { ...f.session, driverLaunchId: 'host-2' } : f.session;
  const form: FormPending = { kind: 'driver.formPending', header: header('form'), session: f.session, target,
    parameterDigest: 'fields', vendorRequestId: 'form', sourceRef: 'raw/form', fields: [{ kind: 'text', label: '标题', fieldId: 'title' }] };
  f.report(form);
  requested(f);
  const { decision } = decide(f, 'approve');
  f.report({ kind: 'driver.cancelReady', header: header('ready'), target, evidenceRef: 'ready' });
  f.post(scope, 'more', repo, editor);
  const mail = (connection: typeof link) => f.write(tx => takeHarnessMail(f.db, tx, round, connection, 'inRound'));
  const answer = (connection: typeof link, address = session) => f.write(tx => takeFormReply(tx, connection,
    { ...form, session: address }, 'form-reply', [{ fieldId: 'title', text: 'yes' }]));
  const resumedHeader = { engineLaunchId: resumed.engineLaunchId, connectionGeneration: resumed.connectionGeneration };
  const checkpoint: DriverCheckpoint = { kind: 'driver.checkpoint', tree, header: { ...header('checkpoint'), ...resumedHeader },
    challenge: 'checkpoint', driverLaunchId: session.driverLaunchId, positions: [],
    capabilities: { permissionReply: true, formReply: true, interrupt: true, intervene: true, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false },
    liveRound: { target, consumptionId: permit.consumptionId,
      pendingRequests: [{ vendorRequestId: 'form' }, { vendorRequestId: 'request', toolCallId: 'tool', parameterDigest: f.permission.parameterDigest }] } };
  expect(mail(resumed)).toBeUndefined();
  if (mode === 'replacement host') {
    const { request } = f.write(tx => beginRoundReconnect(tx, id, resumed.engineLaunchId));
    expect(mail(link)).toBeUndefined();
    expect(mail(resumed)).toBeUndefined();
    expect(() => answer(resumed)).toThrow();
    const original = f.row('execution.send', id)!.identity as TreeIdentityReport;
    f.write(tx => confirmRoundReconnect(tx, id, resumed, { ...original, header: request.header, challenge: request.challenge, activeRound: round },
      { ...checkpoint, header: request.header, challenge: request.challenge }));
    expect(() => answer(resumed, f.session)).toThrow();
    // Undelivered observations keep their original host address when drained from the checkpoint.
    const queued: FormPending = { ...form, header: { ...request.header, requestId: 'queued' }, vendorRequestId: 'queued-form', sourceRef: 'raw/queued' };
    expect(f.write(tx => ingestInterventionReport(f.db, tx, f.budget, resumed, tree, queued)).kind).toBe('driver.reportAck');
    expect(f.row('execution.providerRequest', JSON.stringify([id, 'queued-form']))?.form).toMatchObject({ session: f.session });
  } else {
    const old = { world, writerEpoch: 1, engineLaunchId: link.engineLaunchId, build: { buildId: 'v1', artifactDigest: 'a'.repeat(64) } };
    const request = { previousWriter: old, nextBuild: { buildId: 'v2', artifactDigest: 'b'.repeat(64) },
      nextEngineLaunchId: resumed.engineLaunchId, updateId: 'upgrade' };
    const cut = { tree, positions: [] };
    const ticket = f.write(tx => {
      startInstalledWriter(tx, old);
      put(tx, { domain: 'runtime.prepared', id: JSON.stringify([request.updateId, request.nextEngineLaunchId]) }, request);
      return releaseWriter(tx, old, request, () => [cut], 1000, 5000);
    });
    expect(mail(resumed)).toBeUndefined();
    const writer = acquiredWriter(ticket);
    f.write(tx => acquireWriter(tx, writer, ticket, 1001, () => {}));
    expect(f.write(tx => resumeCheckpoint(tx, writer, resumed, { kind: 'driver.handshake', tree, header: checkpoint.header,
      challenge: checkpoint.challenge }, checkpoint, cut))).toMatchObject({ liveRound: { target }, permitId: permit.permitId });
  }
  expect(mail(link)).toBeUndefined();
  expect(f.write(tx => currentRoundLink(tx, id, { ...resumed, connectionGeneration: 1 }))).toBe(false);
  expect(() => answer(link)).toThrow();
  expect(mail(resumed)).toMatchObject({ session, target, header: resumedHeader, intent: { inputs: [{ messageId: 'more' }] } });
  expect(answer(resumed)?.frame).toMatchObject({ session, target, originalRequestId: 'form', header: resumedHeader });
  const allowed = f.write(tx => takePermissionReply(tx, resumed, session, f.permission, f.action, undefined, 'allow', 1000));
  expect(allowed?.frame).toMatchObject({ session, target, header: resumedHeader, originalRequestId: 'request',
    intent: { basis: 'ownerDecision', decision: 'allow', decisionId: decision.decisionId } });
  expect(execute(f.writer, { protocolMajor: 1, target: editor, commandId: 'stop', method: 'occupancy.interrupt',
    params: { round } }, owner, interruptHandler).status).toBe('applied');
  expect(f.write(tx => takeHarnessInterrupt(tx, round, link))).toBeUndefined();
  expect(f.write(tx => takeHarnessInterrupt(tx, round, resumed))).toMatchObject({ session, target, header: resumedHeader, intent: { kind: 'interrupt' } });
});
