import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import type { Socket } from 'node:net';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { BroadcastChannel, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { registered } from '@rawdesk/artifact-store/delivery';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute, type CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { operations as approvalOps } from '@rawdesk/contracts/approval/operations';
import { getValidator as approvalValidator } from '@rawdesk/contracts/approval/validate';
import type { CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { operations as originalOps } from '@rawdesk/contracts/original/operations';
import { getValidator as originalValidator } from '@rawdesk/contracts/original/validate';
import { operations as ownerOps } from '@rawdesk/contracts/owner/operations';
import { getValidator as ownerValidator } from '@rawdesk/contracts/owner/validate';
import { operations as roundOps } from '@rawdesk/contracts/round/operations';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { operations as workOps } from '@rawdesk/contracts/work/operations';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';
import { engineAt, localFailure } from '@rawdesk/device-transport/local';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { startCompanyReader } from '@rawdesk/sqlite-store/read-worker';
import { openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';
import {
  notifyDecisions, approvalRequestCommand, approvalDecisionCommands, managedToolActions,
} from './execution/approval-commands.js';
import { failure, deliveryStore } from './execution/broker.js';
import { interventionAssembly, interventionMailHandler, interruptHandler } from './execution/intervene.js';
import { wake } from './execution/open-round.js';
import type { IdleRound } from './execution/prepare-round.js';
import { roundWriterActions } from './execution/reconnect-actions.js';
import { assignmentSettings, budgetCommands } from './execution/round-config.js';
import { type LiveControl, roundControls } from './execution/round-control.js';
import { roundLinkMessages, roundPermitMessages, roundReportMessages } from './execution/round-messages.js';
import { mailSchedule } from './execution/schedule.js';
import { prepareMailWake } from './execution/wake.js';
import { workCommands } from './execution/work-commands.js';
import { callCli, createSessionTools } from './mcp/server.js';
import { serveRuntimeControl } from './runtime/control-worker.js';
import { startCollection } from './runtime/final-collection.js';
import { createFinalReaders, serveFinalReader } from './runtime/final-reader.js';
import { bindRuntimeWriter } from './runtime/handoff.js';
import { maxControlIdBytes, controls, ownerControlCommands } from './runtime/owner-control.js';
import { prepareCandidate } from './runtime/prepare.js';
import {
  groups, readTools, cliMethods, cliWire, companyReaders, companySessions, sessionReadContext,
} from './runtime/readers.js';
import { runtimeActions } from './runtime/writer-actions.js';
import { type CompanyCommand, companyCommit, writerControl } from './runtime/writer-commands.js';
import { type Start, runtimeKey, privateMethod, type Cut, sources, companyFile } from './runtime/writer-config.js';
import { mailHandlers, startEngine, type EngineAssembly } from './server.js';

const entry = new URL(import.meta.url);
const finalReaders = createFinalReaders(entry);

function assemble(options: Start): EngineAssembly {
  const enrollment = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
  const control = controls(options, enrollment);
  control.load();
  const validateOwner = ownerValidator();
  return {
    writerEntry: entry, writerData: { options, enrollment },
    groups: [
      { operations: { [privateMethod]: { kind: 'command' } }, validate: wire => !!runtimeKey &&
        (wire as WireCommandEnvelope)?.params?.key === runtimeKey && (wire as WireCommandEnvelope).method === privateMethod },
      ...interventionAssembly.groups!, { operations: originalOps, validate: originalValidator() },
      { operations: approvalOps, validate(wire) {
        control.load();
        return approvalValidator()(wire);
      } },
      { operations: workOps, validate: workValidator() }, { operations: cliMethods, validate: cliWire },
      { operations: roundOps, validate: roundValidator() },
      { operations: ownerOps, validate(wire) {
        if (!validateOwner(wire)) return false;
        control.load();
        return true;
      } },
    ],
    readers: companyReaders(options, control, finalReaders),
  };
}

function companyWriter(options: Start, company: CompanyAddress) {
  const db = existsSync(workerData.path) ? openRuntimeDatabase(workerData) : openCompanyDatabase(workerData);
  const previous = options.previous.find(w => isDeepStrictEqual(w.company, company));
  const candidate = options.candidate && isDeepStrictEqual(options.candidate.company, company) ? options.candidate : undefined;
  const identity: WriterIdentity = candidate ?? { company, build: options.build, engineLaunchId: options.launch,
    writerEpoch: previous?.writerEpoch ?? 1 };
  const cut: Cut = { proxyWatermarks: [] };
  const bound = bindRuntimeWriter(db, identity, sources(options, cut));
  const state = { relinquished: false, active: !candidate, closing: false };
  if (state.active) bound.start(previous);
  const collection = startCollection(finalReaders, options, company, db, bound.transactions);
  if (state.active && !previous) collection.register(identity);
  if (state.active) collection.start();
  const writer = collection.writer;
  const control = controls(options, workerData.enrollment);
  const committed = new BroadcastChannel(options.launch + '/' + company.companyId);
  const mail = mailHandlers(options.presets, company);
  const root = options.endpoint.instanceRoot;
  const idle = new Map<string, IdleRound>();
  const sockets = new Set<Socket>();
  const actor: AuthenticatedCaller = { source: options.instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const commit = companyCommit(writer, company, actor);
  const reader = startCompanyReader(workerData);
  const sessions = companySessions(db);
  const artifactStore = deliveryStore(options, company.companyId, query => reader.request(query));
  const assignments = assignmentHandlers({
    artifacts: { registered }, sessions,
    settingsFor: assignmentSettings(options, company),
  });
  const mutations = new Map<string, CommandHandler>(Object.entries(assignments));
  mutations.set('conversation.send', interventionMailHandler(mail('conversation.send')));
  mutations.set('occupancy.interrupt', interruptHandler);
  const liveControls = new Map<string, LiveControl>();
  const { schedule, recover } = mailSchedule({ db, state, liveControls, wake: (role, unsent) => wake(wakeDeps, role, unsent) });
  const decisionsChanged = notifyDecisions(options, company);
  const controlForRound = roundControls({ options, db, commit, state, liveControls, schedule });
  const work = workCommands({
    options, company, db, writer, commit, mutations, artifactStore, liveControls, committed, decisionsChanged, schedule,
  });
  const writeHandlers = new Map(work.handlers);
  writeHandlers.set('approvals.request', approvalRequestCommand({ options, company, db, writer, committed, decisionsChanged }));
  const cliTools = createSessionTools(groups, writeHandlers);
  const readContext = sessionReadContext(company, query => reader.request(query));
  const tools = createSessionTools(groups, new Map([...readTools(assemble(options).readers!, readContext), ...writeHandlers]));
  const wakeDeps = {
    options, company, db, commit, state, idle, sockets, liveControls, tools, sessions, committed, controlForRound, schedule,
    prepareWake: prepareMailWake,
    messages: new Map(Object.entries({
      ...roundLinkMessages,
      ...roundPermitMessages,
      ...roundReportMessages,
    })),
  };
  const actions = new Map(Object.entries({
    ...runtimeActions({ options, company, actor, commit, mail, cut, bound, collection, state, schedule, recover }),
    ...roundWriterActions({ db, commit, identity, root, liveControls, controlForRound, tools, sessions, committed, schedule }),
    ...managedToolActions({ options, company, db, writer, commit, committed }),
  }));
  const commands = new Map<string, CompanyCommand>([
    ...writeHandlers,
    ...Object.entries(ownerControlCommands(writer, decisionsChanged)),
    ...Object.entries(budgetCommands(root, writer, schedule)),
    ...Object.entries(approvalDecisionCommands({ options, company, db, writer, committed, decisionsChanged, schedule })),
  ]);
  commands.set(privateMethod, writerControl(identity, db, actions));
  commands.set('session.command', (command, caller) => callCli(cliTools, sessions, String(command.params.secret), caller.source,
    options.instance, command.params.command as WireCommandEnvelope));
  commands.set('organization.create', (command, caller) => execute(writer, command, caller, mail(command.method)));

  const port = parentPort!;
  port.on('message', async (message: { id: number; input: { command: WireCommandEnvelope; caller: AuthenticatedCaller } } | null) => {
    if (message === null) {
      state.closing = true;
      for (const socket of sockets) socket.destroy();
      await Promise.allSettled(work.pending.values());
      await collection.close();
      await reader.close();
      committed.close();
      db.close();
      port.close();
      return;
    }
    const { command, caller } = message.input;
    try {
      const registered = control.forCaller(caller);
      const handle = commands.get(command.method);
      if (!handle) throw localFailure('INVALID_ARGUMENT', command.commandId);
      port.postMessage({ id: message.id, result: await handle(command, caller, registered) });
    } catch (error) {
      port.postMessage({ id: message.id, error: failure(error, command.commandId) });
    }
  });
  if (!previous && !candidate && !options.initial?.some(c => c.companyId === company.companyId)) setImmediate(recover);
}

if (!isMainThread && workerData.finalReader) serveFinalReader(workerData);
else if (!isMainThread && workerData.runtimeControl) serveRuntimeControl(parentPort!, workerData.endpoint, workerData.key, workerData.toolPath);
else if (!isMainThread) companyWriter(workerData.options, workerData.company);
else {
  if (!process.send) throw new Error('Engine requires supervisor registration');
  const [options] = await once(process, 'message') as [Start];
  if (!process.argv.includes('--instance=' + options.instance.instanceId) || options.endpoint.instanceId !== options.instance.instanceId ||
      [process.env.RAWDESK_INSTANCE_ID, process.env.RAWDESK_INSTANCE].some(id => id !== undefined && id !== options.instance.instanceId) ||
      (process.env.RAWDESK_INSTANCE_ROOT !== undefined && (!existsSync(process.env.RAWDESK_INSTANCE_ROOT) ||
       !existsSync(options.endpoint.instanceRoot) || realpathSync.native(process.env.RAWDESK_INSTANCE_ROOT) !== realpathSync.native(options.endpoint.instanceRoot))) ||
      basename(process.cwd()) !== options.buildId)
    throw localFailure('INSTANCE_MISMATCH');
  const abandoned = () => process.exit(1);
  process.once('disconnect', abandoned);
  if (!process.connected) abandoned();
  if (options.prepare) {
    const p = options.prepare;
    await prepareCandidate({ instance: options.instance, engineLaunchId: options.launch, buildId: basename(process.cwd()) }, {
      ...p, instanceRoot: options.endpoint.instanceRoot,
      database: { path: companyFile(options, p.previousWriter.company.companyId), company: p.previousWriter.company },
      verifyInstalled: async () => p.signed,
      probe: (_copy, registration) => engineAt(options.endpoint, registration.engineLaunchId).query({
        method: 'runtime.status', protocolMajor: 1, commandId: randomUUID(), target: options.instance, params: {},
      }),
      async recordPrepared(_writer, prepared) {
        const reply = once(process, 'message');
        process.send!({ prepared });
        const [ack] = await reply;
        if (ack?.prepared !== prepared.nextEngineLaunchId) {
          if (ack?.error && typeof ack.error === 'object') throw ack.error;
          throw new Error(ack?.error ?? 'Preparation was not committed on the original writer');
        }
      },
    }).catch(async error => {
      const preparationError = error instanceof Error && !('code' in error) ? error.message
        : error instanceof Error ? { ...error, message: error.message } : error;
      if (process.connected) await new Promise<void>(done => process.send!({ preparationError }, undefined, undefined, () => done()));
      throw error;
    });
  }
  const publications = new BroadcastChannel(options.launch + '/published');
  publications.onmessage = event => { if (process.connected) process.send!(event.data); };
  const engine = await startEngine(options, assemble(options));
  const stop = () => { publications.close(); void engine.close().then(finalReaders.closeFinalReaders).finally(() => process.exit()); };
  process.off('disconnect', abandoned);
  process.once('disconnect', stop);
  process.once('SIGTERM', stop);
  const companies = [...options.previous, ...(options.initial ?? []).map(company => ({ company, writerEpoch: 1 }))];
  for (const { company, writerEpoch } of companies) {
    const writer = { company, writerEpoch, build: options.build, engineLaunchId: options.launch };
    const receipt = await engineAt(options.endpoint, options.launch).command({ method: privateMethod, protocolMajor: 1,
      commandId: randomUUID(), target: writer.company, params: { key: runtimeKey, writer, action: 'ready' } });
    if ('error' in receipt) throw receipt.error;
  }
  process.send(engine.registration);
}
