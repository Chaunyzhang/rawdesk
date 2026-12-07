import { compareResumeEvidence, legacyConfigurationDigest, resumeEvidenceReportVersion } from '@rawdesk/contracts/session-resume';
import { driverDeclaration } from './driver-declaration.js';
import { localIpcPath } from '@rawdesk/device-transport/local';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual as equal } from 'node:util';
import type { EngineEndpointRegistration, InstanceAddress } from '@rawdesk/contracts/base';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import type { TreeChallenge, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { installManagedTools } from '@rawdesk/system-integrations/git/managed-tools';
import { launchMessages } from './host-messages.js';
import type { Host, HostMessage, HostSession, OriginalDispatch } from './host-session.js';
import { publishRecord, readLaunch, readRecord } from './inventory.js';
import type { sessionVersions } from './runtime/session-version.js';
import { resolveWorkspace } from './start-tree.js';
import type { vendorHosts } from './vendor-hosts.js';
import { hostRequest, type Origin } from './version-host.js';

type Connect = Parameters<typeof sessionVersions>[3]['connect'];
type Connected = Extract<Awaited<ReturnType<Connect>>, { state: 'connected' }>;
type Context = Parameters<Connect>[0];
type Claim = Parameters<Connect>[1];

async function mcpAddress(directory: string) {
  const peer = createConnection(localIpcPath(directory, 'm-url.sock'));
  try {
    await once(peer, 'connect');
    const lines = createInterface({ input: peer })[Symbol.asyncIterator]();
    const next = await lines.next();
    const url = new URL(next.value!);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !/^\/[A-Za-z0-9_-]+$/.test(url.pathname)) throw Error('Invalid local MCP address');
    return url.href;
  } finally { peer.destroy(); }
}

// The candidate owns a real inventory entry and resumes the native session without a
// business input. The ordinary admitted open later binds this same peer and tree.
export async function prepareVersionHost({ root, local, sockets, hosts, allocate, registerWakeHost, saved, enginePid, ctx, claim, target, registration, environment, systemPrompt, version }: {
  root: string; local: InstanceAddress; sockets: string; hosts: Map<string, Host>; allocate: ReturnType<typeof vendorHosts>;
  registerWakeHost(host: Host): void; saved: Origin; enginePid: number; ctx: Context; claim: Claim; target: VendorRoundRef; registration: EngineEndpointRegistration;
  systemPrompt?: string; environment: Record<string, string>; version: Origin['version'];
}): ReturnType<Connect> {
  if (![claim.tree.launchId, saved.open.tree.launchId].every(id => /^[a-f0-9-]{36}$/.test(id))) throw Error('Invalid session launch identity');
  const { tree } = claim, dir = join(sockets, tree.launchId), journal = join(root, 'trees', tree.launchId);
  const file = join(journal, 'resumed.json'), previous = hosts.get(tree.launchId);
  if (previous || claim.reattach || await readLaunch(root, tree.launchId)) {
    const known = await readRecord<Connected>(file);
    if (known && previous?.verified && previous.child.connected && equal(previous.tree, tree) &&
        equal(known.handshake.positions, claim.positions) && known.handshake.generation === claim.generation) {
      const { loadedProgram, ...recorded } = known.handshake;
      const current = await hostRequest(previous.child, 'resumeStatus', 'resumedStatus', {}).catch(() => undefined);
      if (equal(recorded, current) && equal(loadedProgram, ctx.executable) && compareResumeEvidence(claim, known.handshake) === 'compatible') return known;
    }
    // A lost IPC link or incomplete registry cannot authorize a second writer.
    return { state: 'unconfirmed', reason: 'candidateReattachPending' };
  }
  const workspace = await resolveWorkspace(root, local, saved.open.workspace);
  const header = { ...saved.open.header, engineLaunchId: registration.engineLaunchId, connectionGeneration: 1, requestId: randomUUID() };
  const open = { tree, header, workspace: saved.open.workspace, permit: saved.open.permit };
  const challenge: TreeChallenge = { kind: 'tree.challenge', tree, header: { ...header, requestId: randomUUID() }, challenge: randomUUID() };
  const { driverVersion: _priorVersion, ...priorConfig } = saved.config;
  const legacy = saved.legacySettings ?? (priorConfig.settingsVersion !== undefined && priorConfig.systemPrompt !== undefined &&
    legacyConfigurationDigest(priorConfig) === claim.runtime.configurationDigest
    ? { settingsVersion: priorConfig.settingsVersion, systemPrompt: priorConfig.systemPrompt } : undefined);
  const config = { ...saved.config, driverVersion: version.driverVersion, ...(systemPrompt !== undefined && { systemPrompt }) };
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const wrapperPath = await installManagedTools(join(journal, 'bin'), [process.execPath, join(ctx.versionRoot, 'bin/cli.js'),
    '--managed-tool', localIpcPath(dir, 'git.sock')], process.env.PATH);
  const secretFile = join(journal, 'boundary-cli');
  let secret = randomBytes(32).toString('base64url');
  try { await writeFile(secretFile, secret, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    secret = await readFile(secretFile, 'utf8');
    if (!/^[A-Za-z0-9_-]{43}$/.test(secret)) throw Error('Incomplete prepared session token');
  }
  const credentials = { ...environment, RAWDESK_SESSION_TOKEN: secret, RAWDESK_INSTANCE: local.instanceId, RAWDESK_INSTANCE_ROOT: root,
    RAWDESK_ROLE: JSON.stringify(target.round.role), RAWDESK_WORKSPACE: JSON.stringify(saved.open.workspace) };
  const declaration = await driverDeclaration(ctx.versionRoot, claim.runtime.driverId);
  const evidenceVersion = declaration.resumeEvidenceVersion === resumeEvidenceReportVersion ? resumeEvidenceReportVersion : undefined;
  const vendor = await allocate(config, ctx.versionRoot, open, challenge, () => false);
  if (!vendor) return { state: 'failed', reason: 'incompatible', sourceRef: 'noResumeEncoder/' + tree.launchId };
  const host: Host = { versionRoot: ctx.versionRoot, open, tree, registration, header, child: vendor.peer, vendor, seat: { role: target.round.role,
    occupancyGeneration: target.round.occupancyGeneration }, generation: 0, verified: false, environment: {}, credentialNames: saved.credentialNames,
    boundaryPrepared: true };
  registerWakeHost(host);
  hosts.set(tree.launchId, host);
  const launch = launchMessages({ local, instanceRoot: root, stopping: () => false });
  const original: OriginalDispatch = { challenge, config, workspace, enginePid, wrapperPath,
    lines: { next: async () => ({ done: true, value: undefined }) } };
  async function deliver(message: object) {
    const response = message as { id: string; params?: TreeIdentityReport };
    if (!response.params?.agent || !equal(response.params.tree, tree)) throw Error('Candidate tree did not confirm its agent');
    const url = await mcpAddress(dir);
    host.child.send({ id: response.id, result: url });
  }
  let starting: Promise<unknown> | undefined;
  const forward = async (message: HostMessage) => {
    try {
      if (message.method === 'credentials') { host.child.send({ id: message.id, result: credentials }); return; }
      if (message.method !== 'launch' && message.method !== 'resource') return;
      if (message.method === 'launch') {
        if (message.params.command !== saved.config.executable) throw Error('Candidate requested another vendor program');
        message.params.command = ctx.executable.path;
        message.params.env = { ...(message.params.env as object), ...ctx.environment };
      }
      const binding = { current: host, previous: undefined, original, versionRoot: ctx.versionRoot, dir,
        send(value: object) { void deliver(value).catch(error => host.child.send({ id: message.id, error: String(error) })); } };
      const operation = Promise.resolve(launch[message.method]!(binding as HostSession, message));
      if (message.method === 'launch') starting = operation;
      await operation;
    } catch (error) { host.child.send({ id: message.id, error: String(error) }); }
  };
  host.child.on('message', forward);
  try {
    type Refusal = Extract<Awaited<ReturnType<Connect>>, { state: 'failed' }>;
    const proof = await hostRequest<Omit<Connected['handshake'], 'loadedProgram'> | Refusal>(host.child, 'prepareResume', 'preparedResume', {
      open, challenge, registration, config, ...workspace, wrapperPath, sockets: dir, checkpoint: join(journal, 'driver.json'),
      boundary: { ...(evidenceVersion && { resumeEvidenceVersion: evidenceVersion,
        original: { runtime: claim.runtime, ...(claim.resumeEvidence !== undefined && { resumeEvidence: claim.resumeEvidence }) } }), ...(legacy && { legacySettings: legacy }), checkpoint: join(root, 'trees', saved.open.tree.launchId, 'driver.json'), target, sessionId: claim.sessionId, generation: claim.generation },
      positions: claim.positions, ...(claim.vendorSessionId && { resume: { generation: claim.generation, vendorSessionId: claim.vendorSessionId } }),
    });
    if ('state' in proof) return proof;
    if ((!!evidenceVersion !== (proof.resumeEvidence !== undefined)) || compareResumeEvidence(claim, proof) !== 'compatible')
      return { state: 'unconfirmed', reason: 'runtimeMismatch' };
    const result: Connected = { state: 'connected', handshake: { ...proof, loadedProgram: ctx.executable } };
    await publishRecord(join(journal, 'session-origin.json'), { ...saved, config, version, open, injectedNames: Object.keys(environment), ...(legacy && { legacySettings: legacy }) });
    await publishRecord(file, result);
    return result;
  } catch (error) {
    // Registration precedes spawn. Wait for a launch already handed to the
    // guardian before deciding that this allocation never created a process.
    await starting?.catch(() => {});
    if (!await readLaunch(root, tree.launchId)) {
      host.closing = true;
      try { await vendor.release(); }
      finally { vendor.peer.kill(); hosts.delete(tree.launchId); }
      return { state: 'failed', reason: 'unavailable', sourceRef: 'candidateBeforeLaunch/' + tree.launchId };
    }
    return { state: 'unconfirmed', reason: String(error) };
  } finally { host.child.off('message', forward); }
}
