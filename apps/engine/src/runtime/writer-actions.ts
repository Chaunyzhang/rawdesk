import { isDeepStrictEqual } from 'node:util';
import { recordRollbackCommand } from '@rawdesk/command-runtime/activation';
import type { AuthenticatedCaller, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { registerMergedUpdate } from '@rawdesk/command-runtime/update-ports';
import type { ManagedAction } from '@rawdesk/contracts/approval';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import type { UpdateObservation, UpdateStatus } from '@rawdesk/contracts/update';
import { localFailure } from '@rawdesk/device-transport/local';
import { applyBaselineMutation } from '@rawdesk/sqlite-store/backup/snapshot';
import { failureNotice } from '../execution/failure-notice.js';
import { put } from '../execution/wake.js';
import type { mailHandlers } from '../server.js';
import type { startCollection } from './final-collection.js';
import { type bindRuntimeWriter, handoffWithSource } from './handoff.js';
import type { WriterAction, Commit, WriterState } from './writer-commands.js';
import { type Start, type Cut, configurationBytes } from './writer-config.js';

export function runtimeActions(deps: {
  db: import('node:sqlite').DatabaseSync; options: Start; company: CompanyAddress; actor: AuthenticatedCaller; commit: Commit; mail: ReturnType<typeof mailHandlers>;
  cut: Cut; bound: ReturnType<typeof bindRuntimeWriter>; collection: ReturnType<typeof startCollection>;
  state: WriterState; schedule(): void; recover(): void;
}): Record<string, WriterAction> {
  const { options, company, actor, commit, mail, cut, bound, collection, state, schedule, recover } = deps;
  function buildCommit<T>(method: string, run: (tx: WriteTransaction) => T): T {
    try { return commit(method, run); }
    catch (error) {
      if (!(error instanceof Error) || 'location' in error) throw error;
      throw { ...localFailure('EFFECT_UNKNOWN').error, location: error.message };
    }
  }
  function saveBuildStatus(tx: WriteTransaction, actionId: string, status: UpdateStatus) {
    put(tx, { domain: 'runtime.buildStatus', id: actionId }, { status, updatedAtMs: Date.now() });
    return { status };
  }
  return {
    registerMerge(value) {
      return buildCommit('runtime.registerMerge', tx => {
        const prior = tx.readRow({ domain: 'runtime.buildStatus', id: value.actionId })?.value.status as UpdateStatus | undefined;
        if (prior && prior.stage !== 'building') return {};
        const registration = registerMergedUpdate(tx, value.actionId, value.updateId, value.sourceRepository);
        if (!registration) return {};
        if (registration.changes.rows?.length) tx.apply(registration.changes);
        const status: UpdateStatus = prior ?? { instance: options.instance, updateId: registration.ticket.updateId, stage: 'building' };
        if (!prior) saveBuildStatus(tx, value.actionId, status);
        return { ticket: registration.ticket, status };
      });
    },
    baselineMutation(value) {
      return buildCommit('runtime.baseline', tx => applyBaselineMutation(tx, value));
    },
    configurationBytes(value) {
      return buildCommit('runtime.baselineConfiguration', tx => {
        const contents = configurationBytes(tx, options, value, deps.db);
        if (contents === undefined) throw new Error('Missing managed configuration version ' + JSON.stringify(value));
        return { contents };
      });
    },
    publishCandidate(value) {
      return buildCommit('runtime.publishCandidate', tx => {
        const state = tx.readRow({ domain: 'runtime.buildStatus', id: value.actionId })?.value.status as UpdateStatus | undefined;
        if (state?.updateId !== value.updateId || state?.stage === 'failed') throw new Error('Candidate build is not in progress');
        const ref = { domain: 'runtime.build', id: value.updateId };
        const prior = tx.readRow(ref);
        if (!prior) tx.apply({ rows: [{ ref, expectedVersion: 0, next: { version: 1, value: value.signed } }] });
        else if (!isDeepStrictEqual(prior.value, value.signed)) throw new Error('Conflicting candidate for update');
        else if (state?.stage === 'staged') return { status: state };
        return saveBuildStatus(tx, value.actionId, { instance: options.instance, updateId: value.updateId,
          stage: 'staged', candidate: value.signed.manifest.build });
      });
    },
    buildFailed(value) {
      const result = buildCommit('runtime.buildFailed', tx => {
        const { actionId, updateId, reason } = value;
        const prior = tx.readRow({ domain: 'runtime.buildStatus', id: actionId })?.value.status as UpdateStatus | undefined;
        if (prior && prior.stage !== 'building') return { status: prior };
        const action = tx.readRow({ domain: 'approvals.action', id: actionId })!.value as ManagedAction;
        failureNotice(tx, mail, actor, updateId, action.binding.mailbox.role, JSON.stringify(['runtime.buildFailed', updateId]), 'RawDesk 新版本没能构建成功，当前版本继续运行。', { reason });
        return saveBuildStatus(tx, actionId, { instance: options.instance, updateId, stage: 'failed', reason });
      });
      setImmediate(schedule);
      return result;
    },
    prepared(value) { bound.prepared(value); return {}; },
    async handoff(value) {
      cut.proxyWatermarks = value.positions;
      const { active, relinquished } = state;
      state.active = false;
      state.relinquished = true;
      let result;
      try { result = await bound.control.handoff(handoffWithSource(options.endpoint.instanceRoot, value.request)); }
      catch (error) { Object.assign(state, { active, relinquished }); throw error; }
      collection.stop();
      return result;
    },
    acquire: value => bound.control.acquire(value),
    async activate(value) {
      const result = await bound.control.activate(value);
      state.active = true;
      collection.start();
      setImmediate(recover);
      return result;
    },
    ready: () => ({}),
    recordRollback(value) {
      commit('runtime.rollback', tx => recordRollbackCommand(tx, value.updateId, value.source));
      return {};
    },
    run() { setImmediate(recover); return {}; },
    notifyFailure(value) {
      const { observation, initiatingRoleId } = value as { observation: UpdateObservation; initiatingRoleId: string };
      const itemId = JSON.stringify(['runtime.failed', observation.updateId, observation.writer.writerEpoch]);
      const role = { ...company, roleId: initiatingRoleId };
      const body = value.beforeHandoff ? 'RawDesk 换新版本没成功，当前版本继续运行。' :
        'RawDesk 换新版本没成功，已退回上一个版本，工作不受影响。';
      commit('runtime.failureNotice', tx => failureNotice(tx, mail, actor, observation.updateId, role, itemId, body,
        { reason: observation.reason, beforeHandoff: !!value.beforeHandoff, writer: observation.writer }));
      setImmediate(schedule);
      return {};
    },
    probe() { commit('execution.health', () => {}); return {}; },
  };
}
