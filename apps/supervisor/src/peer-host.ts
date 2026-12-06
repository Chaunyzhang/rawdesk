import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { bootId, readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import type { AuthenticatedExecutionLink } from '@rawdesk/contracts/devices/execution';
import { reconnectTree, registerTreeController } from './reconnect.js';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { freemem } from 'node:os';
import { isDeepStrictEqual as equal } from 'node:util';
import type { CompanyAddress, InstanceAddress } from '@rawdesk/contracts/base';
import type { DeviceObservation } from '@rawdesk/contracts/devices';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { localFailure, localIpcPath } from '@rawdesk/device-transport/local';
import { installManagedTools } from '@rawdesk/system-integrations/git/managed-tools';
import { holderLaunchMessages } from './host-messages.js';
import type { Host, HostMessage } from './host-session.js';
import { readInventory, readLaunch, readRecord } from './inventory.js';
import { releaseRegisteredTree } from './release-tree.js';
import { vendorHosts, type VendorConfig } from './vendor-hosts.js';
import { resolveWorkspace } from './start-tree.js';
import { probeHostAccount } from './account-probe.js';
import type { executorSessionRpc } from './peer-rpc.js';
import type { PeerLaunch, PeerRun } from './peer-executor.js';

const validAccount = getValidator('#/definitions/RegisteredAccount');

interface Profile extends VendorConfig {
  driverId: string; authMode?: string; accountRef?: string; accountConfigVersion?: string; estimatedMicros: number;
  windows: unknown[]; estimatedCredits?: { currency: string; amount: number }; contextCapacity?: object;
  credentials?: Record<string, Record<string,string>>;
  resources?: Record<string, { credentialRef: string; resourceKind?: 'credential' | 'browserIdentity' }[]>;
}
export function officialPeerHost(root: string, local: InstanceAddress, versionRoot: string, sockets: string,
  rpc?: Pick<ReturnType<typeof executorSessionRpc>, 'bind' | 'unbind'>) {
  const hosts = new Map<string, Host>();
  const allocate = vendorHosts(root, local);
  const messages = holderLaunchMessages({ local, instanceRoot: root, stopping: () => false });
  const logins = new Map<string, { company: CompanyAddress; login: NonNullable<DeviceObservation['logins']>[number] }>();
  async function profile(account: RegisteredAccount, model?: string) {
    if (!validAccount(account)) throw localFailure('INVALID_ARGUMENT');
    const { configRef, driverId, authMode, execution } = account.registration;
    if (!equal(execution, local)) throw localFailure('INSTANCE_MISMATCH');
    const config = await readRecord<Profile & { accounts?: Record<string,Profile> }>(join(root, 'execution.json'));
    const entry = config?.accounts && Object.hasOwn(config.accounts, configRef) ? config.accounts[configRef] :
      driverId === 'claude' && authMode === 'subscription' && config?.configDir === configRef && config.accountRef === account.accountRef ? config : undefined;
    if (!entry?.executable || !entry.configDir || !entry.driverVersion || (entry !== config && entry.driverId !== driverId) ||
        (entry.authMode && entry.authMode !== authMode) || !Number.isSafeInteger(entry.estimatedMicros) || entry.estimatedMicros < 0 ||
        !Array.isArray(entry.windows)) throw localFailure('NOT_FOUND');
    return { ...entry, model: model ?? entry.model, account, accountRef: account.accountRef, accountConfigVersion: String(account.version),
      authMode, officialDefaultModel: model === 'official-default' };
  }
  async function retire(launch: PeerLaunch) {
    const { tree, permit } = launch;
    const host = hosts.get(tree.launchId);
    if (host) {
      host.closing = true;
      await host.start?.catch(() => {});
    }
    const entry = await readLaunch(root, tree.launchId);
    await rpc?.unbind(launch);
    if (entry) await releaseRegisteredTree(versionRoot, entry, permit.binding.round, !!host);
    if (host) {
      await host.vendor?.release();
      if (host.child.connected && host.child.kill) {
        const exited = once(host.child, 'exit', { signal: AbortSignal.timeout(5000) });
        host.child.kill('SIGTERM');
        await exited;
      }
      hosts.delete(tree.launchId);
    } else {
      const { pool } = await allocate.capacityFor(versionRoot);
      if (await pool.read(tree.launchId)) await pool.release(tree);
    }
  }
  const run: PeerRun = async (frame, context, signal, callback) => {
    const { launch } = frame, { tree, permit, header, workspace } = launch;
    const { round } = permit.binding, { challenge, account } = context;
    const selected = await profile(account, permit.binding.model);
    const names = permit.binding.businessId ? selected.credentials?.[permit.binding.businessId] ?? {} : {};
    if (!equal(names, context.credentialNames) || selected.driverVersion !== permit.binding.driverVersion) throw localFailure('WRITE_CONFLICT');
    const config = { executable: selected.executable, configDir: selected.configDir, account, driverVersion: selected.driverVersion,
      model: permit.binding.model, accountRef: account.accountRef, accountConfigVersion: String(account.version), authMode: selected.authMode,
      officialDefaultModel: selected.officialDefaultModel, systemPrompt: context.systemPrompt, settingsVersion: context.settingsVersion,
      ...(selected.sharedRoot && { sharedRoot: selected.sharedRoot }) };
    const resolved = await resolveWorkspace(root, local, workspace);
    const dir = join(sockets, tree.launchId);
    await mkdir(dir, { mode: 0o700, recursive: true });
    const wrapperPath = await installManagedTools(join(root, 'trees', tree.launchId, 'bin'),
      [process.execPath, join(versionRoot, 'bin/cli.js'), '--managed-tool', localIpcPath(dir, 'git.sock')], process.env.PATH);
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
    let spending = false, opened = false, lossReported = false;
    const cliSecret = rpc && randomBytes(32).toString('base64url');
    const cliTokenDigest = cliSecret && createHash('sha256').update(cliSecret).digest('hex');
    let grants: { environment: Record<string, string>; driverLaunchId: string } | undefined;
    const company = { ...header.sender, companyId: round.role.companyId };
    const original = { workspace: resolved, config, challenge, wrapperPath, ownership: { route: 'remote' as const, company, execution: local, tree } };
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
      if (!opened) { complete.reject(Error('Remote driver disconnected')); return; }
      if (!lossReported && !current.closing && !signal.aborted) {
        lossReported = true;
        void callback('failed', { uncertain: true }).catch(() => {});
      }
    };
    const startupTimeout = setTimeout(() => complete.reject(Error('Remote driver startup timed out')), 30_000).unref();
    const lost = () => {
      closed();
      if (spending && child.connected) child.send({ method: 'disconnect' });
    };
    const handle = async (message: HostMessage) => {
      signal.throwIfAborted();
      if (current.closing || hosts.get(tree.launchId) !== current) throw localFailure('HOST_OFFLINE');
      const reply = (result: unknown) => { if (child.connected) child.send({ id: message.id, result }); };
      switch (message.method) {
        case 'accountProbed': return; // The bound account sampler owns this reply.
        case 'opened': opened = true; complete.resolve(); return;
        case 'unconfirmed': case 'invalidDriverReport': closed(); return;
        case 'resource': await messages.resource({ current }, message); return;
        case 'launch': {
          if (!grants || message.params.cwd !== resolved.cwd) throw localFailure('ACCESS_DENIED');
          const { command, args } = message.params;
          if (command !== config.executable) {
            // The Claude SDK invokes Node for script entries. Pin its interpreter before the proxy spawns it.
            if (account.registration.driverId !== 'claude' || config.executable.startsWith('-') || !/\.(?:[cm]?js|jsx|tsx?)$/.test(config.executable) ||
                (command !== 'node' && command !== process.execPath) || !Array.isArray(args) || args[0] !== config.executable)
              throw localFailure('ACCESS_DENIED');
            message.params.command = process.execPath;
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
          grants = undefined;
          current.environment = {};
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
        case 'report': reply(await callback('report', message.params)); return;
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
      child.send({ method: 'open', open, challenge, registration, config, wrapperPath, ...resolved, sockets: dir,
        checkpoint: join(root, 'trees', tree.launchId, 'driver.json'), credentialNames: names });
      await complete.promise;
    } finally { clearTimeout(startupTimeout); grants = undefined; }
  };
  return { run, retire,
    async inspect(launch: PeerLaunch, link: AuthenticatedExecutionLink) {
      const entry = await readLaunch(root, launch.tree.launchId);
      if (!entry?.proxy || !entry.agent || !equal(entry.tree, launch.tree)) return false;
      const header = { ...launch.header, connectionGeneration: link.connectionGeneration,
        engineLaunchId: link.engineLaunchId, requestId: randomUUID() };
      const request: import('@rawdesk/contracts/tree').TreeChallenge = { kind: 'tree.challenge', tree: launch.tree, challenge: randomUUID(), header };
      const [boot, processes] = await Promise.all([bootId(versionRoot), readProcessSnapshot(versionRoot)]);
      await reconnectTree(entry, { execution: local, bootId: boot, processes }, { request, expectedRound: launch.permit.binding.round, proxyHeader: header },
        async (entry, header) => { await registerTreeController(versionRoot, entry, header); });
      const current = hosts.get(launch.tree.launchId);
      if (current) current.header = header;
      const checkpoint = await readRecord<{ admission?: { permit: unknown; requestId: string; digest: string } }>(
        join(root, 'trees', launch.tree.launchId, 'driver.json'));
      return equal(checkpoint?.admission?.permit, launch.permit) && checkpoint?.admission?.requestId === launch.header.requestId &&
        checkpoint.admission.digest === launch.parameterDigest;
    },
    async describe(account: RegisteredAccount, model?: string) {
      const data = await profile(account, model);
      return { accountRef: account.accountRef, driverVersion: data.driverVersion, contextCapacity: data.contextCapacity,
        estimate: { estimatedMicros: data.estimatedMicros, windows: data.windows, estimatedCredits: data.estimatedCredits },
        credentialNames: data.credentials, credentialRefs: Object.fromEntries([...new Set([...Object.keys(data.credentials ?? {}), ...Object.keys(data.resources ?? {})])]
          .map(business => [business, [...Object.keys(data.credentials?.[business] ?? {}), ...(data.resources?.[business] ?? [])]])) };
    },
    async probe(probe: Parameters<typeof probeHostAccount>[3], company: CompanyAddress, signal: AbortSignal) {
      const result = await probeHostAccount(root, versionRoot, hosts, probe, signal, company);
      const { accountRef, registration } = probe.account;
      logins.set(JSON.stringify([company.deviceId, company.instanceId, company.companyId, accountRef]), { company, login: { driverId: registration.driverId, accountRef, observedAtMs: Date.now(),
        ...((result?.state as {state?: string})?.state === 'loginRequired' ? { state: 'invalid' as const } :
          result?.authenticated === true ? { state: 'loggedIn' as const } : { state: 'unknown' as const, reason: 'noOfficialObservation' }) } });
      return result;
    },
    async metrics(company?: CompanyAddress) {
      const capacity = await allocate.capacityStatus(versionRoot).catch(() => undefined);
      const entries = await readInventory(root);
      // A guardian restart clears hosts but leaves the original processes alive.
      const active = entries.length ? await Promise.all([bootId(versionRoot), readProcessSnapshot(versionRoot)])
        .then(([boot, processes]) => entries.filter(entry => entry.bootId === boot && entry.proxy && entry.agent &&
          [entry.proxy, entry.agent].every(id => {
            const actual = processes.get(id.pid);
            return actual && sameProcess(actual, id);
          })).length).catch(() => undefined) : 0;
      return { availableMemoryBytes: capacity?.availableBytes ?? freemem(), queuedLaunchIds: capacity?.queuedLaunchIds ?? [],
        ...(active !== undefined && { activeSessions: active }), ...(capacity?.reservedBytes !== undefined && { reservedBytes: capacity.reservedBytes }),
        logins: [...logins.values()].filter(entry => !company || equal(entry.company, company)).map(entry => entry.login) };
    },
    detach() { allocate.detach(); }
  };
}
