import { worldBinding, firstWorldThreads } from './runtime/world-threads.js';
import { watchExecutionConfig } from './execution/account-config.js';
import { worldAgentProfiles, rescanAgents } from './execution/agent-commands.js';
import { artifactLeaseCommits, artifactTransport, worldArtifacts } from './execution/peer-artifacts.js';
import { peerRpcWriter, sessionWorkspaceAuthority } from './mcp/peer-rpc.js';
import { once } from 'node:events';
import { existsSync, realpathSync } from 'node:fs';
import type { Socket } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { BroadcastChannel, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { executionDeliveries } from './execution/peer-delivery.js';
import { createWorldConstraintPort, orgSnapshotFromState } from '@rawdesk/command-runtime/constraint-port';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { Receipt, WorldAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { OrganizationObject, OrganizationRelation, PluginSource } from '@rawdesk/contracts/organization';
import { localFailure } from '@rawdesk/device-transport/local';
import { createPluginHost } from '@rawdesk/extensions/host';
import type { ApplyReceipt } from '@rawdesk/extensions/plugin-api';
import { PluginRegistryError } from '@rawdesk/extensions/registry';
import { readOrg } from '@rawdesk/organization/org';
import { organizationObject, type OrganizationReader } from '@rawdesk/organization/relations';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import {
  notifyDecisions, notifyRemoteDecision, approvalRequestCommand, approvalDecisionCommands, managedToolActions,
} from './execution/approval-commands.js';
import { peerReconciliation } from './execution/peer-approval.js';
import { deliveryStore } from './execution/broker.js';
import { worldAccountProbes } from './execution/account-probes.js';
import { reconcileRetiredLaunch } from './execution/prepare-round.js';
import { supervisorPeerExecution } from './execution/peer-placement.js';
import { worldPlacement } from './execution/placement.js';
import { archiveClosesWorker } from './execution/archive-worker.js';
import { interruptHandler } from './execution/intervene.js';
import { worldMutations, worldSkillCommands } from './execution/world-commands.js';
import { worldPeerMail } from './execution/peer-receive.js';
import { peerMailCommits, peerMailTransport, peerMailWriter } from './execution/peer-mail.js';
import { deviceWriter } from './runtime/device-routes.js';
import { engineOperationGroups } from './runtime/operation-groups.js';
import { forgetWaitTree, wake } from './execution/open-round.js';
import type { IdleRound } from './execution/prepare-round.js';
import { roundWriterActions } from './execution/reconnect-actions.js';
import { assignmentSettings, budgetCommands, worldPricing, creatorAgent } from './execution/round-config.js';
import { type LiveControl, roundControls } from './execution/round-control.js';
import { roundLinkMessages, roundPermitMessages, liveRoundReportMessages } from './execution/round-messages.js';
import { mailSchedule } from './execution/schedule.js';
import { prepareMailWake } from './execution/wake.js';
import { checkRoleReadiness } from './execution/role-readiness.js';
import { workCommands } from './execution/work-commands.js';
import { workspaceCommands } from './execution/peer-workspaces.js';
import { callCli, createSessionTools } from './mcp/server.js';
import { serveRuntimeControl } from './runtime/control-worker.js';
import { createFinalReaders, serveFinalReader } from './runtime/final-reader.js';
import { mailCommands, mailHandlers } from './runtime/mail-routes.js';
import { maxControlIdBytes, controls, ownerControlCommands } from './runtime/owner-control.js';
import { prepareForSupervisor } from './runtime/prepare.js';
import {
  groups, readTools, cliMethods, cliWire, worldReaders, worldSessions, sessionReadContext,
} from './runtime/readers.js';
import { runtimeActions } from './runtime/writer-actions.js';
import { type WorldCommand, worldCommit, serveWriterCommands, startWorldCommits, waitForWriters, writerControl } from './runtime/writer-commands.js';
import { type Start, privateMethod, privateWriterGroup } from './runtime/writer-config.js';
import { PLUGIN_RELOAD_METHOD, pluginErrorReceipt } from './runtime/world-runtime.js';
import { defaultPreinstalledPluginsDir, startEngine, type EngineAssembly } from './server.js';

const entry = new URL(import.meta.url);
const binding = workerData?.worldBinding ? await worldBinding(workerData.worldBinding) : workerData;
const firstWorld = firstWorldThreads(entry);
const finalReaders = createFinalReaders(entry, binding?.readerPort, firstWorld.take);

function assemble(options: Start): EngineAssembly {
  const enrollment = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
  const control = controls(options, enrollment);
  control.load();

  return {
    baseGroup: false, firstWorld, writerEntry: entry, writerData: { options, enrollment },
    groups: engineOperationGroups(privateWriterGroup, { operations: cliMethods, validate: cliWire }),
    worldReader: id => finalReaders.worldReader(options, id),
    readers: worldReaders(options, control, finalReaders),
  };
}

async function worldWriter(options: Start, world: WorldAddress) {
  const { db, identity, cut, bound, state, collection, committed, writer: inboxWriter, publish, recoverOnOpen } =
    startWorldCommits(options, world, binding, finalReaders);
  const writer = peerMailCommits(artifactLeaseCommits(inboxWriter, options, world, (peer): void => peerArtifacts.unpaired(peer)), (): void => peerMail.notify());
  const control = controls(options, binding.enrollment);
  const root = options.endpoint.instanceRoot;
  const pluginHost = createPluginHost({
    preinstalledDir: options.pluginsDir ?? defaultPreinstalledPluginsDir(),
    userDir: join(root, 'plugins'),
  });
  await pluginHost.ready;
  const pluginCallers = new WeakMap<AuthenticatedCaller, PluginSource>();
  function readOrgSnapshot(tx: Pick<OrganizationReader, 'world' | 'readRow'>, orgId: string) {
    const org = readOrg(tx, orgId);
    if (!org) return undefined;
    const rows = db.prepare(
      "SELECT domain, id FROM current_rows WHERE domain IN ('organization.node', 'organization.role', 'organization.org', 'organization.relation')",
    ).all() as Array<{ domain: string; id: string }>;
    const objects: OrganizationObject[] = [];
    const relations: OrganizationRelation[] = [];
    for (const row of rows) {
      const current = tx.readRow({ domain: row.domain, id: row.id });
      if (!current) continue;
      if (row.domain === 'organization.relation') {
        relations.push(current.value as OrganizationRelation);
        continue;
      }
      const subjectKind = row.domain === 'organization.org' ? 'org'
        : row.domain === 'organization.node' ? 'node' : 'role';
      const obj = organizationObject(tx, { kind: subjectKind, id: row.id });
      if (obj) objects.push(obj);
    }
    return orgSnapshotFromState(org, objects, relations);
  }
  const constraints = createWorldConstraintPort(
    (tx, orgId) => readOrgSnapshot(tx, orgId),
    pluginHost.constraintPort().check,
  );
  const mail = mailHandlers(
    world,
    dirname(binding.path),
    creatorAgent(root),
    caller => pluginCallers.get(caller),
    constraints,
  );
  const idle = new Map<string, IdleRound>();
  const sockets = new Set<Socket>();
  const actor: AuthenticatedCaller = { source: options.instance, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const commit = worldCommit(writer, world, actor);
  const profiles = worldAgentProfiles(options, db, commit, () => state.active && !state.relinquished && !state.closing,
    () => { committed.postMessage(watermark(db)); setImmediate(schedule); });
  const reader = finalReaders.worldReader(options, world.worldId);
  const devices = deviceWriter(options, world, db, writer, commit, reader.read, committed);
  const mailTransport = peerMailTransport(options, world);
  const peerArtifacts = worldArtifacts(options, world, db, writer, state, artifactTransport(options, world, mailTransport.control),
    publish);
  const peerMail = peerMailWriter({ db, world, sourceGeneration: actor.sourceGeneration, commit, state,
    mailbox: worldPeerMail(db, world, writer, commit), transport: mailTransport, manifest: peerArtifacts.manifest, artifacts: peerArtifacts,
    publish, wake: () => setImmediate(schedule) });
  collection.onPeerLettersCompleted(() => peerMail.notify());
  const sessions = worldSessions(db);
  const artifactStore = deliveryStore(options, world.worldId, reader.read);
  const delivery = executionDeliveries(options, world, db, commit, writer);
  const routes = mailCommands({
    executionDelivery: delivery.record, sessions, peerMail: peerMail.services, settingsFor: assignmentSettings(options, world, db),
    roleReadiness: (tx, role, scope) => checkRoleReadiness(tx, role, scope, { instance: options.instance, instanceRoot: root }),
    constraints,
  }, () => worldMutations(db, mail, control.localOwner, peerMail.services, constraints));
  const mutations = new Map<string, CommandHandler>(Object.entries({
    ...routes.assignments, ...worldPricing(db, root), ...routes.handlers, 'occupancy.interrupt': interruptHandler,
  }));
  const liveControls = new Map<string, LiveControl>();
  const probes = worldAccountProbes(options, world, db, commit, state, committed);
  const peer = supervisorPeerExecution(options);
  const placement = worldPlacement({ profilesChanged: profiles.publish, peer, db, options, writer, commit, committed, idle, liveControls, closeWorker: routes.assignments['occupancy.close'],
    toolDescriptions: () => JSON.stringify(tools.tools), schedule: () => schedule() });
  const mailWork = mailSchedule({ options, world, db, state, commit, committed, liveControls,
    toolDescriptions: () => JSON.stringify(tools.tools), recoverPlacement: placement.recover, reconcileRetired: launch => reconcileRetiredLaunch(wakeDeps, launch), forget: (role, launch) => forgetWaitTree(idle, role, launch), wake: (role, unsent, occurrence) => wake(wakeDeps, role, unsent, occurrence) });
  const { schedule } = mailWork;
  const recover = peerMail.recover(mailWork.recover);
  const decisionsChanged = notifyDecisions(options, world, liveControls, db);
  const controlForRound = roundControls({ options, db, commit, state, committed, liveControls, schedule });
  const work = workCommands({
    options, world, db, writer, commit, mutations, artifactStore, peerArtifacts, delivery, liveControls, committed, schedule,
    decisionsChanged: (actionId, execution) => notifyRemoteDecision(options, world, execution, actionId),
  });
  const writeHandlers = new Map([...work.handlers, ...placement.handlers, ...Object.entries(worldSkillCommands(options, writer, committed)),
    ...workspaceCommands(options, world, writer, work.pending)]);
  writeHandlers.set('actions.reconcile', peerReconciliation(options, db, commit, mutations.get('actions.reconcile')!, work.handlers.get('actions.reconcile')!));
  writeHandlers.set('agents.rescan', rescanAgents(options, writer, commit, profiles.rescanned));
  writeHandlers.set('devices.attachVm', devices.attach);
  writeHandlers.set('organization.archive', archiveClosesWorker(db, mutations.get('organization.archive')!, placement.handlers,
    () => { committed.postMessage(watermark(db)); setImmediate(schedule); }));
  writeHandlers.set('approvals.request', approvalRequestCommand({ options, world, db, writer, committed, decisionsChanged }));
  const applyHandler = writeHandlers.get('organization.apply')!;
  const dbReader = {
    world,
    readRow(ref: { domain: string; id: string }) {
      const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as
        { version: number; value_json: string } | undefined;
      return row ? { version: row.version, value: JSON.parse(row.value_json) } : undefined;
    },
  };
  writeHandlers.set('tools.call', async (command, caller) => {
    try {
      const params = command.params as { pluginId?: string; name: string; input?: unknown };
      const result = await pluginHost.callTool(params, {
        principal: caller.principal === 'role' ? 'role' : 'owner',
        subjectId: caller.subjectId,
        async applyOrganization({ asPlugin, requestId, steps }) {
          const taggedCaller: AuthenticatedCaller = { ...caller };
          pluginCallers.set(taggedCaller, asPlugin);
          const applyCommand: WireCommandEnvelope = {
            protocolMajor: 1,
            commandId: requestId,
            method: 'organization.apply',
            target: world,
            params: { requestId, steps },
          };
          const receipt = await applyHandler(applyCommand, taggedCaller) as Receipt & { result?: unknown };
          if ('error' in receipt) throw receipt;
          return receipt.result as ApplyReceipt;
        },
        async readOrganization(orgId) {
          const snapshot = readOrgSnapshot(dbReader, orgId);
          if (!snapshot) {
            throw new PluginRegistryError('NOT_FOUND', 'orgId', `Organization not found: ${orgId}`,
              `【待产品定】未找到组织 ${orgId}。`);
          }
          return snapshot;
        },
      });
      return { commandId: command.commandId, status: 'applied', commitSequence: watermark(db), result };
    } catch (reason) {
      return pluginErrorReceipt(command.commandId, reason);
    }
  });
  const pluginToolSource = {
    list: () => pluginHost.listTools(),
    findByMcpName: (mcpName: string) => pluginHost.findToolByMcpName(mcpName),
  };
  const cliTools = createSessionTools(groups, writeHandlers);
  const readContext = sessionReadContext(world, reader.read);
  const tools = createSessionTools(groups, new Map([...readTools(worldReaders(options, control, finalReaders), readContext), ...writeHandlers]),
    pluginToolSource);
  const wakeDeps = { peer,
    options, world, db, commit, state, idle, sockets, liveControls, tools, sessions, committed, controlForRound, schedule,
    probes, prepareWake: prepareMailWake,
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
    ...runtimeActions({ db, options, world, actor, commit, mail, cut, bound, collection, state, schedule, recover }),
    ...roundWriterActions({ drafts: collection.drafts, observeAccount: probes.observe, db, commit, identity, root, liveControls, controlForRound, tools, sessions, committed, schedule }),
    ...managedToolActions({ options, world, db, writer, commit, committed }),
  }));
  const commands = new Map<string, WorldCommand>([
    ...writeHandlers,
    ['devices.pair', devices.change], ['devices.unpair', devices.change],
    ...Object.entries(ownerControlCommands(writer, decisionsChanged)),
    ...Object.entries(budgetCommands(root, writer, schedule, db, decisionsChanged)),
    ...Object.entries(approvalDecisionCommands({ options, world, db, writer, committed, decisionsChanged, schedule })),
  ]);
  commands.set(privateMethod, writerControl(identity, db, actions));
  commands.set(PLUGIN_RELOAD_METHOD, async command => {
    await pluginHost.reload();
    return { status: 'applied', commandId: command.commandId, commitSequence: watermark(db), result: {} };
  });
  commands.set('session.command', (command, caller) => callCli(cliTools, sessions, String(command.params.secret), caller.source,
    options.instance, command.params.command as WireCommandEnvelope, sessionWorkspaceAuthority(commit)));

  serveWriterCommands(commands, control.forCaller, { state, sockets, close: () => { profiles.close(); peerMail.close(); mailWork.close(); },
    pending: work.pending, collection, committed, db, instanceRoot: root });
  if (recoverOnOpen) setImmediate(recover);
}

if (!isMainThread && binding.finalReader) serveFinalReader(binding);
else if (!isMainThread && binding.runtimeControl) serveRuntimeControl(parentPort!, binding.endpoint, binding.key, binding.toolPath);
else if (!isMainThread) await worldWriter(binding.options, binding.world);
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
  await waitForWriters(options);
  process.send(engine.registration);
}
