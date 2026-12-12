import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import type { InstanceAddress, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { BuildRef, ExecutionState, UpdateStatus, UpdateTicket, WriterIdentity } from '@rawdesk/contracts/update';
import { getValidator } from '@rawdesk/contracts/update/validate';
import { localFailure } from '@rawdesk/device-transport/local';
import { launchActivatedDesktop, selectedDirectory, versionDirectory } from './launcher.js';
import {
  HandoffTimeout, isActivated, liveDatabase, matchesAttempt, readExecution, readJournal as readRuntimeJournal, sameWriterEpoch,
  saveJournal, selectWriter, updateStatus,
  type Attempt, type Journal as RuntimeJournal, type RuntimePorts, type UpdateRecord,
} from './select.js';
import { fault, note } from '@rawdesk/diagnostics/log';

const validRequest = getValidator();
type Caller = { source: InstanceAddress; principal: string; subjectId: string; sourceGeneration: number };
type Prepared = { ticket: UpdateTicket; candidate: BuildRef; previousWriter: WriterIdentity;
  nextEngineLaunchId: string; initiatingRoleId: string };
type WriterLaunch = Pick<WriterIdentity, 'engineLaunchId' | 'writerEpoch'>;
type Journal = Omit<RuntimeJournal, 'commands'> & {
  commands: (RuntimeJournal['commands'][number] & { failedEventWriters?: WriterLaunch[] })[];
};
const readJournal: (root: string) => Promise<Journal> = readRuntimeJournal;

function writerLaunch({ engineLaunchId, writerEpoch }: WriterIdentity): WriterLaunch {
  return { engineLaunchId, writerEpoch };
}

export class RuntimeSupervisor {
  private pending = Promise.resolve();
  constructor(readonly root: string, readonly instance: InstanceAddress, private readonly ports: RuntimePorts,
    private readonly timing = { handoffMs: 60_000, observationMs: 60_000, probeIntervalMs: 1_000 },
    private readonly options?: { testSkipSync?: boolean }) {
    if (basename(root) !== instance.instanceId) throw localFailure('INSTANCE_MISMATCH');
  }

  private exclusive<T>(work: () => Promise<T>) {
    const result = this.pending.then(work);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  async status(updateId?: string): Promise<UpdateStatus> {
    const { updates, rejected = [] } = await readJournal(this.root);
    const record = updateId === undefined ? updates.at(-1) : updates.find(item => item.updateId === updateId);
    if (record && (updateId !== undefined || record.observation?.outcome !== (record.rollbackReason ? 'rolledBack' : 'healthy'))) {
      return updateStatus(this.root, this.instance, this.ports, record);
    }
    const failure = updateId === undefined ? rejected.at(-1) : rejected.find(item => item.observation.updateId === updateId);
    const observedAt = record?.observation?.observedAtMs ?? 0;
    if (updateId === undefined || !failure) {
      const build = await this.ports.readBuildStatus?.(updateId);
      // A published build can retain its staged row after handoff or rejection.
      if (build && build.updatedAtMs >= observedAt && (!failure || build.updatedAtMs > failure.observation.observedAtMs) &&
          !updates.some(item => item.updateId === build.status.updateId) &&
          !rejected.some(item => item.observation.updateId === build.status.updateId)) {
        const running = await this.ports.running().catch(() => undefined);
        return { ...build.status, ...(running && { running }) };
      }
    }
    if (failure && (!record || failure.observation.observedAtMs > observedAt)) {
      const { observation, candidate } = failure;
      const { writer } = await this.ports.activation.readExecution(observation.writer.world, observation.updateId);
      return { ...await updateStatus(this.root, this.instance, this.ports), stage: 'failed' as const, writer, candidate,
        updateId: observation.updateId, observation, ...(observation.reason && { reason: observation.reason }) };
    }
    if (updateId !== undefined && !record) throw localFailure('INVALID_ARGUMENT');
    return updateStatus(this.root, this.instance, this.ports, record);
  }

  // Preflight can reject a publication before it owns the instance pointer.
  async rejectPublication(prepared: Prepared, reason: string) {
    await this.exclusive(async () => {
      const journal = await readJournal(this.root);
      const { ticket: { updateId }, previousWriter: writer, candidate, initiatingRoleId } = prepared;
      if (journal.updates.some(row => row.updateId === updateId)) return;
      const rejected = journal.rejected ??= [];
      if (!rejected.some(row => row.observation.updateId === updateId)) {
        rejected.push({ candidate, initiatingRoleId, observation: { updateId, writer, outcome: 'failed', observedAtMs: Date.now(), reason } });
        await saveJournal(this.root, journal, this.options);
      }
      await this.deliverRejections(journal);
    });
  }

  private async deliverRejections(journal: Journal) {
    for (const item of journal.rejected ?? []) {
      if (item.delivered) continue;
      try { await this.ports.notifyFailure(item.observation, item.initiatingRoleId); }
      catch (error) { fault(error, { segment: 'preparation-failure-notification', callId: item.observation.updateId }); continue; }
      item.delivered = true;
      await saveJournal(this.root, journal, this.options);
    }
  }

  // Called after the candidate has prepared on its isolated copy. Retry and boot
  // recovery reuse the launch recorded before the old engine was asked to hand off.
  async select(prepared: Prepared) {
    const { ticket, candidate, previousWriter, nextEngineLaunchId, initiatingRoleId } = prepared;
    const world = previousWriter.world;
    if (!same(world, ticket.world) || world.deviceId !== this.instance.deviceId ||
        world.instanceId !== this.instance.instanceId) throw localFailure('INSTANCE_MISMATCH');

    await this.exclusive(async () => {
      const journal = await readJournal(this.root);
      const previous = journal.updates.at(-1);
      if (previous?.rollbackActivationPending) await this.resumeRecord(journal, previous);
      const existing = journal.updates.find(row => row.updateId === ticket.updateId);
      if (existing) {
        if (!same(existing.candidate, candidate) || !same(existing.attempt.previousWriter.world, world)) {
          throw localFailure('WRITE_CONFLICT');
        }
        if (existing === previous) await this.resumeRecord(journal, existing);
        return;
      }
      if (previous && (previous.rollbackReason ? previous.observation?.outcome !== 'rolledBack' :
        previous.observation?.outcome !== 'healthy')) {
        throw localFailure('WRITE_CONFLICT');
      }
      if (await selectedDirectory(this.root) !== versionDirectory(previousWriter.build)) throw localFailure('WRITE_CONFLICT');
      const signed = await this.ports.verify(candidate);
      const manifest = signed.manifest;
      if (!same(manifest.build, candidate) || manifest.update?.updateId !== ticket.updateId ||
          manifest.sourceRepository !== ticket.target.pullRequest.repository ||
          manifest.sourceCommit !== ticket.mergeReceipt.resultCommit) {
        throw new Error('Installed candidate differs from the confirmed merge');
      }
      const record: UpdateRecord = { updateId: ticket.updateId, candidate, healthy: previousWriter.build, initiatingRoleId,
        attempt: { previousWriter, nextBuild: candidate, nextEngineLaunchId } };
      const state = await readExecution(this.ports.activation, record);
      if (!same(state.writer, previousWriter)) throw localFailure('WRITE_CONFLICT');
      journal.updates.push(record);
      await saveJournal(this.root, journal, this.options);
      await this.ports.cut?.('prepared');
      await this.advance(journal, record);
    });
    return this.observe(ticket.updateId);
  }

  async resume() {
    const updateId = await this.exclusive(async () => {
      const journal = await readJournal(this.root);
      const record = journal.updates.at(-1);
      if (record) await this.resumeRecord(journal, record);
      await this.recordCompleted(journal);
      await this.deliverRejections(journal);
      return record?.updateId;
    });
    return updateId ? this.observe(updateId) : this.status();
  }

  private async resumeRecord(journal: Journal, record: UpdateRecord) {
    if (record.rollbackReason) {
      if (record.observation?.outcome === 'rolledBack') {
        // A restart may have cut between the saved result and the published selection.
        if (record.rollbackActivationPending) {
          const status = await updateStatus(this.root, this.instance, this.ports, record);
          if (status.stage !== 'rolledBack' || !status.writer) throw localFailure('EFFECT_UNKNOWN');
          await this.ports.activated(status, join(this.root, versionDirectory(status.writer.build)));
          delete record.rollbackActivationPending;
          await saveJournal(this.root, journal, this.options);
        }
        return this.deliverFailure(journal, record);
      }
    } else {
      if (record.observation?.outcome === 'healthy') return;
      if (record.observation?.outcome === 'observing') {
        const status = await updateStatus(this.root, this.instance, this.ports, record);
        if (status.stage === 'observing' && status.writer) {
          try { await this.ports.registerWriter(status.writer); }
          catch (error) { if (error instanceof HandoffTimeout) return; throw error; }
          await this.ports.activated(status, join(this.root, versionDirectory(status.writer.build)));
        }
        return;
      }
    }
    await this.advance(journal, record);
  }

  // Both cases use Task-29's handoff transaction: an activated epoch can hand
  // off normally (including after restart); an acquired launch can only hand
  // back to its original healthy build. A selection from another epoch grants neither.
  private checkRollbackSource(attempt: Attempt, selected: UpdateRecord['selection'], state: ExecutionState,
    observation: UpdateRecord['observation']) {
    if (selected) {
      const activated = state.activation?.writer.writerEpoch === selected.writer.writerEpoch ||
        (observation && sameWriterEpoch(observation.writer, selected.writer));
      if (activated ? isActivated(selected, state) : same(state.writer, selected.writer)) return;
    } else {
      const source = attempt.previousWriter;
      const activated = state.activation && sameWriterEpoch(state.activation.writer, source);
      if (matchesAttempt(state.writer, attempt) ||
          (activated ? sameWriterEpoch(state.writer, source) : same(state.writer, source))) return;
    }
    throw localFailure('WRITE_CONFLICT');
  }

  private async prepareHealthy(journal: Journal, record: UpdateRecord) {
    const cut = record.rollbackCut;
    const attempt = record.attempt;
    for (;;) {
      const state = await readExecution(this.ports.activation, record);
      if (!cut && !same(state.writer, attempt.previousWriter)) return; // already acquired
      if (cut) {
        this.checkRollbackSource(cut.attempt, cut.revoked, state, record.observation);
        if (!same(state.writer, attempt.previousWriter)) {
          // A prepared launch is bound to its source. Rebind only after checking
          // the old attempt against the actual acquisition or restarted epoch.
          attempt.previousWriter = state.writer;
          attempt.nextEngineLaunchId = randomUUID();
          await saveJournal(this.root, journal, this.options);
        }
      }
      const { previousWriter: writer, nextBuild: build, nextEngineLaunchId: engineLaunchId } = attempt;
      const signed = await this.ports.verify(build);
      if (!same(signed.manifest.build, build)) throw new Error('Rollback build differs');
      let prepared;
      try {
        prepared = await this.ports.prepareRollback({ updateId: record.updateId, writer, build, engineLaunchId,
          database: liveDatabase(this.root, writer.world), versionRoot: join(this.root, versionDirectory(build)) });
      } catch (error) {
        if (!cut || same((await readExecution(this.ports.activation, record)).writer, writer)) throw error;
        continue; // preparation addressed an incumbent that changed
      }
      if (prepared.updateId !== record.updateId || !same(prepared.previousWriter, writer) ||
          !same(prepared.nextBuild, build) || prepared.nextEngineLaunchId !== engineLaunchId) {
        throw new Error('Rollback preparation receipt differs from the requested launch');
      }
      if (!cut) return;
      // prepared() runs behind any activate transaction that already read the
      // revoked selection. Only a snapshot taken after its commit decides the source.
      const ordered = await readExecution(this.ports.activation, record);
      this.checkRollbackSource(cut.attempt, cut.revoked, ordered, record.observation);
      if (!same(ordered.writer, writer)) continue;
      return; // keep the cut recoverable until the handoff ticket is saved
    }
  }

  private async advance(journal: Journal, record: UpdateRecord) {
    for (;;) {
      if (record.rollbackReason) await this.prepareHealthy(journal, record);
      try {
        await selectWriter(this.root, journal, record, this.ports, this.timing.handoffMs, this.options);
        break;
      } catch (error) {
        if (!(error instanceof HandoffTimeout)) throw error;
        await this.decideRollback(journal, record, error.message, !record.rollbackReason);
      }
    }
    const status = await updateStatus(this.root, this.instance, this.ports, record);
    const writer = record.selection!.writer;
    if (!status.writer || !sameWriterEpoch(status.writer, writer) ||
        !['activated', 'observing', 'healthy', 'rolledBack'].includes(status.stage)) throw localFailure('EFFECT_UNKNOWN');
    if (!same(record.observation?.writer, writer)) {
      record.observation = { updateId: record.updateId, writer, observedAtMs: Date.now(),
        ...(record.rollbackReason ? { outcome: 'rolledBack', reason: record.rollbackReason } : { outcome: 'observing' }) };
    }
    const observation = record.observation!;
    const active: UpdateStatus = { ...status, observation, stage: observation.outcome,
      ...(observation.reason && { reason: observation.reason }) };
    if (active.stage === 'rolledBack') {
      record.rollbackActivationPending = true;
      for (const command of journal.commands) {
        if (command.updateId !== record.updateId || command.result) continue;
        command.result = active;
      }
    }
    await saveJournal(this.root, journal, this.options);
    await this.ports.activated(active, join(this.root, versionDirectory(writer.build)));
    if (record.rollbackActivationPending) {
      delete record.rollbackActivationPending;
      await saveJournal(this.root, journal, this.options);
    }
    await this.recordCompleted(journal);
    await this.deliverFailure(journal, record);
  }

  private async recordCompleted(journal: Journal) {
    let changed = false;
    for (const command of journal.commands) {
      if (!command.result?.writer || command.eventRecorded) continue;
      const { key, updateId } = command;
      const commandId = JSON.parse(key)[4] as string;
      const original = command.result.writer;
      const started = performance.now();
      let writer: WriterIdentity | undefined;
      try {
        ({ writer } = await this.ports.activation.readExecution(original.world, updateId));
        const launch = writerLaunch(writer);
        if (command.failedEventWriters?.some(failed => same(failed, launch))) continue;
        await this.ports.recordRollback(writer, updateId, { key, commandId });
        command.eventRecorded = true;
        delete command.failedEventBuilds;
        delete command.failedEventWriters;
        changed = true;
      } catch (error) {
        if (writer) { (command.failedEventWriters ??= []).push(writerLaunch(writer)); changed = true; }
        const failure = error as ReturnType<typeof localFailure> | undefined;
        const attempted = writer ?? original;
        fault(error, { code: failure?.error?.code ?? 'EFFECT_UNKNOWN', commandId, callId: attempted.engineLaunchId,
          segment: 'rollback-event', method: 'runtime.rollback' });
        note({ kind: 'op', method: 'runtime.rollback', commandId, result: failure?.error?.code ?? 'EFFECT_UNKNOWN',
          durationMs: performance.now() - started, type: 'internal' });
      }
    }
    if (changed) {
      try { await saveJournal(this.root, journal, this.options); }
      catch (error) { fault(error, { segment: 'rollback-receipt', category: 'disk' }); }
    }
  }

  async readStatus(updateId?: string) {
    const journal = await readJournal(this.root);
    let retry = !!journal.updates.at(-1)?.rollbackActivationPending;
    const currentLaunches = new Map<string, WriterLaunch | undefined>();
    for (const command of journal.commands) {
      if (retry) break;
      if (!command.result?.writer || command.eventRecorded) continue;
      if (!command.failedEventWriters?.length) { retry = true; break; }
      // Common polling stays outside the mutation queue while the same writer is running.
      const world = command.result.writer.world;
      if (!currentLaunches.has(world.worldId)) {
        const state = await this.ports.activation.readExecution(world, command.updateId).catch(() => undefined);
        currentLaunches.set(world.worldId, state && writerLaunch(state.writer));
      }
      const launch = currentLaunches.get(world.worldId);
      retry = !!launch && !command.failedEventWriters.some(failed => same(failed, launch));
    }
    if (retry) {
      await this.exclusive(async () => {
        const current = await readJournal(this.root);
        const last = current.updates.at(-1);
        if (last?.rollbackActivationPending) await this.resumeRecord(current, last);
        await this.recordCompleted(current);
      });
    }
    return this.status(updateId);
  }

  private async deliverFailure(journal: Journal, record: UpdateRecord) {
    if (record.failure && !record.failureDelivered && record.observation?.outcome === 'rolledBack') {
      await this.ports.notifyFailure(record.failure, record.initiatingRoleId);
      record.failureDelivered = true;
      await saveJournal(this.root, journal, this.options);
    }
  }

  private async decideRollback(journal: Journal, record: UpdateRecord, reason: string, failed: boolean, crashRef?: string) {
    const state = await readExecution(this.ports.activation, record);
    const revoked = record.selection;
    const { previousWriter, nextBuild, nextEngineLaunchId } = record.attempt;
    this.checkRollbackSource(record.attempt, revoked, state, record.observation);
    if (failed && !record.failure) {
      record.failure = { updateId: record.updateId, writer: state.writer, outcome: 'failed', observedAtMs: Date.now(), reason,
        ...(crashRef && { crashRef }) };
    }
    record.rollbackReason ??= reason;
    record.rollbackCut = { attempt: { previousWriter, nextBuild, nextEngineLaunchId }, ...(revoked && { revoked }) };
    delete record.selection;
    record.attempt = { previousWriter: state.writer, nextBuild: record.healthy, nextEngineLaunchId: randomUUID() };
    await saveJournal(this.root, journal, this.options);
  }

  private async beginRollback(journal: Journal, record: UpdateRecord, reason: string, failed: boolean, crashRef?: string) {
    if (!record.rollbackReason) await this.decideRollback(journal, record, reason, failed, crashRef);
    await this.advance(journal, record);
  }

  private async observe(id: string): Promise<UpdateStatus> {
    // Probes run outside the mutation queue so the terminal can query or roll
    // back while the new engine is being observed.
    for (;;) {
      const current = (await readJournal(this.root)).updates.at(-1);
      if (current?.updateId !== id || current.rollbackReason || current.observation?.outcome !== 'observing') {
        return this.status(id);
      }
      const state = await readExecution(this.ports.activation, current);
      if (!isActivated(current.selection, state)) throw localFailure('EFFECT_UNKNOWN');
      const writer = state.writer;
      const { observedAtMs } = current.observation;
      let failure: { reason: string; crashRef?: string } | void;
      try { failure = await this.ports.probe(writer); }
      catch (error) { failure = { reason: String(error) }; }
      const remaining = observedAtMs + this.timing.observationMs - Date.now();
      if (failure === undefined && remaining > 0) {
        await delay(Math.min(remaining, this.timing.probeIntervalMs));
        continue;
      }
      await this.exclusive(async () => {
        const journal = await readJournal(this.root);
        const record = journal.updates.at(-1);
        if (record?.updateId !== id || record.rollbackReason || record.observation?.outcome !== 'observing' ||
            !sameWriterEpoch(record.observation.writer, writer)) return;
        if (failure) await this.beginRollback(journal, record, failure.reason, true, failure.crashRef);
        else {
          const state = await readExecution(this.ports.activation, record);
          if (!isActivated(record.selection, state)) throw localFailure('EFFECT_UNKNOWN');
          record.observation = { updateId: id, writer, outcome: 'healthy', observedAtMs: Date.now() };
          await saveJournal(this.root, journal, this.options);
        }
      });
      return this.status(id);
    }
  }

  // Task-31 supplies the exit of the old desktop, including release of its
  // instance lock. Re-read execution after that wait in case a rollback won.
  async restartDesktop(updateId: string, writer: WriterIdentity, oldDesktopExited: Promise<void>) {
    await oldDesktopExited;
    await this.exclusive(async () => {
      if ((await readJournal(this.root)).updates.at(-1)?.updateId !== updateId) return;
      const status = await this.status(updateId);
      if (status.updateId === updateId && status.selection && sameWriterEpoch(status.selection.writer, writer) &&
          ['observing', 'healthy', 'rolledBack', 'activated'].includes(status.stage)) {
        await launchActivatedDesktop(this.root, status.selection);
      }
    });
  }

  // Attach to the authenticated supervisor socket alongside discovery. The
  // caller identity comes from that connection, never from the request body.
  async handle(request: WireCommandEnvelope, caller: Caller): Promise<UpdateStatus | Receipt<UpdateStatus>> {
    const { commandId } = request;
    if (!validRequest(request)) throw localFailure('INVALID_ARGUMENT', commandId);
    if (!same(request.target, this.instance) || !same(caller.source, this.instance)) {
      throw localFailure('INSTANCE_MISMATCH', request.commandId);
    }
    if (caller.principal !== 'owner' && caller.principal !== 'role') throw localFailure('ACCESS_DENIED', request.commandId);
    const requested = request.params.updateId as string | undefined;
    if (request.method === 'runtime.updateStatus') return this.readStatus(requested);
    if (request.method !== 'runtime.rollback') throw localFailure('INVALID_ARGUMENT', commandId);
    const key = JSON.stringify([caller.source.deviceId, caller.principal, caller.subjectId, caller.sourceGeneration, request.commandId]);
    return this.exclusive(async () => {
      const journal = await readJournal(this.root);
      let command = journal.commands.find(item => item.key === key);
      if (request.expectedVersion !== undefined || (command && command.requested !== requested)) throw localFailure('WRITE_CONFLICT', request.commandId);
      if (!command?.result) {
        const record = journal.updates.at(-1);
        if (!record || record.updateId !== (command?.updateId ?? requested ?? record.updateId)) {
          throw localFailure('WRITE_CONFLICT', request.commandId);
        }
        if (!command) {
          command = { key, updateId: record.updateId, ...(requested !== undefined && { requested }) };
          journal.commands.push(command);
        }
        if (record.observation?.outcome === 'rolledBack') {
          const status = await updateStatus(this.root, this.instance, this.ports, record);
          if (status.stage !== 'rolledBack' || !status.writer) throw localFailure('EFFECT_UNKNOWN', commandId);
          command.result = status;
          await saveJournal(this.root, journal, this.options);
          await this.recordCompleted(journal);
        } else {
          // A new rollback persists this binding together with its launch intent.
          if (record.rollbackReason) await saveJournal(this.root, journal, this.options);
          await this.beginRollback(journal, record, 'Rollback requested by ' + caller.subjectId, false);
        }
        if (!command.result) throw localFailure('EFFECT_UNKNOWN', request.commandId);
      }
      return { status: 'applied', commandId: request.commandId,
        commitSequence: command.result.activation!.commitSequence, result: command.result };
    });
  }
}
