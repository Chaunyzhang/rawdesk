import { companyBinding, firstCompanyThreads } from './runtime/company-threads.js';
import { publishInboxChanges } from '@rawdesk/command-runtime/inbox-commands';
import { watchExecutionConfig } from './execution/account-config.js';
import { companyAgentProfiles, rescanAgents } from './execution/agent-commands.js';
import { artifactLeaseCommits, artifactTransport, companyArtifacts } from './execution/peer-artifacts.js';
import { peerRpcWriter, sessionWorkspaceAuthority } from './mcp/peer-rpc.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import type { Socket } from 'node:net';
import { basename, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { BroadcastChannel, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { registered } from '@rawdesk/artifact-store/delivery';
import { executionDeliveries } from './execution/peer-delivery.js';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import { cancelPeerMailHandler } from '@rawdesk/command-runtime/peer-outbox';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { operations as approvalOps } from '@rawdesk/contracts/approval/operations';
import { getValidator as approvalValidator } from '@rawdesk/contracts/approval/validate';
import type { CompanyAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { operations as deviceOps } from '@rawdesk/contracts/devices/operations';
import { getValidator as deviceValidator } from '@rawdesk/contracts/devices/validate';
import { operations as originalOps } from '@rawdesk/contracts/original/operations';
import { getValidator as originalValidator } from '@rawdesk/contracts/original/validate';
import { operations as allOwnerOps } from '@rawdesk/contracts/owner/operations';
import { getValidator as ownerValidator } from '@rawdesk/contracts/owner/validate';
import { operations as allRoundOps } from '@rawdesk/contracts/round/operations';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { engineAt, localFailure } from '@rawdesk/device-transport/local';
import { openCompanyDatabase, watermark } from '@rawdesk/sqlite-store/company-db';
import { openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';
import {
  notifyDecisions, notifyRemoteDecision, approvalRequestCommand, approvalDecisionCommands, managedToolActions,
} from './execution/approval-commands.js';
import { peerReconciliation } from './execution/peer-approval.js';
import { deliveryStore } from './execution/broker.js';
import { companyAccountProbes } from './execution/account-probes.js';
import { reconcileRetiredLaunch } from './execution/prepare-round.js';
import { supervisorPeerExecution } from './execution/peer-placement.js';
import { companyPlacement } from './execution/placement.js';
import { interruptHandler } from './execution/intervene.js';
import { companyMutations, companySkillCommands } from './execution/company-commands.js';
import { companyPeerMail } from './execution/peer-receive.js';
import { peerMailCommits, peerMailTransport, peerMailWriter } from './execution/peer-mail.js';
import { deviceWriter } from './runtime/device-routes.js';
import { publicGroups, accountingVariants, accountingValidator } from './runtime/operation-groups.js';
import { forgetWaitTree, wake } from './execution/open-round.js';
import type { IdleRound } from './execution/prepare-round.js';
import { roundWriterActions } from './execution/reconnect-actions.js';
import { assignmentSettings, budgetCommands, companyPricing, creatorAgent } from './execution/round-config.js';
import { type LiveControl, roundControls } from './execution/round-control.js';
import { roundLinkMessages, roundPermitMessages, liveRoundReportMessages } from './execution/round-messages.js';
import { mailSchedule } from './execution/schedule.js';
import { prepareBoundaryWake } from './execution/round-boundary.js';
import { workCommands } from './execution/work-commands.js';
import { workspaceCommands } from './execution/peer-workspaces.js';
import { callCli, createSessionTools } from './mcp/server.js';
import { serveRuntimeControl } from './runtime/control-worker.js';
import { startCollection } from './runtime/final-collection.js';
import { createFinalReaders, serveFinalReader } from './runtime/final-reader.js';
import { bindRuntimeWriter } from './runtime/handoff.js';
import { maxControlIdBytes, controls, ownerControlCommands } from './runtime/owner-control.js';
import { prepareForSupervisor } from './runtime/prepare.js';
import {
  groups, readTools, cliMethods, cliWire, companyReaders, companySessions, sessionReadContext,
} from './runtime/readers.js';
import { runtimeActions } from './runtime/writer-actions.js';
import { type CompanyCommand, companyCommit, serveWriterCommands, writerControl } from './runtime/writer-commands.js';
import { type Start, runtimeKey, privateMethod, type Cut, sources } from './runtime/writer-config.js';
import { mailHandlers, startEngine, type EngineAssembly } from './server.js';

const { 'budget.read': _roundBudget, ...roundOps } = allRoundOps;
const { 'budget.setLimit': _ownerBudget, 'privacy.setGrant': _ownerGrant, ...ownerOps } = allOwnerOps;
const entry = new URL(import.meta.url);
const binding = workerData?.companyBinding ? await companyBinding(workerData.companyBinding) : workerData;
const firstCompany = firstCompanyThreads(entry);
const finalReaders = createFinalReaders(entry, binding?.readerPort, firstCompany.take);

function assemble(options: Start): EngineAssembly {
  const enrollment = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
  const control = controls(options, enrollment);
  control.load();

  return {
    baseGroup: false, firstCompany, writerEntry: entry, writerData: { options, enrollment },
    groups: [
      { operations: { [privateMethod]: { kind: 'command' } }, validate: wire => !!runtimeKey &&
        (wire as WireCommandEnvelope)?.params?.key === runtimeKey && (wire as WireCommandEnvelope).method === privateMethod },
      { operations: originalOps, validate: originalValidator() },
      { operations: approvalOps, validate: approvalValidator() },
      ...publicGroups.map(({ operations, getValidator }) => ({ operations, validate: getValidator() })), { operations: cliMethods, validate: cliWire },
      { operations: accountingVariants, validate: accountingValidator() },
      { operations: roundOps, validate: roundValidator() },
      { operations: ownerOps, validate: ownerValidator() },
      { operations: { 'privacy.setGrant': deviceOps['privacy.setGrant'] }, validate: deviceValidator() },
    ],
    companyReader: id => finalReaders.companyReader(options, id),
    readers: companyReaders(options, control, finalReaders),
  };
}

function companyWriter(options: Start, company: CompanyAddress) {
  const db = existsSync(binding.path) ? openRuntimeDatabase(binding, { initializeEmpty: binding.initializeEmpty }) : openCompanyDatabase(binding);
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
  const committed = new BroadcastChannel(options.launch + '/' + company.companyId);
  const inboxRows = db.prepare("SELECT 1 FROM current_rows WHERE domain='owner-inbox.item' AND commit_sequence=? LIMIT 1");
  const inboxWriter = publishInboxChanges(collection.writer, sequence => !!inboxRows.get(sequence), sequence => committed.postMessage(sequence));
  const writer = peerMailCommits(artifactLeaseCommits(inboxWriter, options, company, (peer): void => peerArtifacts.unpaired(peer)), (): void => peerMail.notify());
  const control = controls(options, binding.enrollment);
  const root = options.endpoint.instanceRoot;
  const mail = mailHandlers(options.presets, company, dirname(binding.path), creatorAgent(root));
  const idle = new Map<string, IdleRound>();
  const sockets = new Set<Socket>();
  const actor: AuthenticatedCaller = { source: options.instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const commit = companyCommit(writer, company, actor);
  const profiles = companyAgentProfiles(options, db, commit, () => state.active && !state.relinquished && !state.closing,
    () => { committed.postMessage(watermark(db)); setImmediate(schedule); });
  const reader = finalReaders.companyReader(options, company.companyId);
  const devices = deviceWriter(options, company, db, writer, commit, reader.read, committed);
  const mailTransport = peerMailTransport(options, company);
  const peerArtifacts = companyArtifacts(options, company, db, writer, state, artifactTransport(options, company, mailTransport.control),
    sequence => committed.postMessage(sequence));
  const peerMail = peerMailWriter({ db, company, sourceGeneration: actor.sourceGeneration, commit, state,
    mailbox: companyPeerMail(db, company, writer, commit), transport: mailTransport, manifest: peerArtifacts.manifest, artifacts: peerArtifacts,
    publish: sequence => committed.postMessage(sequence), wake: () => setImmediate(schedule) });
  const sessions = companySessions(db);
  const artifactStore = deliveryStore(options, company.companyId, reader.read);
  const delivery = executionDeliveries(options, company, db, commit, writer);
  const assignments = assignmentHandlers({
    executionDelivery: delivery.record,
    artifacts: { registered }, sessions, peerMail: peerMail.services,
    settingsFor: assignmentSettings(options, company, db),
  });
  const mutations = new Map<string, CommandHandler>(Object.entries({ ...assignments, ...companyPricing(db, root),
    ...companyMutations(db, mail, control.localOwner, peerMail.services) }));
  mutations.set('occupancy.interrupt', interruptHandler);
  mutations.set('devices.cancelMail', cancelPeerMailHandler);
  const liveControls = new Map<string, LiveControl>();
  const probes = companyAccountProbes(options, company, db, commit, state, committed);
  const peer = supervisorPeerExecution(options);
  const placement = companyPlacement({ profilesChanged: profiles.publish, peer, db, options, writer, commit, committed, idle, liveControls, closeWorker: assignments['occupancy.close'],
    toolDescriptions: () => JSON.stringify(tools.tools), schedule: () => schedule() });
  const mailWork = mailSchedule({ options, company, db, state, commit, committed, liveControls,
    toolDescriptions: () => JSON.stringify(tools.tools), recoverPlacement: placement.recover, reconcileRetired: launch => reconcileRetiredLaunch(wakeDeps, launch), forget: (role, launch) => forgetWaitTree(idle, role, launch), wake: (role, unsent, occurrence) => wake(wakeDeps, role, unsent, occurrence) });
  const { schedule } = mailWork;
  const recover = peerMail.recover(mailWork.recover);
  const decisionsChanged = notifyDecisions(options, company, liveControls, db);
  const controlForRound = roundControls({ options, db, commit, state, committed, liveControls, schedule });
  const work = workCommands({
    options, company, db, writer, commit, mutations, artifactStore, peerArtifacts, delivery, liveControls, committed, schedule,
    decisionsChanged: (actionId, execution) => notifyRemoteDecision(options, company, execution, actionId),
  });
  const writeHandlers = new Map([...work.handlers, ...placement.handlers, ...Object.entries(companySkillCommands(options, writer, committed)),
    ...workspaceCommands(options, company, writer, work.pending)]);
  writeHandlers.set('actions.reconcile', peerReconciliation(options, db, commit, mutations.get('actions.reconcile')!, work.handlers.get('actions.reconcile')!));
  writeHandlers.set('agents.rescan', rescanAgents(options, writer, commit, profiles.rescanned));
  writeHandlers.set('devices.attachVm', devices.attach);
  writeHandlers.set('approvals.request', approvalRequestCommand({ options, company, db, writer, committed, decisionsChanged }));
  const cliTools = createSessionTools(groups, writeHandlers);
  const readContext = sessionReadContext(company, reader.read);
  const tools = createSessionTools(groups, new Map([...readTools(companyReaders(options, control, finalReaders), readContext), ...writeHandlers]));
  const wakeDeps = { peer,
    options, company, db, commit, state, idle, sockets, liveControls, tools, sessions, committed, controlForRound, schedule,
    probes, prepareWake: prepareBoundaryWake,
    messages: new Map(Object.entries({
      ...roundLinkMessages,
      ...roundPermitMessages,
      ...liveRoundReportMessages(collection.drafts),
    })),
  };
  const actions = new Map(Object.entries({
    ...peerRpcWriter({ commit, state, tools, sessions }),
    deviceTrust: peerMail.trust(devices.trust),
    peerMail: peerMail.incoming, peerArtifact: peerArtifacts.incoming,
    ...runtimeActions({ db, options, company, actor, commit, mail, cut, bound, collection, state, schedule, recover }),
    ...roundWriterActions({ drafts: collection.drafts, observeAccount: probes.observe, db, commit, identity, root, liveControls, controlForRound, tools, sessions, committed, schedule }),
    ...managedToolActions({ options, company, db, writer, commit, committed }),
  }));
  const commands = new Map<string, CompanyCommand>([
    ...writeHandlers,
    ['devices.pair', devices.change], ['devices.unpair', devices.change],
    ...Object.entries(ownerControlCommands(writer, decisionsChanged)),
    ...Object.entries(budgetCommands(root, writer, schedule, db, decisionsChanged)),
    ...Object.entries(approvalDecisionCommands({ options, company, db, writer, committed, decisionsChanged, schedule })),
  ]);
  commands.set(privateMethod, writerControl(identity, db, actions));
  commands.set('session.command', (command, caller) => callCli(cliTools, sessions, String(command.params.secret), caller.source,
    options.instance, command.params.command as WireCommandEnvelope, sessionWorkspaceAuthority(commit)));

  serveWriterCommands(commands, control.forCaller, { state, sockets, close: () => { profiles.close(); peerMail.close(); mailWork.close(); },
    pending: work.pending, collection, committed, db, instanceRoot: root });
  if (!previous && !candidate && !options.initial?.some(c => c.companyId === company.companyId)) setImmediate(recover);
}

if (!isMainThread && binding.finalReader) serveFinalReader(binding);
else if (!isMainThread && binding.runtimeControl) serveRuntimeControl(parentPort!, binding.endpoint, binding.key, binding.toolPath);
else if (!isMainThread) companyWriter(binding.options, binding.company);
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
  if (options.prepare) await prepareForSupervisor(options, options.prepare);
  const publications = new BroadcastChannel(options.launch + '/published');
  publications.onmessage = event => { if (process.connected) process.send!(event.data); };
  const profiles = watchExecutionConfig(options.endpoint.instanceRoot, new BroadcastChannel('execution-config/' + options.launch), 5007);
  const engine = await startEngine(options, assemble(options));
  const stop = () => { profiles.close(); publications.close(); void engine.close().then(finalReaders.closeFinalReaders).finally(() => process.exit()); };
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
