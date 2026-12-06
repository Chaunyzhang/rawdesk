import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { canonicalJson, type CompanyAddress, type InstanceAddress } from '@rawdesk/contracts/base';
import { sameCompany, sameInstance } from '@rawdesk/contracts/devices';
import { checkRemoteOpenRound, type AuthenticatedExecutionLink, type RemoteOpenRound } from '@rawdesk/contracts/devices/execution';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import { getValidator as treeValidator } from '@rawdesk/contracts/tree/validate';
import type { TreeChallenge } from '@rawdesk/contracts/tree';
import { localFailure } from '@rawdesk/device-transport/local';
import { readInventory, inventoryKey, publishRecord, readRecord } from './inventory.js';

export type PeerLaunch = RemoteOpenRound['launch'];
export interface PeerOpenContext {
  account: RegisteredAccount; challenge: TreeChallenge; credentialNames: Record<string,string>;
  systemPrompt: string; settingsVersion: string;
}
export type PeerReport = (method: string, params: unknown) => Promise<any>;
export type PeerRun = (frame: RemoteOpenRound, context: PeerOpenContext, signal: AbortSignal, report: PeerReport) => Promise<void>;
type Phase = 'queued' | 'spending' | 'opened' | 'rejected';
type Registration = { launch: PeerLaunch; account: RegisteredAccount; contextDigest: string; phase: Phase };
type Active = { record: Registration; stop: AbortController; done: Promise<void> };

function rejection(launch: PeerLaunch, link: AuthenticatedExecutionLink) {
  const { header, permit } = launch;
  return { kind: 'driver.openRejected', dispatch: 'notSent', attemptId: permit.binding.round.attemptId,
    permitId: permit.permitId, header: { ...header, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration,
      sender: link.execution, receiver: { deviceId: link.company.deviceId, instanceId: link.company.instanceId } },
    error: { code: 'HOST_OFFLINE', retry: 'none', location: 'execution.openRound', correlationId: header.requestId } };
}
const validAccount = harnessValidator('#/definitions/RegisteredAccount');
const validChallenge = treeValidator('#/definitions/TreeChallenge');

interface OriginalProcess {
  inspect(launch: PeerLaunch, link: AuthenticatedExecutionLink): Promise<boolean>;
  retire(launch: PeerLaunch): Promise<void>;
}
export function peerExecutor(root: string, local: InstanceAddress, run: PeerRun, process?: OriginalProcess) {
  const active = new Map<string, Active>();
  const file = (id: string) => join(root, 'peer-launches', inventoryKey([id]) + '.json');
  function matches(launch: PeerLaunch, company: CompanyAddress) {
    return sameCompany(launch.permit.binding.round.role, company) && equal(launch.permit.binding.execution, local);
  }
  async function outcome(link: AuthenticatedExecutionLink, original: PeerLaunch, inspect = true) {
    if (!matches(original, link.company)) throw localFailure('PEER_IDENTITY_MISMATCH');
    const id = original.tree.launchId;
    const record = await readRecord<Registration>(file(id));
    if (!record) return { launch: original, state: 'unknown' };
    if (!equal(record.launch, original)) throw localFailure('WRITE_CONFLICT');
    const live = active.get(id);
    if (record.phase === 'queued' && !live && !admitting.has(id)) {
      // The sole guardian died before it began permit consumption. Retire any pre-input CLI.
      await process?.retire(original);
      await publishRecord(file(id), { ...record, phase: 'rejected' });
      return { launch: original, state: 'rejected', rejection: rejection(original, link) };
    }
    if (record.phase === 'rejected') return { launch: original, state: 'rejected', rejection: rejection(original, link) };
    if (inspect && process && (record.phase === 'opened' || record.phase === 'spending')) {
      const found = await process.inspect(original, link).catch(() => false);
      if (!found && record.phase === 'spending') return { launch: original, state: 'unknown' };
      // A committed open remains an observed consumption after its process exits.
      return { launch: original, state: 'accepted' };
    }
    return { launch: original, state: record.phase === 'spending' && !live ? 'unknown' : 'accepted' };
  }
  const admitting = new Map<string, Promise<void>>();
  async function open(link: AuthenticatedExecutionLink, frame: RemoteOpenRound, context: PeerOpenContext,
    connection: AbortSignal, callback: PeerReport) {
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
        !/^[0-9a-f-]{36}$/.test(tree.launchId)) throw localFailure('PEER_IDENTITY_MISMATCH');
    const id = tree.launchId;
    const digest = createHash('sha256').update(canonicalJson(context)).digest('hex');
    connection.throwIfAborted();
    const previous = admitting.get(id);
    if (previous) await previous;
    const registration = async () => {
      const record: Registration = { launch, account, contextDigest: digest, phase: 'queued' };
      const saved = await publishRecord(file(id), record, true);
      if (!equal(saved.entry.launch, launch) || saved.entry.contextDigest !== digest) throw localFailure('WRITE_CONFLICT');
      if (!saved.created) return;
      const stop = new AbortController();
      const task: Active = { stop, record, done: Promise.resolve() };
      active.set(id, task);
      const signal = AbortSignal.any([stop.signal, connection]);
      const step = async (phase: Phase) => {
        record.phase = phase;
        await publishRecord(file(id), { ...record });
      };
      task.done = Promise.resolve().then(async () => {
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
      }).catch(async () => {
        const uncertain = record.phase !== 'queued';
        if (!uncertain) {
          // This covers failures during allocation as well as cancellation after spawn.
          // If retirement itself is interrupted, the next lookup retries it from the original record.
          try { await process?.retire(launch); } catch { return; }
          await step('rejected');
        }
        if (!connection.aborted) await callback('failed', { uncertain }).catch(() => {});
      }).finally(() => { active.delete(id); });
    };
    const pending = registration();
    admitting.set(id, pending);
    try { await pending; } finally { if (admitting.get(id) === pending) admitting.delete(id); }
    return outcome(link, launch, false);
  }
  async function admitted(company: CompanyAddress, id: string) {
    const saved = await readRecord<Registration>(file(id));
    if (saved && matches(saved.launch, company) && ['opened', 'spending'].includes(saved.phase)) return saved.launch;
  }
  return { open, lookup: outcome, admitted,
    async originals(company: CompanyAddress) {
      const entries = await readInventory(root);
      const launches = await Promise.all(entries.map(entry => admitted(company, entry.tree.launchId)));
      return launches.filter((item): item is PeerLaunch => !!item);
    },
    async ownsProbe(company: CompanyAddress, tree: PeerLaunch['tree'], round: PeerLaunch['permit']['binding']['round'], account: RegisteredAccount) {
      const original = await readRecord<Registration>(file(tree.launchId));
      return !!original && matches(original.launch, company) && equal(tree, original.launch.tree) &&
        equal(round, original.launch.permit.binding.round) && equal(account, original.account);
    },
    async release(link: AuthenticatedExecutionLink, seat: { role: PeerLaunch['permit']['binding']['round']['role'];
      execution: InstanceAddress; occupancyGeneration: number; trees: PeerLaunch['tree'][] }, retire: (launch: PeerLaunch) => Promise<void>) {
      if (!sameCompany(seat.role, link.company) || !equal(seat.execution, local)) throw localFailure('ACCESS_DENIED');
      for (const tree of seat.trees) {
        const id = tree.launchId;
        await admitting.get(id);
        const entry = await readRecord<Registration>(file(id));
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
