import * as driverDeclarationMod from './driver-declaration.js';
import { hostSystemEnvironment } from './host-platform.js';
import { peerDecisions } from './peer-decisions.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import type { AuthenticatedExecutionLink } from '@rawdesk/contracts/devices/execution';
import * as reconnect from './reconnect.js';
import { challengeTree, interruptTree, stopTree } from './control.js';
import type { TreeChallenge, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { OpenRefused, recordPeerRejection, rejection, type PeerOpenContext, type PeerReport } from './peer-executor.js';
import { createInterface } from 'node:readline';
import { RetainedHost } from './host-reconnect.js';
import { replayCheckpoint } from './peer-streams.js';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { freemem } from 'node:os';
import { isDeepStrictEqual as equal } from 'node:util';
import type { WorldAddress, InstanceAddress } from '@rawdesk/contracts/base';
import { sameWorld, sameInstance, type DeviceObservation } from '@rawdesk/contracts/devices';
import { resolveProfileCapacity, type AgentModelTable, type ProfileCapacity, type ProfileCapacitySpec, type RegisteredAccount } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { connectWithSignal, localFailure, localIpcPath } from '@rawdesk/device-transport/local';
import { installManagedTools } from '@rawdesk/system-integrations/git/managed-tools';
import { agentModelsPath } from './agent-inventory.js';
import { holderLaunchMessages } from './host-messages.js';
import { readChildStopMeasurement, readOriginalAdmission, type Host, type HostMessage } from './host-session.js';
import { readInventory, readLaunch, readRecord } from './inventory.js';
import { releaseRegisteredTree } from './release-tree.js';
import * as vendorHostsMod from './vendor-hosts.js';
import type { VendorConfig } from './vendor-hosts.js';
import { SharedTreePeer } from './shared-tree-peer.js';
import { resolveWorkspace } from './start-tree.js';
import { probeHostAccount } from './account-probe.js';
import type { executorSessionRpc } from './peer-rpc.js';
import type { PeerLaunch, PeerRun } from './peer-executor.js';

const validExecutionFrame = getValidator('#/definitions/ExecutionFrame') as (value: unknown) => value is import('@rawdesk/contracts/harness').ExecutionFrame;
const validAccount = getValidator('#/definitions/RegisteredAccount');
const validTable = getValidator('#/definitions/AgentModelTable');

// The driver host names a vendor refusal of the original session at its open boundary.
function resumeRefusal(reason: string) {
  const kind = /Resume refused: (missingSession|incompatible|sessionMismatch)\b/.exec(reason)?.[1];
  return kind === 'missingSession' ? new OpenRefused('NOT_FOUND', 'execution.resume.sessionMissing') :
    kind === 'incompatible' ? new OpenRefused('PROTOCOL_UNSUPPORTED', 'execution.resume') :
    kind === 'sessionMismatch' ? new OpenRefused('PEER_IDENTITY_MISMATCH', 'execution.resume.vendorSessionId') : undefined;
}
type SourceCheckpoint = { tree: PeerLaunch['tree']; vendorSessionId?: string; vendorConnectionGeneration?: number;
  active?: unknown; protocolRound?: unknown; reports?: unknown[]; extraReports?: unknown[]; admission?: { permit: PeerLaunch['permit'] } };

export function peerScriptInterpreter(executable: string, launch: { command?: unknown; args?: unknown },
  declaration: { scriptEntryWithNode?: boolean }) {
  if (declaration.scriptEntryWithNode !== true || executable.startsWith('-') || !/\.(?:[cm]?js|jsx|tsx?)$/.test(executable) ||
      (launch.command !== 'node' && launch.command !== process.execPath) || !Array.isArray(launch.args) || launch.args[0] !== executable)
    throw localFailure('ACCESS_DENIED');
  return process.execPath;
}

interface Profile extends VendorConfig {
  driverId: string; authMode?: string; accountRef?: string; accountConfigVersion?: string; estimatedMicros: number;
  windows: unknown[]; estimatedCredits?: { currency: string; amount: number };
  contextCapacity?: ProfileCapacity; contextCapacities?: Record<string, ProfileCapacitySpec>;
  credentials?: Record<string, Record<string,string>>;
  resources?: Record<string, { credentialRef: string; resourceKind?: 'credential' | 'browserIdentity' }[]>;
}

// The world host names each credential this account declares exactly as the account does, and adds a variable of its own,
// under the MCP_SECRET_ prefix, for each credential a chosen MCP server names that the account does not.
export function credentialNamesMatch(declared: Readonly<Record<string, string>>, names: Readonly<Record<string, string>>) {
  return Object.entries(declared).every(([ref, name]) => names[ref] === name) &&
    Object.entries(names).every(([ref, name]) => Object.hasOwn(declared, ref) || name.startsWith('MCP_SECRET_'));
}

export function officialPeerHost(root: string, local: InstanceAddress, versionRoot: string, sockets: string,
  rpc?: Pick<ReturnType<typeof executorSessionRpc>, 'bind' | 'unbind'>, verifyBuild?: Parameters<typeof readChildStopMeasurement>[2]) {
  const hosts = new Map<string, Host>();
  const decisions = peerDecisions(root, sockets, hosts);
  const connections = new Map<string, { report: PeerReport; signal: AbortSignal; identity: TreeIdentityReport }>();
  const archives = new Map<string, { finish(): Promise<void> }>();
  async function recovered(message: HostMessage, launch: PeerLaunch) {
    const current = connections.get(launch.tree.launchId);
    if (!current) throw localFailure('HOST_OFFLINE');
    current.signal.throwIfAborted();
    if (message.method === 'handoffReport') {
      return message.params.kind === 'driver.checkpoint'
        ? current.report('reconnectCheckpoint', { identity: current.identity, checkpoint: message.params })
        : current.report('reconnectReport', message.params);
    }
    if (message.method === 'retire') {
      const archive = archives.get(launch.tree.launchId);
      if (!archive) throw localFailure('HOST_OFFLINE');
      await archive.finish();
      return true;
    }
    throw localFailure('PROTOCOL_UNSUPPORTED');
  }
  const allocate = vendorHostsMod.vendorHosts(root, local);
  const messages = holderLaunchMessages({ local, instanceRoot: root, stopping: () => false });
  const logins = new Map<string, { world: WorldAddress; login: NonNullable<DeviceObservation['logins']>[number] }>();
  async function profile(account: RegisteredAccount, model?: string) {
    if (!validAccount(account)) throw localFailure('INVALID_ARGUMENT');
    const { configRef, driverId, authMode, execution } = account.registration;
    if (!equal(execution, local)) throw localFailure('INSTANCE_MISMATCH');
    const config = await readRecord<{ accounts?: Record<string, Profile> }>(join(root, 'execution.json'));
    const entry = config?.accounts && Object.hasOwn(config.accounts, configRef) ? config.accounts[configRef] : undefined;
    if (!entry?.executable || !entry.configDir || !entry.driverVersion || entry.driverId !== driverId ||
        (entry.authMode && entry.authMode !== authMode) || !Number.isSafeInteger(entry.estimatedMicros) || entry.estimatedMicros < 0 ||
        !Array.isArray(entry.windows)) throw localFailure('NOT_FOUND');
    return { ...entry, model: model ?? entry.model, account, accountRef: account.accountRef, accountConfigVersion: String(account.version),
      authMode, officialDefaultModel: (model ?? entry.model) === 'official-default' };
  }
  async function retire(launch: PeerLaunch) {
    const { tree, permit } = launch;
    const host = hosts.get(tree.launchId);
    if (host) {
      host.closing = true;
      decisions.close(host);
      host.environment = {};
      await host.start?.catch(() => {});
    }
    const entry = await readLaunch(root, tree.launchId);
    await rpc?.unbind(launch);
    if (entry) await releaseRegisteredTree(versionRoot, entry, permit.binding.round, !!host);
    if (host) {
      await host.vendor?.release();
      if (host.child instanceof RetainedHost) await host.child.terminate(versionRoot);
      else if (host.child.connected && host.child.kill) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 5000);
        timer.unref?.();
        try {
          const waitEvents: ReadonlyArray<'exit' | 'disconnect'> = host.child instanceof SharedTreePeer ? ['exit', 'disconnect'] : ['exit'];
          await new Promise<void>((resolve, reject) => {
            const cleanups: Array<() => void> = [];
            const finish = (err?: unknown) => {
              for (const off of cleanups.splice(0)) off();
              if (err !== undefined) reject(err);
              else resolve();
            };
            const onAbort = () => finish(ac.signal.reason);
            ac.signal.addEventListener('abort', onAbort, { once: true });
            cleanups.push(() => ac.signal.removeEventListener('abort', onAbort));
            for (const event of waitEvents) {
              const onEvent = () => finish();
              host.child.once(event, onEvent);
              cleanups.push(() => host.child.off(event, onEvent));
            }
            try {
              if (!host.child.kill?.('SIGTERM')) finish();
            } catch (err) {
              finish(err);
            }
          });
        } finally { clearTimeout(timer); }
      }
      hosts.delete(tree.launchId);
    } else {
      const { pool } = await allocate.capacityFor(versionRoot);
      if (await pool.read(tree.launchId)) await pool.release(tree);
    }
    connections.delete(tree.launchId);
    archives.delete(tree.launchId);
  }
  async function retireRejected(launch: PeerLaunch) {
    await retire(launch);
    await recordPeerRejection(root, launch);
  }
  const run: PeerRun = async (frame, context, signal, callback) => {
    const { launch } = frame, { tree, permit, header, workspace } = launch;
    const { round } = permit.binding, { challenge, account } = context;
    const selected = await profile(account, permit.binding.model);
    const scopeKey = permit.binding.scope === 'world' ? 'world' : permit.binding.scopeId;
    const names = context.credentialNames;
    if (!credentialNamesMatch(scopeKey ? selected.credentials?.[scopeKey] ?? {} : {}, names) ||
        selected.driverVersion !== permit.binding.driverVersion) throw localFailure('WRITE_CONFLICT');
    const config = { executable: selected.executable, configDir: selected.configDir, account, driverVersion: selected.driverVersion,
      model: permit.binding.model, ...(permit.binding.reasoningEffort && { reasoningEffort: permit.binding.reasoningEffort }),
      ...(permit.binding.permissionMode && { permissionMode: permit.binding.permissionMode }),
      accountRef: account.accountRef, accountConfigVersion: String(account.version), authMode: selected.authMode,
      officialDefaultModel: selected.officialDefaultModel, systemPrompt: context.systemPrompt, settingsVersion: context.settingsVersion,
      ...(context.mcpServers && { mcpServers: context.mcpServers }), ...(context.mcpWithheld && { mcpWithheld: context.mcpWithheld }),
      ...(selected.sharedRoot && { sharedRoot: selected.sharedRoot }) };
    const resolved = await resolveWorkspace(root, local, workspace);
    const dir = join(sockets, tree.launchId);
    await mkdir(dir, { mode: 0o700, recursive: true });
    const wrapperPath = await installManagedTools(join(root, 'trees', tree.launchId, 'bin'),
      [process.execPath, join(versionRoot, 'bin/cli.js'), '--managed-tool', localIpcPath(dir, 'git.sock')],
      process.env.PATH, process.platform, [process.execPath, join(versionRoot, 'bin/cli.js')]);
    signal.throwIfAborted();
    const open = { kind: 'driver.openRoundV2' as const, ...launch, inputs: frame.inputs };
    const registration = { ...header.sender, engineLaunchId: header.engineLaunchId };
    const vendor = await allocate(config, versionRoot, open, challenge, () => signal.aborted || hosts.get(tree.launchId)?.closing === true);
    if (!vendor) throw localFailure('PROTOCOL_UNSUPPORTED');
    const child = vendor.peer;
    const current: Host = { child, vendor, open, versionRoot, tree, header, seat: round, registration, generation: header.connectionGeneration,
      verified: false, environment: {}, credentialNames: names };
    hosts.set(tree.launchId, current);
    const complete = Promise.withResolvers<void>();
    let spending = false, opened = false, lossReported = false, refused: OpenRefused | undefined;
    let cliSecret = rpc && randomBytes(32).toString('base64url');
    const cliTokenDigest = cliSecret && createHash('sha256').update(cliSecret).digest('hex');
    let grants: { environment: Record<string, string>; driverLaunchId: string } | undefined;
    const world = { ...header.sender, worldId: round.role.worldId };
    const original = { workspace: resolved, config, challenge, wrapperPath, ownership: { route: 'remote' as const, world, execution: local, tree } };
    async function url() {
      const peer = createConnection(localIpcPath(dir, 'm-url.sock'));
      try {
        await once(peer, 'connect');
        let result = '';
        for await (const part of peer) result += part;
        if (!result.trim()) throw Error('Tree MCP address unavailable');
        return result.trim();
      } finally { peer.destroy(); }
    }
    const closed = () => {
      decisions.close(current);
      current.environment = {};
      cliSecret = undefined;
      grants = undefined;
      if (!opened) { complete.reject(refused ?? Error('Remote driver disconnected')); return; }
      if (!lossReported && !current.closing && !signal.aborted) {
        lossReported = true;
        void callback('failed', { uncertain: true }).catch(() => {});
      }
    };
    const startupTimeout = setTimeout(() => complete.reject(Error('Remote driver startup timed out')), 30_000).unref();
    const lost = () => {
      closed();
      if (spending && child.connected) child.send({ method: 'disconnect', remoteApproval: true });
    };
    const handle = async (message: HostMessage) => {
      if (['attached', 'controlled', 'accountProbed', 'toolProbed'].includes(message.method)) return;
      if (current.closing || hosts.get(tree.launchId) !== current) throw localFailure('HOST_OFFLINE');
      const reply = (result: unknown) => { if (child.connected) child.send({ id: message.id, result }); };
      if (message.method === 'handoffReport' || message.method === 'retire') { reply(await recovered(message, launch)); return; }
      if (message.method === 'issuedIntervention') {
        const route = connections.get(tree.launchId);
        (route?.signal ?? signal).throwIfAborted();
        reply(await (route?.report ?? callback)('issuedIntervention', { id: message.params }));
        return;
      }
      signal.throwIfAborted();
      switch (message.method) {
        case 'accountProbed': return; // The bound account sampler owns this reply.
        case 'opened': opened = true; complete.resolve(); return;
        case 'openRejected': complete.resolve(); await retireRejected(launch); return;
        case 'unconfirmed': case 'invalidDriverReport':
          // A resumed open always reports its own outcome, after any vendor loss it caused; only that outcome names a refusal.
          if (!opened && context.resume && message.params?.openFailed !== true) return;
          if (!opened && context.resume && message.method === 'unconfirmed') refused = resumeRefusal(String(message.params.reason));
          closed(); return;
        case 'resource': await messages.resource({ current }, message); return;
        case 'launch': {
          if (!grants || message.params.cwd !== resolved.cwd) throw localFailure('ACCESS_DENIED');
          if (message.params.command !== config.executable) {
            const declaration = await driverDeclarationMod.driverDeclaration(versionRoot, account.registration.driverId);
            message.params.command = peerScriptInterpreter(config.executable, message.params, declaration);
          }
          const delivered = Object.keys(grants.environment);
          const supplied = message.params.env as Record<string, string>;
          if (!supplied || (cliSecret && supplied.RAWDESK_SESSION_TOKEN !== cliSecret) ||
              delivered.some(key => supplied[key] !== grants!.environment[key])) throw localFailure('ACCESS_DENIED');
          let response: { params?: unknown } | undefined;
          await messages.launch({ current, previous: undefined, dir, original, versionRoot, send(value) { response = value; } }, message);
          if (!response?.params) throw Error('Original process not verified');
          if (delivered.some(key => current.environment[key] !== grants!.environment[key])) throw localFailure('ACCESS_DENIED');
          const address = await url();
          const endpoint = new URL(address);
          if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !/^\/[A-Za-z0-9_-]+$/.test(endpoint.pathname) ||
              endpoint.search || endpoint.hash || endpoint.username || endpoint.password) throw localFailure('ACCESS_DENIED');
          const mcp = createHash('sha256').update(endpoint.pathname.slice(1)).digest('hex');
          await callback('confirm', { identity: response.params, names: delivered, driverLaunchId: grants.driverLaunchId,
            ...(cliTokenDigest && { cliTokenDigest, mcpTokenDigest: mcp }) });
          if (cliTokenDigest) await rpc?.bind({ launch, cli: cliTokenDigest, mcp });
          signal.throwIfAborted();
          current.environment = cliSecret ? { ...hostSystemEnvironment(process.platform, current.environment),
            ...Object.fromEntries(['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'PATH', 'LANG', 'LC_ALL', 'RAWDESK_MANAGED_NODE', 'RAWDESK_CLI']
              .flatMap(name => current.environment[name] === undefined ? [] : [[name, current.environment[name]]])),
            ...grants.environment, RAWDESK_SESSION_TOKEN: cliSecret } : {};
          grants = undefined;
          if (cliSecret) await decisions.bind(current, dir, resolved.cwd, launch, signal, callback);
          cliSecret = undefined;
          reply(address);
          return;
        }
        case 'credentials': {
          const result = await callback('credentials', message.params);
          if (result.status !== 'ready') throw Error('Remote process replacement required');
          grants = { environment: result.environment, driverLaunchId: String(message.params.driverLaunchId) };
          reply({ environment: { ...result.environment, RAWDESK_INSTANCE: local.instanceId, RAWDESK_INSTANCE_ROOT: root,
            ...(cliSecret && { RAWDESK_SESSION_TOKEN: cliSecret }),
            RAWDESK_ROLE: JSON.stringify(round.role), RAWDESK_WORKSPACE: JSON.stringify(workspace) }, missing: result.missing, held: result.held });
          return;
        }
        case 'consume': {
          if (!current.verified || !equal(message.params, permit)) throw localFailure('ACCESS_DENIED');
          spending = true;
          const result = await callback('consume', permit);
          if (result === 'notSent') spending = false;
          reply(result);
          return;
        }
        case 'permission': case 'bindDispatch': await decisions.permission(current, message); return;
        case 'report': decisions.reported(current, message.params); reply(await callback('report', message.params)); return;
        default: throw localFailure('PROTOCOL_UNSUPPORTED');
      }
    };
    const receive = (message: HostMessage) => { void handle(message).catch(error => {
      if (message.id && child.connected) child.send({ id: message.id, error: 'Remote driver request failed' });
      complete.reject(error);
    }); };
    child.on('message', receive).once('exit', closed).once('disconnect', closed);
    signal.addEventListener('abort', lost, { once: true });
    child.once('exit', () => {
      signal.removeEventListener('abort', lost);
      child.off('message', receive);
      current.environment = {};
      if (hosts.get(tree.launchId) === current) {
        hosts.delete(tree.launchId);
        void rpc?.unbind(launch).catch(() => {});
      }
    });
    try {
      signal.throwIfAborted();
      const resume = context.resume && { vendorSessionId: context.resume.vendorSessionId, generation: context.resume.generation };
      const meterSource = context.resume && { tree: context.resume.sourceTree, checkpoint: join(root, 'trees', context.resume.sourceTree.launchId, 'driver.json') };
      child.send({ method: 'open', open, challenge, registration, config, wrapperPath, ...resolved, sockets: dir,
        checkpoint: join(root, 'trees', tree.launchId, 'driver.json'), credentialNames: names, ...(resume && { resume, meterSource }) });
      await complete.promise;
    } finally { clearTimeout(startupTimeout); grants = undefined; }
  };
  async function originalAdmission(launch: PeerLaunch, link: AuthenticatedExecutionLink) {
    if (!sameWorld(launch.permit.binding.round.role, link.world) || !sameInstance(link.execution, local) ||
        !equal(launch.permit.binding.execution, local) || !sameInstance(launch.header.sender, link.world))
      throw localFailure('PEER_IDENTITY_MISMATCH');
    return readOriginalAdmission(root, { tree: launch.tree, permit: launch.permit,
      requestId: launch.header.requestId, digest: launch.parameterDigest });
  }
  async function identify(launch: PeerLaunch, link: AuthenticatedExecutionLink, issued?: TreeChallenge, signal?: AbortSignal) {
    const entry = await readLaunch(root, launch.tree.launchId);
    if (!entry?.proxy || !entry.agent || !equal(entry.tree, launch.tree)) throw localFailure('HOST_OFFLINE');
    const header = { ...launch.header, connectionGeneration: link.connectionGeneration,
      engineLaunchId: link.engineLaunchId, requestId: randomUUID() };
    const request: TreeChallenge = issued ?? { kind: 'tree.challenge', tree: launch.tree, challenge: randomUUID(), header };
    const [boot, processes] = await Promise.all([processIdentity.bootId(versionRoot), processIdentity.readProcessSnapshot(versionRoot)]);
    let driverPid = 0;
    const identity = await reconnect.reconnectTree(entry, { execution: local, bootId: boot, processes }, { request, expectedRound: launch.permit.binding.round, proxyHeader: header },
      async (entry, header) => { driverPid = await reconnect.registerTreeController(versionRoot, entry, header, signal); },
      (socket, challenge) => challengeTree(socket, challenge, signal));
    signal?.throwIfAborted();
    const current = hosts.get(launch.tree.launchId);
    if (current) current.header = header;
    return { identity, driver: processes.get(driverPid) };
  }
  async function retained(launch: PeerLaunch, driver: TreeIdentityReport['proxy'], request: TreeChallenge, signal: AbortSignal) {
    const { tree, permit } = launch;
    const peer = connectWithSignal({ path: localIpcPath(join(sockets, tree.launchId), 'sdk.sock') }, signal);
    const lines = createInterface({ input: peer });
    const reader = lines[Symbol.asyncIterator]();
    const handshake = setTimeout(() => peer.destroy(), 5000).unref();
    try {
      await once(peer, 'connect', { signal });
      if (await processIdentity.socketPeerPid(versionRoot, peer) !== driver.pid) throw localFailure('ACCESS_DENIED');
      const first = await reader.next();
      if (first.done) throw localFailure('HOST_OFFLINE');
      const hello = JSON.parse(first.value);
      if (hello?.method !== 'retained' || !equal(hello.params?.tree, tree) || !equal(hello.params.round, permit.binding.round))
        throw localFailure('ACCESS_DENIED');
      signal.throwIfAborted();
      const child = new RetainedHost(driver, peer, hello.params.sharedHost === true);
      const current: Host = { child, tree, open: launch, header: request.header, seat: permit.binding.round, verified: true,
        registration: { ...request.header.sender, engineLaunchId: request.header.engineLaunchId }, generation: request.header.connectionGeneration,
        environment: {}, credentialNames: {} };
      hosts.set(tree.launchId, current);
      child.once('disconnect', () => { if (hosts.get(tree.launchId) === current) hosts.delete(tree.launchId); });
      void (async () => {
        for await (const line of reader) {
          const msg = JSON.parse(line) as HostMessage;
          child.emit('message', msg);
          if (['attached', 'controlled', 'accountProbed', 'toolProbed'].includes(msg.method)) continue;
          const connection = connections.get(tree.launchId);
          const response = msg.method === 'issuedIntervention' && connection
            ? connection.report('issuedIntervention', { id: msg.params }) : recovered(msg, launch);
          void response.then(result => child.send({ id: msg.id, result }),
            () => child.send({ id: msg.id, error: 'Remote driver request failed' }));
        }
      })().catch(() => peer.destroy());
      return current;
    } catch (error) { peer.destroy(); throw error; }
    finally { clearTimeout(handshake); }
  }
  async function exited(id: string) {
    const entry = await readLaunch(root, id);
    if (!entry?.proxy) return true;
    const [boot, processes] = await Promise.all([processIdentity.bootId(versionRoot), processIdentity.readProcessSnapshot(versionRoot)]);
    return entry.bootId !== boot || [entry.proxy, entry.agent].every(identity => {
      const actual = identity && processes.get(identity.pid);
      return !actual || !processIdentity.sameProcess(actual, identity!);
    });
  }
  // The round that last held the vendor session ended and delivered its reports. Drain its archive
  // before the idle tree exits, or show that an exited tree's archive is complete on disk.
  async function retireSource(source: PeerLaunch, resume: NonNullable<PeerOpenContext['resume']>, flushOffline: () => Promise<boolean>) {
    const id = source.tree.launchId;
    const saved = await readRecord<SourceCheckpoint>(join(root, 'trees', id, 'driver.json'));
    if (!saved || !equal(saved.tree, source.tree) || !equal(saved.admission?.permit, source.permit) ||
        saved.vendorSessionId !== resume.vendorSessionId || saved.vendorConnectionGeneration! + 1 !== resume.generation ||
        saved.active || saved.protocolRound || saved.reports?.length || saved.extraReports?.length)
      throw new OpenRefused('WRITE_CONFLICT', 'execution.resume.sourceTree');
    const archive = archives.get(id);
    // The source round already ended. Closing its capture is retirement, not a lost round.
    const resident = hosts.get(id);
    if (resident) resident.closing = true;
    try {
      if (!await exited(id)) {
        if (!archive) throw Error('Resident source tree has no archive stream');
        await archive.finish();
      } else if (!await flushOffline()) throw Error('Exited source tree archive is incomplete');
      await retire(source);
    } catch { throw new OpenRefused('WRITE_CONFLICT', 'execution.resume.sourceTree'); }
  }
  return { run, retire, retireSource,
    archive(id: string, stream: { finish(): Promise<void> }) { archives.set(id, stream); },
    async resume(launch: PeerLaunch, link: AuthenticatedExecutionLink, request: TreeChallenge, active: boolean, report: PeerReport, signal: AbortSignal, archive: (offline?: boolean) => void) {
      if (!equal(request.tree, launch.tree) || !request.challenge || !equal(request.header.sender, launch.header.sender) ||
          !equal(request.header.receiver, local) || request.header.engineLaunchId !== link.engineLaunchId ||
          request.header.connectionGeneration !== link.connectionGeneration) throw localFailure('PEER_IDENTITY_MISMATCH');
      let original: Awaited<ReturnType<typeof identify>>;
      async function returnRejection() {
        const original = await originalAdmission(launch, link);
        if (original?.receipt.state !== 'notSent' || !original.driverLaunchId) return false;
        signal.throwIfAborted();
        await report('retainedReport', { challenge: request.challenge, driverLaunchId: original.driverLaunchId,
          report: rejection(launch, link) });
        await retireRejected(launch).catch(() => {});
        return true;
      }
      async function replay() {
        signal.throwIfAborted();
        if (await returnRejection()) return;
        if (active) await report('recoveryUnknown', {});
        await replayCheckpoint(root, launch, request, report, signal);
        return false;
      }
      if (await returnRejection()) return;
      try { original = await identify(launch, link, request, signal); }
      catch (error) {
        signal.throwIfAborted();
        if (await returnRejection()) return;
        const entry = await readLaunch(root, launch.tree.launchId);
        if (!entry?.proxy || !equal(entry.tree, launch.tree) || !equal(entry.controller, launch.header.sender) ||
            !equal(entry.execution, local)) throw error;
        const [boot, snapshot] = await Promise.all([processIdentity.bootId(versionRoot), processIdentity.readProcessSnapshot(versionRoot)]);
        const current = snapshot.get(entry.proxy.pid);
        if (entry.bootId === boot && current && processIdentity.sameProcess(current, entry.proxy)) {
          const agent = entry.agent && snapshot.get(entry.agent.pid);
          if (entry.agent && agent && processIdentity.sameProcess(agent, entry.agent)) throw error;
          signal.throwIfAborted();
          await reconnect.registerTreeController(versionRoot, entry, request.header, signal);
          archive();
        } else archive(true);
        return replay();
      }
      const { identity, driver } = original;
      signal.throwIfAborted();
      archive();
      const id = launch.tree.launchId;
      let current = hosts.get(id);
      const previous = connections.get(id);
      if (active && current?.child.connected && (previous?.signal === signal && previous.identity.header.engineLaunchId === link.engineLaunchId ||
          !previous && launch.header.connectionGeneration === link.connectionGeneration && launch.header.engineLaunchId === link.engineLaunchId)) return;
      connections.set(id, { report, identity, signal });
      if (active && !current && driver) {
        try { current = await retained(launch, driver, request, signal); }
        catch (error) {
          signal.throwIfAborted();
          const reason = error as { code?: string; error?: { code: string } };
          if (!['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'HOST_OFFLINE'].includes(reason.code ?? reason.error?.code ?? '')) throw error;
        }
      }
      signal.throwIfAborted();
      if (!current?.child.connected || !active) return replay();
      const child = current.child;
      const stop = () => { if (child.connected && connections.get(id)?.signal === signal) child.send({ method: 'disconnect', remoteApproval: true }); };
      signal.addEventListener('abort', stop, { once: true });
      const bound = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      const result = Promise.withResolvers<void>();
      const failed = () => result.reject(localFailure('HOST_OFFLINE'));
      const attached = (message: HostMessage & { error?: string }) => {
        if (message.method === 'attached' && message.id === request.challenge) message.error ? failed() : result.resolve();
      };
      child.on('message', attached).once('exit', failed).once('disconnect', failed);
      bound.addEventListener('abort', failed, { once: true });
      try {
        bound.throwIfAborted();
        child.send({ method: 'reattach', registration: { ...launch.header.sender, engineLaunchId: link.engineLaunchId },
          challenge: { ...request, kind: 'driver.handshake' } }, error => { if (error) failed(); });
        await result.promise;
      } catch {
        signal.throwIfAborted();
        if (!child.connected && hosts.get(id) === current) hosts.delete(id);
        return replay();
      } finally {
        signal.removeEventListener('abort', stop);
        bound.removeEventListener('abort', failed);
        child.off('message', attached).off('exit', failed).off('disconnect', failed);
      }
    },
    approval: decisions.observe,
    async control(launch: PeerLaunch, link: AuthenticatedExecutionLink, p: Record<string, any>, signal: AbortSignal) {
      const { tree, permit } = launch, round = permit.binding.round;
      if (!sameWorld(round.role, link.world) || !sameInstance(permit.binding.execution, link.execution) ||
          !equal(p.tree, tree) || !equal(p.round, round) || typeof p.requestId !== 'string' || !p.requestId) throw localFailure('ACCESS_DENIED');
      const header = { ...launch.header, requestId: p.requestId, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration };
      const socket = localIpcPath(join(sockets, tree.launchId), 'control.sock');
      signal.throwIfAborted();
      if (p.action === 'childStopMeasurement') {
        if (!equal(p.session?.tree, tree) || !equal(p.runtime?.execution, local) || !equal(permit.binding.execution, local)) throw localFailure('ACCESS_DENIED');
        if (verifyBuild) return readChildStopMeasurement(root, hosts, verifyBuild, versionRoot, link.world, p.session, p.runtime).catch(() => undefined);
        return;
      }
      if (p.action === 'interrupt') return interruptTree(socket, { kind: 'tree.interrupt', header, tree, round });
      if (p.action === 'stop') return stopTree(socket, { kind: 'tree.stop', header, tree, round });
      if (p.action !== 'execute' || !validExecutionFrame(p.frame) || !(['interrupt', 'intervene', 'formReply', 'stopSubagent'].includes(p.frame?.intent?.kind) || p.frame?.intent?.kind === 'permissionReply' &&
          link.connectionGeneration === launch.header.connectionGeneration && link.engineLaunchId === launch.header.engineLaunchId) || !equal(p.frame.header, header) ||
          !equal(p.frame.session?.tree, tree) || !equal(p.frame.target?.round, round) || !equal(p.frame.permit, permit)) throw localFailure('ACCESS_DENIED');
      const child = hosts.get(tree.launchId)?.child;
      if (!child?.connected) return { state: 'notSent', sourceRef: p.requestId };
      const id = randomUUID(), reply = Promise.withResolvers<unknown>();
      const receive = (msg: { method: string; id: string; error?: unknown; result?: unknown }) => {
        if (msg.method === 'controlled' && msg.id === id) msg.error ? lost() : reply.resolve(msg.result);
      };
      const lost = () => reply.reject(localFailure('EFFECT_UNKNOWN'));
      child.on('message', receive).once('exit', lost).once('disconnect', lost);
      signal.addEventListener('abort', lost, { once: true });
      try {
        child.send({ method: 'execute', frame: p.frame, id }, error => { if (error) lost(); });
        return await reply.promise;
      } finally {
        signal.removeEventListener('abort', lost);
        child.off('message', receive).off('exit', lost).off('disconnect', lost);
      }
    },
    async inspect(launch: PeerLaunch, link: AuthenticatedExecutionLink) {
      const original = await originalAdmission(launch, link);
      if (original?.receipt.state === 'notSent') return original.receipt;
      await identify(launch, link);
      return original?.receipt;
    },
    async describe(account: RegisteredAccount, model?: string) {
      const data = await profile(account, model);
      const models = await readRecord<{ entries?: Record<string, { driverId?: string; table?: unknown }> }>(agentModelsPath(root)).catch(() => undefined);
      const entry = models?.entries && Object.hasOwn(models.entries, account.registration.configRef)
        ? models.entries[account.registration.configRef] : undefined;
      const listed = entry?.driverId === account.registration.driverId && validTable(entry.table)
        ? entry.table as AgentModelTable : undefined;
      const table = listed?.state === 'listed' ? listed : undefined;
      const { capacity: contextCapacity } = resolveProfileCapacity({
        model: data.model,
        officialDefaultModel: data.officialDefaultModel,
        contextCapacity: data.contextCapacity,
        contextCapacities: data.contextCapacities,
      }, table);
      return { accountRef: account.accountRef, driverVersion: data.driverVersion, contextCapacity,
        estimate: { estimatedMicros: data.estimatedMicros, windows: data.windows, estimatedCredits: data.estimatedCredits },
        credentialNames: data.credentials, credentialRefs: Object.fromEntries([...new Set([...Object.keys(data.credentials ?? {}), ...Object.keys(data.resources ?? {})])]
          .map(business => [business, [...Object.keys(data.credentials?.[business] ?? {}), ...(data.resources?.[business] ?? [])]])) };
    },
    async probe(probe: Parameters<typeof probeHostAccount>[3], world: WorldAddress, signal: AbortSignal) {
      const result = await probeHostAccount(root, versionRoot, hosts, probe, signal, world);
      const { accountRef, registration } = probe.account;
      logins.set(JSON.stringify([world.deviceId, world.instanceId, world.worldId, accountRef]), { world, login: { driverId: registration.driverId, accountRef, observedAtMs: Date.now(),
        ...((result?.state as {state?: string})?.state === 'loginRequired' ? { state: 'invalid' as const } :
          result?.authenticated === true ? { state: 'loggedIn' as const } : { state: 'unknown' as const, reason: 'noOfficialObservation' }) } });
      return result;
    },
    async metrics(world?: WorldAddress) {
      const capacity = await allocate.capacityStatus(versionRoot).catch(() => undefined);
      const entries = await readInventory(root);
      // A guardian restart clears hosts but leaves the original processes alive.
      const active = entries.length ? await Promise.all([processIdentity.bootId(versionRoot), processIdentity.readProcessSnapshot(versionRoot)])
        .then(([boot, processes]) => entries.filter(entry => entry.bootId === boot && entry.proxy && entry.agent &&
          [entry.proxy, entry.agent].every(id => {
            const actual = processes.get(id.pid);
            return actual && processIdentity.sameProcess(actual, id);
          })).length).catch(() => undefined) : 0;
      return { availableMemoryBytes: capacity?.availableBytes ?? freemem(), queuedLaunchIds: capacity?.queuedLaunchIds ?? [],
        ...(active !== undefined && { activeSessions: active }), ...(capacity?.reservedBytes !== undefined && { reservedBytes: capacity.reservedBytes }),
        logins: [...logins.values()].filter(entry => !world || equal(entry.world, world)).map(entry => entry.login) };
    },
    detach() { for (const host of hosts.values()) decisions.close(host); allocate.detach(); }
  };
}
