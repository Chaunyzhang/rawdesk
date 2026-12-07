import { compareResumeEvidence, type ResumeComparisonInput } from '@rawdesk/contracts/session-resume';
import { hostSystemEnvironment } from '../host-platform.js';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual as equal, promisify } from 'node:util';
import type { CapabilityEvidence, FormPending, HandoffStatus, HostSession, LiveResource, LiveRound, RuntimeIdentity, StreamPosition, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { ProcessIdentity, TreeRef } from '@rawdesk/contracts/tree';
import type { BuildRef } from '@rawdesk/contracts/update';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import type { HostPool } from '../host-pool.js';
import { inventoryKey, publishRecord, readLaunch, readRecord, withInventoryLock } from '../inventory.js';
import { releaseRegisteredTree } from '../release-tree.js';
import { versionDirectory } from './launcher.js';

type Program = { path: string; digest: string; version: string };
type Version = { build: BuildRef; driverVersion: string; executable: Program };
type Running = ResumeComparisonInput & { session: HostSession; vendorSessionId: string; generation: number; version: Version;
  bootId: string; agent: ProcessIdentity };
type ReleaseRequest = { handoffId: string; original: Running; target: VendorRoundRef; positions: StreamPosition[] };
type Claim = { tree: TreeRef; destination: 'candidate' | 'previous' | 'carry'; version: Version; sessionId: string };
type RestoreRequest = ReleaseRequest & { claim: Claim };
type Context = { versionRoot: string; executable: Program; environment: NodeJS.ProcessEnv };
type RestoreFailure = { reason: 'missingSession' | 'incompatible' | 'unavailable'; sourceRef: string };
type Handshake = ResumeComparisonInput & {
  session: HostSession; vendorSessionId: string; generation: number;
  loadedProgram: Program; positions: StreamPosition[];
};

type Ports = {
  // The updater's installedBuildVerifier and the driver's no-session version query.
  sessionEnvironment?(runtime: RuntimeIdentity, version: Version): NodeJS.ProcessEnv;
  verify(build: BuildRef): Promise<unknown>;
  version(path: string, environment: NodeJS.ProcessEnv): Promise<string>;
  probe(context: Context, version: Version, runtime: RuntimeIdentity): Promise<{
    compatible: boolean; sourceRef: string; actualHostBuild?: string; actualDriverVersion?: string; actualExecutableVersion?: string }>;
  inspect(session: HostSession): Promise<ResumeComparisonInput & { checkpoint: Checkpoint; positions: StreamPosition[]; resources: LiveResource[];
    resume: CapabilityEvidence; loadedProgram: Program }>;
  // Executed by the serving host under its safe-point fence. Refuse a changed
  // cut or new callback; on success its protocol writer is already detached.
  seal(request: ReleaseRequest): Promise<{ state: 'sealed'; sourceRef: string; status: HandoffStatus } |
    { state: 'blocked'; reason: string; blockers: HandoffStatus['blockers'] }>;
  // Use HostPool/startTree's durable launch ID. An existing tree is reattached
  // and challenged, never spawned again. Only setup/resume is allowed here.
  // An incomplete launch with no proxy may report failed only after synchronous
  // confirmation that nothing started. Ambiguous or outstanding startup is unconfirmed.
  connect(context: Context, request: ResumeComparisonInput & {
    tree: TreeRef; sessionId: string; vendorSessionId?: string;
    generation: number; positions: StreamPosition[]; reattach: boolean;
  }): Promise<{ state: 'connected'; handshake: Handshake } | { state: 'unconfirmed'; reason: string } |
    ({ state: 'failed'; relinquished?: HostSession } & RestoreFailure)>;
  bootId(): Promise<string>;
};

export async function inspectSessionProgram(executable: string, version: Ports['version'], environment: NodeJS.ProcessEnv): Promise<Program> {
  const path = await realpath(executable);
  const hash = createHash('sha256');
  for await (const part of createReadStream(path)) hash.update(part);
  const actual = await version(path, environment);
  if (!actual) throw new Error('Vendor did not report its executable version');
  return { path, digest: hash.digest('hex'), version: actual };
}

// Structural projection of Task-7's CheckpointFile.snapshot(), carried over
// the authenticated host link. Vendor queue/unknown-write observations and
// the proxy's full position set come from the same observation at the fence.
type Checkpoint = {
  tree: TreeRef; vendorSessionId: string; vendorConnectionGeneration: number; contiguousThrough: number; partialLine: string;
  host?: { driverLaunchId: string }; active?: { live: LiveRound }; protocolRound?: LiveRound; forms?: FormPending[];
  children?: Record<string, { target: VendorRoundRef; child: NonNullable<LiveResource['child']>; start: string; ended?: boolean }>;
  childPermissions?: Record<string, { target: VendorRoundRef; toolCallId: string; child: NonNullable<LiveResource['child']> }>;
  reports: readonly unknown[]; extraReports?: readonly unknown[];
};
export function checkpointBoundary(checkpoint: Checkpoint, session: HostSession, target: VendorRoundRef,
  positions: StreamPosition[], resources: LiveResource[]): HandoffStatus {
  if (!equal(checkpoint.tree, session.tree) || (checkpoint.host && checkpoint.host.driverLaunchId !== session.driverLaunchId) ||
      checkpoint.vendorSessionId !== target.vendorSessionId || checkpoint.vendorConnectionGeneration !== target.vendorConnectionGeneration)
    throw new Error('Checkpoint belongs to another native session');
  const live = checkpoint.active?.live ?? checkpoint.protocolRound;
  const blockers = [...resources];
  for (const request of live?.pendingRequests ?? []) blockers.push({ target: live!.target,
    kind: 'approval', state: 'live', requestId: request.vendorRequestId, sourceRef: request.toolCallId ?? request.vendorRequestId });
  for (const form of checkpoint.forms ?? []) blockers.push({ target: form.target, kind: 'approval',
    state: 'live', requestId: form.vendorRequestId, sourceRef: form.sourceRef });
  for (const entry of Object.values(checkpoint.children ?? {})) if (!entry.ended) blockers.push({ target: entry.target,
    kind: 'subagent', state: 'live', child: entry.child, requestId: entry.child.taskId, sourceRef: entry.start });
  for (const [key, entry] of Object.entries(checkpoint.childPermissions ?? {})) blockers.push({ target: entry.target,
    kind: 'approval', state: 'live', child: entry.child, requestId: JSON.parse(key)[1], sourceRef: entry.toolCallId });
  const cursor = positions.find(p => p.stream === 'rawOutput' && p.consumer === 'driverHost');
  const draining = live || blockers.length || checkpoint.partialLine || checkpoint.reports.length || checkpoint.extraReports?.length ||
    cursor?.contiguousThrough !== checkpoint.contiguousThrough;
  return { target, session, positions, blockers, state: draining ? 'blocked' : 'active' };
}

// The native round ID can arrive after the engine has already reserved the transition.
function matchesTarget(a: VendorRoundRef, b: VendorRoundRef) {
  return equal(a.round, b.round) && a.vendorSessionId === b.vendorSessionId &&
    a.vendorConnectionGeneration === b.vendorConnectionGeneration &&
    (!a.vendorRoundId || !b.vendorRoundId || a.vendorRoundId === b.vendorRoundId);
}

function matchesRelease(a: ReleaseRequest, b: ReleaseRequest) {
  return matchesTarget(a.target, b.target) && equal({ ...a, target: b.target }, b);
}

type Journal = { request: ReleaseRequest; sealed: string; released?: true; claim?: Claim; serving?: Running;
  failed: Record<string, RestoreFailure> };

// The engine has validated the reserved cut. Driver and proxy may enumerate
// the same streams and gaps in a different order when they reconnect.
function matchesCut(actual: StreamPosition[], reserved: StreamPosition[]) {
  const gaps = (p: StreamPosition) => [...p.gaps].sort((a, b) => a.first - b.first);
  return actual.length === reserved.length && reserved.every(p => {
    const observed = actual.find(q => q.stream === p.stream && q.consumer === p.consumer);
    return observed && observed.contiguousThrough === p.contiguousThrough && equal(gaps(observed), gaps(p));
  });
}

// World SQLite owns the selection. The execution device serializes only
// physical effects for that native handle, retaining their receipts across a
// supervisor restart or a lost RPC reply.
export function sessionVersions(instanceRoot: string, versionRoot: string, pool: Pick<HostPool, 'read' | 'release'>,
  ports: Ports, processes = readProcessSnapshot, retire = releaseRegisteredTree) {
  async function contextFor(version: Version, runtime: RuntimeIdentity): Promise<Context> {
    const root = join(instanceRoot, versionDirectory(version.build));
    let environment = ports.sessionEnvironment?.(runtime, version);
    if (!environment) {
      const host = join(root, 'bin/driver-host.js');
      // Retained hosts may predate the declaration. Never forward the daemon environment.
      const response = await promisify(execFile)(process.execPath, [host, '--session-environment', runtime.driverId],
        { env: hostSystemEnvironment(), timeout: 5000, windowsHide: true }).catch(() => undefined);
      if (response?.stdout.trim()) {
        const value = JSON.parse(response.stdout);
        if (!value || Array.isArray(value) || typeof value !== 'object' ||
            !Object.values(value).every(item => typeof item === 'string')) throw Error('Invalid driver session environment');
        environment = value;
      }
    }
    return { versionRoot: root, executable: version.executable, environment: environment ?? {} };
  }
  async function pin(version: Version, runtime: RuntimeIdentity): Promise<Context | undefined> {
    try {
      await ports.verify(version.build);
      const context = await contextFor(version, runtime);
      if (!isAbsolute(version.executable.path)) return;
      const executable = await inspectSessionProgram(version.executable.path, ports.version, context.environment);
      if (equal(executable, version.executable)) return context;
    } catch { return; } // An absent or unverifiable retained installation cannot take this boundary.
  }
  function paths(r: ReleaseRequest) {
    const { runtime, vendorSessionId } = r.original;
    const key = inventoryKey([runtime.execution.deviceId, runtime.execution.instanceId, runtime.driverId, runtime.accountRef, vendorSessionId]);
    const directory = join(instanceRoot, 'session-versions', key);
    return { directory, file: join(directory, 'holder.json') };
  }
  async function originalTree(request: ReleaseRequest) {
    const { original } = request;
    const tree = original.session.tree;
    const entry = await readLaunch(instanceRoot, tree.launchId);
    if (!entry?.agent || !entry.proxy || !equal(entry.execution, original.runtime.execution) || !equal(entry.tree, tree) ||
        entry.bootId !== original.bootId || !sameProcess(entry.agent, original.agent)) throw new Error('Original tree identity differs');
    return entry;
  }
  async function exited(tree: TreeRef, serving?: Running, startFailed = false) {
    const entry = await readLaunch(instanceRoot, tree.launchId);
    if (!entry) {
      // startTree reserves before spawning. If this candidate already served,
      // its recorded process can still be checked after an inventory loss.
      if (!serving || await ports.bootId() !== serving.bootId) return true;
      const live = (await processes(versionRoot)).get(serving.agent.pid);
      return !live || !sameProcess(live, serving.agent);
    }
    if (!equal(tree, entry.tree)) throw new Error('Tree inventory belongs to another launch');
    if (await ports.bootId() !== entry.bootId) return true;
    if (!entry.proxy && !entry.agent) return startFailed && !serving;
    const live = await processes(versionRoot);
    const gone = (p: ProcessIdentity) => !live.has(p.pid) || !sameProcess(live.get(p.pid)!, p);
    if (serving && !gone(serving.agent)) return false;
    if (entry.agent && !gone(entry.agent)) return false;
    if (!entry.proxy) return startFailed;
    const proxy = entry.proxy;
    return gone(proxy) && (entry.agent !== undefined || startFailed && ![...live.values()].some(child =>
      child.parentPid === proxy.pid && child.startedAtUnixMicros >= proxy.startedAtUnixMicros));
  }
  async function probe(version: Version, original: Running) {
    const context = await pin(version, original.runtime);
    if (!context) return { compatible: false, sourceRef: 'unavailable/' + version.build.buildId };
    const result = await ports.probe(context, version, original.runtime);
    return { sourceRef: result.sourceRef, compatible: result.compatible && result.actualHostBuild === version.build.buildId &&
      result.actualDriverVersion === version.driverVersion && result.actualExecutableVersion === version.executable.version };
  }
  async function observe(original: Running, target: VendorRoundRef) {
    const observed = await ports.inspect(original.session);
    const entry = await readLaunch(instanceRoot, original.session.tree.launchId);
    const live = await processes(versionRoot);
    const agent = live.get(original.agent.pid);
    const proxy = entry?.proxy && live.get(entry.proxy.pid);
    if (!agent || !proxy || !entry?.agent || !equal(entry.tree, original.session.tree) || !sameProcess(entry.proxy!, proxy) ||
        !sameProcess(entry.agent, agent) || !sameProcess(agent, original.agent) || agent.parentPid !== proxy.pid ||
        entry.bootId !== original.bootId || await ports.bootId() !== original.bootId)
      throw new Error('Cannot verify the live holder of the original session');
    const status = checkpointBoundary(observed.checkpoint, original.session, target, observed.positions, observed.resources);
    return { status, resume: observed.resume, runtime: observed.runtime,
      ...(observed.resumeEvidence !== undefined && { resumeEvidence: observed.resumeEvidence }), loadedProgram: observed.loadedProgram };
  }
  async function release(request: ReleaseRequest) {
    const { directory, file } = paths(request);
    const { handoffId, target, positions, original } = request;
    const { session } = original;
    const address = { handoffId, target, session, positions };
    return withInventoryLock(directory, async () => {
      let journal = await readRecord<Journal>(file);
      if (journal && journal.request.handoffId !== handoffId) {
        if (!journal.serving || !equal(journal.serving.session.tree, session.tree) ||
            journal.serving.bootId !== original.bootId || !sameProcess(journal.serving.agent, original.agent))
          throw new Error('Another handoff owns the native session');
        journal = undefined;
      }
      if (journal && !matchesRelease(journal.request, request)) throw new Error('Original session cut changed after detach');
      if (!journal) {
        const allocation = await pool.read(session.tree.launchId);
        if (!allocation || allocation.state === 'released' || allocation.hostLaunchId !== session.driverLaunchId || !equal(allocation.tree, session.tree) ||
            allocation.accountRef !== original.runtime.accountRef || !equal(allocation.execution, original.runtime.execution))
          throw new Error('No matching old session allocation');
        await originalTree(request);
        const sealed = await ports.seal(request);
        if (sealed.state === 'blocked') return { ...address, ...sealed };
        if (!sealed.sourceRef || sealed.status.state !== 'active' || sealed.status.blockers.length ||
            !matchesTarget(sealed.status.target, target) || !equal(sealed.status.session, session) ||
            !matchesCut(sealed.status.positions, positions)) throw new Error('Host detach did not attest the reserved cut');
        journal = { request: { ...request, target: sealed.status.target.vendorRoundId ? sealed.status.target : target }, sealed: sealed.sourceRef, failed: {} };
        await publishRecord(file, journal);
      }
      if (!journal.released) {
        const entry = await originalTree(request);
        if (!await exited(session.tree)) {
          // Never send a stop to a reused PID or as a consequence of a timeout.
          await retire(versionRoot, entry, target.round, false);
        }
        if (!await exited(session.tree)) throw new Error('Original CLI still owns the session');
        await pool.release(session.tree);
        journal.released = true;
        await publishRecord(file, journal);
      }
      return { ...address, state: 'released' as const, sourceRef: journal.sealed, exited: true as const };
    }, versionRoot);
  }
  async function restore(request: RestoreRequest) {
    const { directory, file } = paths(request);
    const { claim, ...release } = request;
    const { original } = release;
    const { version, tree } = claim;
    const address = { handoffId: request.handoffId, tree };
    return withInventoryLock(directory, async () => {
      const journal = await readRecord<Journal>(file);
      if (!journal?.released || !matchesRelease(journal.request, release) || equal(tree, original.session.tree))
        throw new Error('No confirmed release for this session');
      const failed = journal.failed[tree.launchId];
      if (failed) return { ...address, state: 'vacant' as const, ...failed };
      if (journal.claim && !equal(journal.claim, claim)) throw new Error('Another launch holds the native session');
      if (!journal.claim) {
        journal.claim = claim;
        await publishRecord(file, journal);
      }
      async function failure(result: RestoreFailure, relinquished?: HostSession, startFailed = false) {
        const allocation = await pool.read(tree.launchId);
        if (allocation && (!equal(allocation.tree, tree) || !equal(allocation.execution, original.runtime.execution) ||
            allocation.accountRef !== original.runtime.accountRef)) throw new Error('Candidate allocation differs from its claim');
        let retired = false;
        if (relinquished && equal(relinquished.tree, tree) && allocation?.hostLaunchId === relinquished.driverLaunchId &&
            !await exited(tree, journal!.serving)) {
          // An explicit native close/refusal can leave the candidate CLI at
          // its idle prompt. Only retire the tree whose host surrendered it.
          const entry = await readLaunch(instanceRoot, tree.launchId);
          if (entry?.proxy && equal(entry.tree, tree)) {
            await retire(versionRoot, entry, request.target.round, true);
            retired = true;
          }
        }
        if (!await exited(tree, journal!.serving, (retired || startFailed) && !!allocation)) return { ...address, state: 'unconfirmed' as const, reason: result.reason };
        if (allocation && allocation.state !== 'released') await pool.release(tree);
        delete journal!.claim;
        delete journal!.serving;
        journal!.failed[tree.launchId] = result;
        await publishRecord(file, journal);
        return { ...address, state: 'vacant' as const, ...result };
      }
      const serving = journal.serving;
      const context = serving ? { versionRoot: join(instanceRoot, versionDirectory(serving.version.build)), executable: serving.version.executable, environment: {} } : await pin(version, original.runtime);
      if (!context) return failure({ reason: 'unavailable', sourceRef: 'program/' + tree.launchId });
      const attached = await ports.connect(context, { tree, sessionId: claim.sessionId, runtime: original.runtime,
        ...(original.resumeEvidence !== undefined && { resumeEvidence: original.resumeEvidence }),
        ...(claim.destination !== 'carry' && { vendorSessionId: original.vendorSessionId }),
        generation: original.generation + 1, positions: release.positions, reattach: !!journal.serving || !!await readLaunch(instanceRoot, tree.launchId) });
      if (attached.state === 'unconfirmed') return { ...address, ...attached };
      if (attached.state === 'failed') return failure({ reason: attached.reason, sourceRef: attached.sourceRef }, attached.relinquished, true);
      const { handshake: h } = attached;
      const allocation = await pool.read(tree.launchId);
      const entry = await readLaunch(instanceRoot, tree.launchId);
      const live = await processes(versionRoot);
      const agent = entry?.agent && live.get(entry.agent.pid);
      const proxy = entry?.proxy && live.get(entry.proxy.pid);
      const actual = h.runtime;
      const pinned = serving ? context : await pin(version, original.runtime);
      if (!entry?.agent || !agent || !proxy || agent.parentPid !== proxy.pid || !sameProcess(entry.agent, agent) ||
          !sameProcess(entry.proxy!, proxy) || entry.bootId !== await ports.bootId() || !equal(entry.tree, tree) ||
          !allocation || allocation.hostLaunchId !== h.session.driverLaunchId || allocation.state === 'released' ||
          allocation.accountRef !== original.runtime.accountRef || !equal(allocation.execution, original.runtime.execution) ||
          !equal(entry.execution, actual.execution) || !equal(h.session.tree, tree) || !pinned ||
          compareResumeEvidence(original, h) !== 'compatible' || h.generation !== original.generation + 1 ||
          (claim.destination === 'carry' ? !h.vendorSessionId || h.vendorSessionId === original.vendorSessionId : h.vendorSessionId !== original.vendorSessionId) ||
          !matchesCut(h.positions, release.positions) || !equal(h.loadedProgram, pinned.executable) ||
          ((!equal(version.build, original.version.build) || version.driverVersion !== original.version.driverVersion) && h.session.driverLaunchId === original.session.driverLaunchId) ||
          actual.actualHostBuild !== version.build.buildId ||
          actual.actualDriverVersion !== version.driverVersion || actual.actualExecutableVersion !== h.loadedProgram.version)
        return { ...address, state: 'unconfirmed' as const, reason: 'runtimeMismatch' };
      const connection: Running = { session: h.session, vendorSessionId: h.vendorSessionId, generation: h.generation,
        version: { ...version, executable: h.loadedProgram }, runtime: actual, ...(h.resumeEvidence !== undefined && { resumeEvidence: h.resumeEvidence }), bootId: entry.bootId, agent };
      if (serving && !equal(serving, connection))
        return { ...address, state: 'unconfirmed' as const, reason: 'servingIdentityChanged' };
      if (!serving) {
        journal.serving = connection;
        await publishRecord(file, journal);
      }
      return { ...address, state: 'restored' as const, connection, positions: h.positions };
    }, versionRoot);
  }
  return { probe, observe, release, restore };
}
