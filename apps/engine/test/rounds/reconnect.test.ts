import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import type { DriverCheckpoint, FormPending } from '@rawdesk/contracts/driver';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { beginRoundReconnect, confirmRoundReconnect } from '../../src/execution/dispatch.js';
import { ingestInterventionReport, interruptHandler, takeHarnessInterrupt, takeHarnessMail } from '../../src/execution/intervene.js';
import { currentRoundLink, takeFormReply, takePermissionReply } from '../../src/execution/provider-requests.js';
import { editor, owner, repo } from '../stage-2/task-4/fixture.js';
import { decide, header, link, requested, running, scope } from '../stage-2/task-11/fixture.js';

it('keeps original requests live after a confirmed replacement host without another roundOpened', () => {
  const f = running();
  const { tree, permit } = f.frame;
  const { round, target } = f;
  const id = round.attemptId;
  const resumed = { ...link, engineLaunchId: 'next', connectionGeneration: 2 };
  const session = { ...f.session, driverLaunchId: 'host-2' };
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
