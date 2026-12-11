import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { canonicalJson, type WorldAddress, type InstanceAddress } from '@rawdesk/contracts/base';
import { sameWorld, sameInstance } from '@rawdesk/contracts/devices';
import { checkRemoteOpenRound, type AuthenticatedExecutionLink, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import type { OpenRoundRejected } from '@rawdesk/contracts/driver';
import type { RegisteredAccount, SendEvidence } from '@rawdesk/contracts/harness';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import { getValidator as treeValidator } from '@rawdesk/contracts/tree/validate';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import type { TreeChallenge } from '@rawdesk/contracts/tree';
import { localFailure } from '@rawdesk/device-transport/local';
import { readInventory, inventoryKey, publishRecord, readRecord } from './inventory.js';

export type PeerLaunch = RemoteOpenRound['launch'];
export interface PeerOpenContext {
  account: RegisteredAccount; challenge: TreeChallenge; credentialNames: Record<string,string>;
  systemPrompt: string; settingsVersion: string;
  skills?: readonly { name: string; packageId: string; installedPath: string }[];
  // The world host fixes the vendor session this round continues and the tree that last held it.
  resume?: { vendorSessionId: string; generation: number; sourceTree: PeerLaunch['tree'] };
}
// The executor proved before input that this open cannot continue the original session.
export class OpenRefused extends Error {
  constructor(readonly code: 'NOT_FOUND' | 'PROTOCOL_UNSUPPORTED' | 'PEER_IDENTITY_MISMATCH' | 'WRITE_CONFLICT', readonly location: string) {
    super(location);
  }
}
export type RetireSource = (source: PeerLaunch, resume: NonNullable<PeerOpenContext['resume']>) => Promise<void>;
export type PeerReport = (method: string, params: unknown) => Promise<any>;
export type PeerRun = (frame: RemoteOpenRound, context: PeerOpenContext, signal: AbortSignal, report: PeerReport) => Promise<void>;
// A retired tree handed its vendor session to a later round. It keeps its record as evidence only.
type Phase = 'queued' | 'spending' | 'opened' | 'rejected' | 'retired';
type Refusal = Pick<OpenRoundRejected['error'], 'code' | 'location'>;
// A launch refused because its source tree was not yet shown to have exited keeps that resume,
// so a later lookup by this launch can check the source tree again.
type Registration = { launch: PeerLaunch; account: RegisteredAccount; contextDigest: string; phase: Phase; refusal?: Refusal;
  resume?: NonNullable<PeerOpenContext['resume']> };
type Active = { record: Registration; stop: AbortController; done: Promise<void> };

function launchFile(root: string, id: string) {
  return join(root, 'peer-launches', inventoryKey([id]) + '.json');
}

export async function recordPeerRejection(root: string, launch: PeerLaunch) {
  const file = launchFile(root, launch.tree.launchId);
  const record = await readRecord<Registration>(file);
  if (!record || !equal(record.launch, launch)) throw localFailure('WRITE_CONFLICT');
  if (record.phase !== 'rejected') await publishRecord(file, { ...record, phase: 'rejected' });
}

export function rejection(launch: PeerLaunch, link: AuthenticatedExecutionLink, refusal?: Refusal): OpenRoundRejected {
  const { header, permit } = launch;
  return { kind: 'driver.openRejected', dispatch: 'notSent', attemptId: permit.binding.round.attemptId,
    permitId: permit.permitId, header: { ...header, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration,
      sender: link.execution, receiver: { deviceId: link.world.deviceId, instanceId: link.world.instanceId } },
    error: { code: refusal?.code ?? 'HOST_OFFLINE', retry: 'none', location: refusal?.location ?? 'execution.openRound', correlationId: header.requestId } };
}
const validAccount = harnessValidator('#/definitions/RegisteredAccount');
const validChallenge = treeValidator('#/definitions/TreeChallenge');
const validTree = roundValidator('#/definitions/TreeRef');
const sourceUnproven = () => new OpenRefused('WRITE_CONFLICT', 'execution.resume.sourceTree');

function validResume(resume: PeerOpenContext['resume'], tree: PeerLaunch['tree']) {
  return resume === undefined || !!resume && typeof resume === 'object' && Object.keys(resume).length === 3 &&
    typeof resume.vendorSessionId === 'string' && resume.vendorSessionId.length > 0 && Number.isSafeInteger(resume.generation) &&
    resume.generation > 1 && validTree(resume.sourceTree) && resume.sourceTree.launchId !== tree.launchId;
}

function validSkills(skills: PeerOpenContext['skills']) {
  return skills === undefined || (Array.isArray(skills) && skills.every(skill =>
    !!skill && typeof skill === 'object' && !Array.isArray(skill) &&
    typeof skill.name === 'string' && skill.name.length > 0 &&
    typeof skill.packageId === 'string' && skill.packageId.length > 0 &&
    typeof skill.installedPath === 'string' && skill.installedPath.length > 0));
}

interface OriginalProcess {
  inspect(launch: PeerLaunch, link: AuthenticatedExecutionLink): Promise<SendEvidence | undefined>;
  retire(launch: PeerLaunch): Promise<void>;
}
export function peerExecutor(root: string, local: InstanceAddress, run: PeerRun, process?: OriginalProcess) {
  const active = new Map<string, Active>();
  function matches(launch: PeerLaunch, world: WorldAddress) {
    return sameWorld(launch.permit.binding.round.role, world) && equal(launch.permit.binding.execution, local);
  }
  async function outcome(link: AuthenticatedExecutionLink, original: PeerLaunch, inspect = true, retire?: RetireSource) {
    if (!matches(original, link.world)) throw localFailure('PEER_IDENTITY_MISMATCH');
    const id = original.tree.launchId;
    const record = await readRecord<Registration>(launchFile(root, id));
    if (!record) return { launch: original, state: 'unknown' };
    if (!equal(record.launch, original)) throw localFailure('WRITE_CONFLICT');
    const live = active.get(id);
    if (record.phase === 'queued' && !live && !admitting.has(id)) {
      // The sole guardian died before it began permit consumption. Retire any pre-input CLI.
      await process?.retire(original);
      await publishRecord(launchFile(root, id), { ...record, phase: 'rejected' });
      return { launch: original, state: 'rejected', rejection: rejection(original, link) };
    }
    if (record.phase === 'rejected') {
      const refused = { launch: original, state: 'rejected', rejection: rejection(original, link, record.refusal) } as const;
      // The source tree's exit evidence was missing at open. Look again: once it is retired, a new attempt may resume the session.
      if (!record.resume || !retire) return refused;
      return await retireSource(record.launch, record.resume, retire).then(() => ({ ...refused, sourceRetired: true as const }), () => refused);
    }
    if (record.phase === 'retired') return { launch: original, state: 'accepted' };
    if (inspect && process && (record.phase === 'opened' || record.phase === 'spending')) {
      const found = await process.inspect(original, link).catch(() => undefined);
      if (found?.state === 'notSent') return { launch: original, state: 'rejected', rejection: rejection(original, link) };
      if (!found && record.phase === 'spending') return { launch: original, state: 'unknown' };
      // A committed open remains an observed consumption after its process exits.
      return { launch: original, state: 'accepted' };
    }
    return { launch: original, state: record.phase === 'spending' && !live ? 'unknown' : 'accepted' };
  }
  const admitting = new Map<string, Promise<void>>();
  // The source tree must belong to the same seat, account and execution. Its round ended,
  // its archive is complete and its processes exited before another tree may hold the session.
  async function retireSource(launch: PeerLaunch, resume: NonNullable<PeerOpenContext['resume']>, retire?: RetireSource) {
    const id = resume.sourceTree.launchId, file = launchFile(root, id);
    await admitting.get(id);
    const source = await readRecord<Registration>(file);
    const original = source?.launch.permit.binding, current = launch.permit.binding;
    if (!retire || !source || !original || !equal(source.launch.tree, resume.sourceTree) || !equal(original.round.role, current.round.role) ||
        original.round.sessionId !== current.round.sessionId || original.round.occupancyGeneration !== current.round.occupancyGeneration ||
        original.accountRef !== current.accountRef || !equal(original.execution, current.execution) ||
        !['opened', 'spending', 'retired'].includes(source.phase) || active.has(id)) throw sourceUnproven();
    if (source.phase === 'retired') return;
    await retire(source.launch, resume);
    await publishRecord(file, { ...source, phase: 'retired' });
  }
  async function open(link: AuthenticatedExecutionLink, frame: RemoteOpenRound, context: PeerOpenContext,
    connection: AbortSignal, callback: PeerReport, retire?: RetireSource) {
    const problem = checkRemoteOpenRound(link, undefined, frame);
    if (problem) throw localFailure(problem);
    const { launch } = frame, { permit, tree, header } = launch;
    if (!context || typeof context !== 'object') throw localFailure('INVALID_ARGUMENT');
    const { account, challenge } = context;
    if (!sameInstance(local, link.execution) || !validAccount(account) || account.accountRef !== permit.binding.accountRef ||
        String(account.version) !== permit.binding.accountConfigVersion || !equal(account.registration.execution, local) ||
        !validChallenge(challenge) || !equal(challenge.tree, tree) || !equal(challenge.header, header) ||
        typeof context.systemPrompt !== 'string' || context.settingsVersion !== permit.binding.settingsVersion ||
        !context.credentialNames || typeof context.credentialNames !== 'object' || Array.isArray(context.credentialNames) ||
        Object.values(context.credentialNames).some(name => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) ||
        !/^[0-9a-f-]{36}$/.test(tree.launchId) || !validResume(context.resume, tree) || !validSkills(context.skills)) throw localFailure('PEER_IDENTITY_MISMATCH');
    const id = tree.launchId;
    const digest = createHash('sha256').update(canonicalJson(context)).digest('hex');
    connection.throwIfAborted();
    const previous = admitting.get(id);
    if (previous) await previous;
    const registration = async () => {
      const record: Registration = { launch, account, contextDigest: digest, phase: 'queued' };
      const file = launchFile(root, id);
      const saved = await publishRecord(file, record, true);
      if (!equal(saved.entry.launch, launch) || saved.entry.contextDigest !== digest) throw localFailure('WRITE_CONFLICT');
      if (!saved.created) return;
      const stop = new AbortController();
      const task: Active = { stop, record, done: Promise.resolve() };
      active.set(id, task);
      const signal = AbortSignal.any([stop.signal, connection]);
      const step = async (phase: Phase) => {
        record.phase = phase;
        await publishRecord(file, { ...record });
      };
      task.done = Promise.resolve().then(async () => {
        signal.throwIfAborted();
        if (context.resume) await retireSource(launch, context.resume, retire);
        signal.throwIfAborted();
        await run(frame, context, signal, async (method, params) => {
          signal.throwIfAborted();
          if (method === 'consume') {
            if (record.phase !== 'queued') throw localFailure('WRITE_CONFLICT');
            await step('spending');
            if (signal.aborted) { await step('queued'); signal.throwIfAborted(); }
          }
          const result = await callback(method, params);
          if (method === 'consume') {
            if (result === 'consumed') await step('opened');
            if (result === 'notSent') await step('queued');
          }
          return result;
        });
      }).catch(async error => {
        const uncertain = record.phase !== 'queued';
        if (!uncertain) {
          // This covers failures during allocation as well as cancellation after spawn.
          // If retirement itself is interrupted, the next lookup retries it from the original record.
          try { await process?.retire(launch); } catch { return; }
          if (error instanceof OpenRefused && context.resume) {
            record.refusal = { code: error.code, location: error.location };
            if (error.location === 'execution.resume.sourceTree') record.resume = context.resume;
          }
          await step('rejected');
        }
        // A resume refusal carries the same structured receipt a later lookup returns.
        if (!connection.aborted) await callback('failed', { uncertain, ...(record.refusal && { rejection: rejection(launch, link, record.refusal) }) }).catch(() => {});
      }).finally(() => { active.delete(id); });
    };
    const pending = registration();
    admitting.set(id, pending);
    try { await pending; } finally { if (admitting.get(id) === pending) admitting.delete(id); }
    return outcome(link, launch, false);
  }
  async function admitted(world: WorldAddress, id: string) {
    const saved = await readRecord<Registration>(launchFile(root, id));
    if (saved && matches(saved.launch, world) && ['opened', 'spending'].includes(saved.phase)) return saved.launch;
  }
  return { open, lookup: outcome, admitted,
    async originals(world: WorldAddress) {
      const entries = await readInventory(root);
      const launches = await Promise.all(entries.map(entry => admitted(world, entry.tree.launchId)));
      return launches.filter((item): item is PeerLaunch => !!item);
    },
    async ownsProbe(world: WorldAddress, tree: PeerLaunch['tree'], round: PeerLaunch['permit']['binding']['round'], account: RegisteredAccount) {
      const original = await readRecord<Registration>(launchFile(root, tree.launchId));
      return !!original && matches(original.launch, world) && equal(tree, original.launch.tree) &&
        equal(round, original.launch.permit.binding.round) && equal(account, original.account);
    },
    async release(link: AuthenticatedExecutionLink, seat: { role: PeerLaunch['permit']['binding']['round']['role'];
      execution: InstanceAddress; occupancyGeneration: number; trees: PeerLaunch['tree'][] }, retire: (launch: PeerLaunch) => Promise<void>) {
      if (!sameWorld(seat.role, link.world) || !equal(seat.execution, local)) throw localFailure('ACCESS_DENIED');
      for (const tree of seat.trees) {
        const id = tree.launchId;
        await admitting.get(id);
        const entry = await readRecord<Registration>(launchFile(root, id));
        if (!entry) continue;
        const { round } = entry.launch.permit.binding;
        if (!equal(tree, entry.launch.tree) || !equal(round.role, seat.role) || round.occupancyGeneration !== seat.occupancyGeneration)
          throw localFailure('PEER_IDENTITY_MISMATCH');
        const task = active.get(id);
        task?.stop.abort();
        await task?.done;
        await retire(entry.launch);
      }
      return { released: seat };
    },
    pending() { return [...active.values()].filter(t => t.record.phase === 'queued').map(t => t.record.launch.tree.launchId); }
  };
}
