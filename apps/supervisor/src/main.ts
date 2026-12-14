import { startAgentInventory } from './agent-inventory.js';
import { refreshLoginShell } from './login-shell.js';
import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync, unwatchFile, watchFile } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { localInstanceRoot, localFailure, socketDirectory } from '@rawdesk/device-transport/local';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';
import { createWorktreeHolder } from '@rawdesk/system-integrations/git/worktree';
import { devCandidateFile, openDevInstance } from './dev-instance.js';
import { dispatchControls, hostDispatch } from './host-dispatch.js';
import { launchMessages, reportMessages } from './host-messages.js';
import { hostReconnect, stopDevelopmentHosts } from './host-reconnect.js';
import { type WorkerSeat, type Host, hostSessions } from './host-session.js';
import { hostTools } from './host-tools.js';
import { hostTrees } from './host-trees.js';
import { worldEngines } from './runtime/world-engines.js';
import { startEngineControl } from './runtime/engine-control.js';
import type { RuntimeSupervisor } from './runtime/rollback.js';
import { resolveWorkspace } from './start-tree.js';
import { activePeerRpcWriter, peerRoundRoute } from './peer-round-route.js';
import type { startPairing } from './pairing.js';
import { executorDeliveryOperations, runInstanceMode } from './pairing.js';
import { deviceDispatch } from './pairing-dispatch.js';
import { startSupervisor } from './start.js';
import { peerArtifactRoutes, withArtifactRoutes } from './peer-artifacts.js';
import { peerMailRoutes } from './peer-mail.js';
import { peerDeliveryRoutes } from './peer-delivery.js';
import { workspaceFilesHost } from './workspace-files.js';
import { statfs } from 'node:fs/promises';
import { installCrashCapture } from '@rawdesk/diagnostics/crash';
import { fault } from '@rawdesk/diagnostics/log';
import { startMetrics } from '@rawdesk/diagnostics/metrics';

const { values } = parseArgs({ options: { instance: { type: 'string' } } });
const instanceId = values.instance;
if (!instanceId || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(instanceId)) throw localFailure('INSTANCE_MISMATCH');
const instanceRoot = localInstanceRoot(homedir(), instanceId);
if ([process.env.RAWDESK_INSTANCE_ID, process.env.RAWDESK_INSTANCE].some(id => id !== undefined && id !== instanceId) ||
    (process.env.RAWDESK_INSTANCE_ROOT !== undefined && (!existsSync(instanceRoot) ||
     !existsSync(process.env.RAWDESK_INSTANCE_ROOT) || realpathSync.native(process.env.RAWDESK_INSTANCE_ROOT) !== realpathSync.native(instanceRoot)))) {
  throw localFailure('INSTANCE_MISMATCH');
}
const endpoint = { instanceId, instanceRoot };
await refreshLoginShell();
const versionRoot = process.cwd();
const key = randomBytes(32).toString('hex');
const runtimeReady = Promise.withResolvers<Pick<RuntimeSupervisor, 'handle' | 'status' | 'restartDesktop'>>();
const transfers = new Map<string, ReturnType<typeof Promise.withResolvers<WriterIdentity>>>();
const peerMail = peerMailRoutes();
const peerArtifacts = peerArtifactRoutes(instanceRoot);
let pair: Awaited<ReturnType<typeof startPairing>> | undefined;
const workspaceFiles = workspaceFilesHost(endpoint, versionRoot, () => pair);
const delivery = peerDeliveryRoutes(instanceRoot, workspaceFiles.deliveryAdapter, () => pair);
const peerRounds = peerRoundRoute(endpoint, versionRoot, () => {
  if (!pair) throw localFailure('HOST_OFFLINE');
  return pair;
});
const supervisor = await startSupervisor(endpoint, versionRoot, runtimeReady.promise, key, worldId => {
  if (worldId) return transfers.get(worldId)?.promise;
  if (transfers.size) return Promise.any([...transfers.values()].map(transfer => transfer.promise));
}, config => {
  const options = peerRounds.options(config);
  return { ...options, remote: delivery.remote(config, workspaceFiles.remote(config.address, options.remote)),
    worldRemote: withArtifactRoutes(peerMail.remote, peerArtifacts.remote),
    ...(config.mode === 'world' && {
      requiredPeerOperations: (peer, base) => peer.mode === 'executor' ? [...base, ...executorDeliveryOperations] : base,
    }) };
});
pair = supervisor.pairing;
installCrashCapture(supervisor.diagnostics, { interfaceVersion: 'protocol-1' });
startMetrics(supervisor.diagnostics, { gauges: {
  disk: async () => { const fs = await statfs(instanceRoot); return { freeBytes: fs.bavail * fs.bsize, totalBytes: fs.blocks * fs.bsize }; },
  diagnostics: () => { const last = supervisor.diagnostics.retention.last; return last && { bytes: last.totalBytes, limitBytes: last.limitBytes }; },
} });
peerRounds.start();
await runInstanceMode(supervisor.config, startWorld, () => supervisor.exited);
await peerRounds.close();
await workspaceFiles.close();

async function startWorld() {
  const sockets = socketDirectory(endpoint);
  const local = supervisor.instance;
  const localAgents = startAgentInventory(instanceRoot, versionRoot, local, supervisor.shutdown, undefined, undefined, {
    changed(area) {
      for (const child of supervisor.children.values()) {
        if (child.connected) child.send({ kind: 'inventoryChanged', area }, () => {});
      }
    },
  });
  const instanceId = local.instanceId;
  const development = instanceId === 'prod' ? undefined : openDevInstance(instanceId);
  const hosts = new Map<string, Host>();
  let stoppingDevelopment = false;
  const writers = new Map<string, WriterIdentity>();
  const released = new Set<string>();
  function retire(launchId: string) {
    if (!released.has(launchId) || supervisor.writer?.engineLaunchId === launchId ||
        [...writers.values()].some(writer => writer.engineLaunchId === launchId) ||
        [...hosts.values()].some(host => host.header.engineLaunchId === launchId)) return;
    released.delete(launchId);
    supervisor.children.get(launchId)?.kill();
  }

  const resolvingSeats = new Set<WorkerSeat>();
  const gitTools = await resolveGitTools();
  const worktrees = createWorktreeHolder(instanceRoot, local, gitTools, resolveWorkspace);
  const onError = (error: unknown) => fault(error, { segment: 'runtime-handoff' });
  const stopping = () => stoppingDevelopment;
  const control = startEngineControl(endpoint, versionRoot, key, supervisor);
  const { writerCall } = control;
  peerRounds.rpcWriter(activePeerRpcWriter(writers, transfers, supervisor.endpointFor, writerCall));
  const devices = deviceDispatch(supervisor.pairing, writers, transfers, writerCall, supervisor.endpointFor);
  const tools = hostTools({ sockets, hosts, gitTools, writers, transfers, writerCall, local, supervisor });
  const trees = hostTrees({ instanceRoot, versionRoot, local, sockets, hosts, resolvingSeats, supervisor, worktrees, writers, transfers, writerCall });
  const { releaseSeatTree } = trees;
  const messages = new Map(Object.entries({
    ...launchMessages({ local, instanceRoot, stopping }),
    ...tools.messages,
    ...reportMessages({ closeToolReports: tools.closeToolReports, writerCall, onError }),
  }));
  const serveHost = hostSessions({
    instanceRoot, sockets, local, hosts, writers, transfers, development, stopping, writerCall, tools, releaseSeatTree, retire, messages, onError,
  });
  const { original, control: deliverControl } = dispatchControls({ hosts, writers, transfers, writerCall });
  const serve = hostDispatch({
    verifyBuild: control.verifyBuild,
    key, local, supervisor, instanceRoot, sockets, hosts, resolvingSeats, stopping, releaseSeatTree, serveHost, recordHost: development?.recordHost,
    handlers: new Map(Object.entries({
      peerArtifacts: peerArtifacts.bind(supervisor.pairing, writers, transfers, writerCall, supervisor.endpointFor),
      localAgents: localAgents.dispatch,
      devices, peerMail: peerMail.bind(supervisor.pairing, writers, transfers, writerCall, supervisor.endpointFor), approval: tools.approval,
      peerDelivery: delivery.dispatch(supervisor.endpointFor),
      workspaces: workspaceFiles.dispatch(supervisor.endpointFor),
      peerExecution: peerRounds.worldDispatch(async (world, launch, value, signal) => {
        const writer = writers.get(world.worldId);
        if (transfers.has(world.worldId) || signal.aborted || !writer || writer.engineLaunchId !== launch) throw localFailure('HOST_OFFLINE');
        return writerCall(writer, 'peerRound', value, signal);
      }, local, supervisor.endpointFor),
      original,
      treeControl: trees.treeControl,
      control: deliverControl,
      holder: trees.holder,
    })),
  });
  const reconnect = hostReconnect({ instanceRoot, versionRoot, local, sockets, writers, hosts, writerCall, treePositions: trees.treePositions, stopping, serveHost });
  const { boot, scanPublications, ready } = worldEngines({
    endpoint, versionRoot, sockets, local, supervisor, development, control, writers, transfers, released, retire, trees, reconnect: peerRounds.reconnect(reconnect, writers, w => writerCall(w, 'reconnectRounds')), serve, onError,
  });
  runtimeReady.resolve(ready);
  const stopListener = development && await development.serveStop(async () => {
    stoppingDevelopment = true;
    await stopDevelopmentHosts({ development, hosts, local, sockets, versionRoot });
  }, () => { void supervisor.close(); }, versionRoot);
  const choiceFile = development && join(instanceRoot, devCandidateFile);
  if (choiceFile) watchFile(choiceFile, { persistent: false }, () => { void scanPublications().catch(onError); });
  void boot().catch(onError).finally(supervisor.finishStartup);
  await supervisor.exited;
  await stopListener?.close();
  if (choiceFile) unwatchFile(choiceFile);
  // Detached hosts retain their checkpoints across guardian shutdown. Release the
  // guardian's IPC handles even when a vendor round is still active.
  serve.detachShared();
  for (const { child } of hosts.values()) {
    if (child.connected) child.disconnect();
    child.unref?.();
  }
  await control.terminate();
}
