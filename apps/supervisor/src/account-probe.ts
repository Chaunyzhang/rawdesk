import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import type { TreeRef, VendorRoundRef } from '@rawdesk/contracts/driver';
import { readProcessSnapshot, verifyTreeIdentity } from '@rawdesk/process-platform/darwin/process-identity';
import { challengeTree } from './control.js';
import type { Host } from './host-session.js';
import { readLaunch, recordedIdentity } from './inventory.js';

type Probe = { account: RegisteredAccount; tree: TreeRef; session: VendorRoundRef };
export async function probeHostAccount(instanceRoot: string, versionRoot: string, hosts: Map<string, Host>, probe: Probe, signal: AbortSignal) {
  const { account, tree, session } = probe;
  const host = hosts.get(tree.launchId);
  const current = () => host && hosts.get(tree.launchId) === host && !host.closing && host.verified && !signal.aborted;
  if (!host || !current() || !equal(host.tree, tree) || !equal(host.open.permit.binding.round, session.round) ||
      host.open.permit.binding.accountRef !== account.accountRef || host.open.permit.binding.accountConfigVersion !== String(account.version) ||
      !equal(host.open.permit.binding.execution, account.registration.execution)) return;
  const entry = await readLaunch(instanceRoot, tree.launchId);
  if (!entry?.proxy || !entry.agent || !equal(entry.execution, account.registration.execution)) return;
  const challenge = { kind: 'tree.challenge' as const, tree, challenge: randomUUID(), header: { ...host.header, requestId: randomUUID() } };
  const reply = await challengeTree(entry.controlSocket, challenge);
  const verified = verifyTreeIdentity(await readProcessSnapshot(versionRoot), recordedIdentity(entry), challenge, reply);
  if (!verified?.agent || !equal(verified.activeRound, session.round) || !current()) return;
  const id = randomUUID();
  const sample = await new Promise<Record<string, unknown> | undefined>(resolve => {
    function finish(result?: Record<string, unknown>) {
      clearTimeout(timer);
      host!.child.off('message', receive).off('exit', closed);
      signal.removeEventListener('abort', closed);
      resolve(result);
    }
    function closed() { finish(); }
    function receive(message: { id: string; method: string; result?: Record<string, unknown> }) {
      if (message.id === id && message.method === 'accountProbed') finish(message.result);
    }
    const timer = setTimeout(closed, 6000).unref();
    host.child.on('message', receive).once('exit', closed);
    signal.addEventListener('abort', closed, { once: true });
    host.child.send({ id, method: 'accountProbe' }, error => { if (error) closed(); });
  });
  if (!current() || !sample || !equal(account, sample.account) || !equal(sample.tree, tree) || sample.vendorSessionId !== session.vendorSessionId) return;
  const { identityEvidenceRef: _prior, ...registration } = account.registration;
  return { state: sample.state, resumable: sample.resumable === true, ordinaryUsageAllowed: sample.ordinaryUsageAllowed, credits: sample.credits, authenticated: sample.authenticated,
    ...(typeof sample.subjectId === 'string' && typeof sample.identitySource === 'string' && {
      identity: { registration, subjectId: sample.subjectId, sourceRef: sample.identitySource } }),
    session: { ...registration, tree, vendorSessionId: session.vendorSessionId, accountRef: account.accountRef, accountVersion: account.version } };
}
