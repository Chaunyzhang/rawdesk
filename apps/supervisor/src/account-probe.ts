import { hostSystemEnvironment, vendorDescendants } from './host-platform.js';
import { driverDeclaration } from './driver-declaration.js';
import { probeOutput } from './probe-process.js';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { isDeepStrictEqual as equal } from 'node:util';
import { randomUUID } from 'node:crypto';
import { sameWorld, sameInstance } from '@rawdesk/contracts/devices';
import type { InstanceAddress, WorldAddress } from '@rawdesk/contracts/base';
import { loginObservationFor, type AccountProbeResult, type AgentModel, type AgentPermissionMode, type RegisteredAccount } from '@rawdesk/contracts/harness';
import type { TreeRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import { bootId, sameProcess, readProcessSnapshot, verifyTreeIdentity } from '@rawdesk/process-platform/process-identity';
import { challengeTree } from './control.js';
import type { Host } from './host-session.js';
import { ColdStarts, directoryIdentity, subscriptionDirectory, type LocalInventory } from './cold-start.js';
import { readRecord, readLaunch, recordedIdentity } from './inventory.js';

export async function installedAccountStatus(instanceRoot: string, versionRoot: string, config: {
  driverId: string; accountRef: string; executable: string; configDir: string;
}, signal?: AbortSignal, home?: string) {
  const stdout = await probeOutput(process.execPath,
    [join(versionRoot, 'bin/driver-host.js'), '--account-status', JSON.stringify(config)],
    { cwd: instanceRoot, env: { ...hostSystemEnvironment(), PATH: process.env.PATH, ...(home && { HOME: home, USERPROFILE: home }) }, signal, timeout: 7500 });
  return JSON.parse(stdout) as AccountProbeResult | null;
}

export type ModelProbeOptions = {
  execution: InstanceAddress;
  bootId?: string;
  processes?: LocalInventory['processes'];
};

// Claude answers initialize, Codex answers model/list, and agy opens a bare session via initialize + session/new.
// The probe owns and reaps its vendor process tree; agy probes serialize on ColdStarts for the shared state root.
export async function installedModels(instanceRoot: string, versionRoot: string, config: {
  driverId: string; executable: string; configDir: string;
}, signal?: AbortSignal, home = homedir(), cold?: ColdStarts | ModelProbeOptions) {
  signal?.throwIfAborted();
  const run = async () => {
    // The same home as discovery, so the owner's default Claude directory is recognised the same way.
    const stdout = await probeOutput(process.execPath,
      [join(versionRoot, 'bin/driver-host.js'), '--models', JSON.stringify(config)],
      { cwd: instanceRoot, env: { ...hostSystemEnvironment(), PATH: process.env.PATH, HOME: home, USERPROFILE: home }, signal, timeout: 10000 });
    return JSON.parse(stdout) as { models: AgentModel[]; permissionModes?: AgentPermissionMode[]; observedAtMs: number; sourceRef: string };
  };
  if (config.driverId !== 'agy') return run();
  let gate: ColdStarts;
  if (cold instanceof ColdStarts) gate = cold;
  else {
    const execution = cold?.execution ?? (await readRecord<{ instance?: InstanceAddress }>(join(instanceRoot, 'local-identity.json')))?.instance;
    if (!execution) throw new Error('Missing execution identity for agy model probe');
    gate = new ColdStarts({
      instanceRoot,
      versionRoot,
      execution,
      bootId: cold?.bootId ?? await bootId(versionRoot),
      ...(cold?.processes && { processes: cold.processes }),
    });
  }
  return gate.withProbe(config.configDir, config.driverId, run, signal);
}

type Probe = { account: RegisteredAccount; tree: TreeRef; session: VendorRoundRef; recovery?: boolean; liveProbe?: boolean };
export async function probeHostAccount(instanceRoot: string, versionRoot: string, hosts: Map<string, Host>, probe: Probe, signal: AbortSignal, remote?: WorldAddress) {
  const { account, tree, session } = probe;
  const host = hosts.get(tree.launchId);
  const { execution, driverId, configRef, authMode } = account.registration;
  if (authMode !== 'subscription' || !/^[0-9a-f-]{36}$/.test(tree.launchId) ||
      (remote ? !sameWorld(remote, session.round.role) || sameInstance(remote, execution) : !sameInstance(execution, session.round.role))) return;
  const entry = await readLaunch(instanceRoot, tree.launchId);
  if (!entry?.proxy || !entry.agent || !equal(entry.tree, tree) || !equal(entry.execution, execution) || (remote && !sameInstance(entry.controller, remote))) return;
  const processes = await readProcessSnapshot(versionRoot);
  const alive = (p: NonNullable<typeof entry.agent>) => processes.has(p.pid) && sameProcess(processes.get(p.pid)!, p);
  const treeExited = !alive(entry.agent) && !alive(entry.proxy);
  const current = () => host && hosts.get(tree.launchId) === host && !host.closing && host.verified && !signal.aborted;
  let sample: (AccountProbeResult & Record<string, unknown>) | undefined;
  const installed = await readRecord<{ accounts?: Record<string, { executable: string; configDir: string; driverId: string; authMode?: string }> }>(
    join(instanceRoot, 'execution.json'));
  const policy = await driverDeclaration(host?.versionRoot ?? versionRoot, driverId);
  const configVersion = String(account.version);
  const profile = installed?.accounts && Object.hasOwn(installed.accounts, configRef) ? installed.accounts[configRef] : undefined;
  if (!profile?.executable || !profile.configDir || profile.driverId !== driverId || (profile.authMode && profile.authMode !== authMode)) return;
  if (policy.singleDeviceSubscription) {
    // The device has a single official subscription slot. A quota snapshot proves use of this bound slot,
    // not an email or a vendor principal. Never use it to merge H-39 identities.
    const pinned = await readRecord(join(subscriptionDirectory(instanceRoot, execution, driverId), 'source.json'));
    if (!equal(pinned, await directoryIdentity(profile.configDir))) return;
  }
  let vendorConnectionGeneration: number | undefined;
  const checkpointPath = join(instanceRoot, 'trees', tree.launchId, 'driver.json');
  if (treeExited && probe.recovery) {
    const checkpoint = await readRecord<{ tree: TreeRef; vendorSessionId: string; vendorConnectionGeneration: number;
      resumableSession?: string; admission?: { permit: { binding: Host['open']['permit']['binding'] } } }>(
      checkpointPath);
    const binding = checkpoint?.admission?.permit.binding;
    if (!checkpoint || !equal(checkpoint.tree, tree) || !equal(binding?.round, session.round) ||
        binding?.accountRef !== account.accountRef || binding.accountConfigVersion !== configVersion ||
        !equal(binding.execution, execution) || checkpoint.vendorSessionId !== session.vendorSessionId ||
        checkpoint.vendorConnectionGeneration !== session.vendorConnectionGeneration ||
        vendorDescendants(processes, entry.proxy, entry.agent).length) return;
    const cfg = { driverId, accountRef: account.accountRef, executable: profile.executable, configDir: profile.configDir };
    const reading = await installedAccountStatus(instanceRoot, versionRoot, cfg, signal);
    if (!reading) return;
    vendorConnectionGeneration = checkpoint.vendorConnectionGeneration;
    sample = { ...reading, resumable: checkpoint.resumableSession === session.vendorSessionId };
  } else {
    if (!probe.liveProbe || !host || !current() || !equal(host.tree, tree) || !equal(host.open.permit.binding.round, session.round) ||
        host.open.permit.binding.accountRef !== account.accountRef || host.open.permit.binding.accountConfigVersion !== configVersion ||
        !equal(host.open.permit.binding.execution, execution)) return;
    const challenge = { kind: 'tree.challenge' as const, tree, challenge: randomUUID(), header: { ...host.header, requestId: randomUUID() } };
    const reply = await challengeTree(entry.controlSocket, challenge);
    const verified = verifyTreeIdentity(processes, recordedIdentity(entry), challenge, reply);
    if (!verified?.agent || !equal(verified.activeRound, session.round) || !current()) return;
    const id = randomUUID();
    sample = await new Promise<Record<string, unknown> | undefined>(resolve => {
      function finish(result?: Record<string, unknown>) {
        clearTimeout(timer);
        host!.child.off('message', receive).off('exit', closed).off('carrierChanged', closed).off('disconnect', closed);
        signal.removeEventListener('abort', closed);
        resolve(result);
      }
      function closed() { finish(); }
      function receive(message: { id: string; method: string; result?: Record<string, unknown> }) {
        if (message.id === id && message.method === 'accountProbed') finish(message.result);
      }
      const timer = setTimeout(closed, 6000).unref();
      host.child.on('message', receive).once('exit', closed).once('carrierChanged', closed).once('disconnect', closed);
      signal.addEventListener('abort', closed, { once: true });
      host.child.send({ id, method: 'accountProbe' }, error => { if (error) closed(); });
    });
    if (!current() || !sample || !equal(account, sample.account) || !equal(sample.tree, tree) || sample.vendorSessionId !== session.vendorSessionId) return;
    const checkpoint = await readRecord<{ tree: TreeRef; vendorSessionId?: string; vendorConnectionGeneration?: number }>(checkpointPath);
    if (checkpoint?.vendorConnectionGeneration !== undefined) {
      if (!equal(checkpoint.tree, tree) || checkpoint.vendorSessionId !== session.vendorSessionId ||
          checkpoint.vendorConnectionGeneration !== session.vendorConnectionGeneration) return;
      vendorConnectionGeneration = checkpoint.vendorConnectionGeneration;
    }
    if (!current()) return;
  }
  const { identityEvidenceRef: _prior, ...registration } = account.registration;
  const loginObservation = loginObservationFor(sample);
  return { state: sample.state, treeExited, resumable: sample.resumable === true,
    ...(loginObservation && { loginObservation }),
    ...(loginObservation?.boundUsageProbe && { boundUsage: true }),
    ordinaryUsageAllowed: sample.ordinaryUsageAllowed, credits: sample.credits, authenticated: sample.authenticated,
    ...(typeof sample.subjectId === 'string' && typeof sample.identitySource === 'string' && {
      identity: { registration, subjectId: sample.subjectId, sourceRef: sample.identitySource } }),
    session: { ...registration, tree, vendorSessionId: session.vendorSessionId, accountRef: account.accountRef, accountVersion: account.version,
      ...(vendorConnectionGeneration !== undefined && { vendorConnectionGeneration }) } };
}
