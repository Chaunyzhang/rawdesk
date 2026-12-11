import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import type { TreeChallenge } from '@rawdesk/contracts/tree';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import { challengeTree, replyHeader } from './control.js';
import { attachDriver } from './host-reconnect.js';
import { hostObservationRequest, hostRequest, type Host, type HostMessage, type HostSession, type OriginalDispatch } from './host-session.js';
import { readLaunch, recordedIdentity } from './inventory.js';
import { bindReplacementHost } from './recycle-host.js';
import type { WriterCall } from './runtime/engine-control.js';
import type { TransferTree } from './vendor-hosts.js';

export function transferLiveTree(current: Host, original: OriginalDispatch, ports: {
  root: string; sockets: string; directory: string; local: InstanceAddress; writerCall: WriterCall;
  writer(): WriterIdentity | undefined; owns(): boolean; reportLoss: HostSession['reportLoss'];
}): TransferTree {
  return async (next, activate) => {
    const { tree, header, open } = current;
    const round = open.permit.binding.round;
    const owner = ports.writer();
    if (!owner) throw Error('World writer unavailable before recycle');
    let source = hostObservationRequest(current);
    let observation = await ports.writerCall(owner, 'registerHostObservation', source);
    const entry = await readLaunch(ports.root, tree.launchId);
    if (!entry?.agent || !ports.writer() || !ports.owns() || !current.verified || !next.pid) throw Error('Original owner unavailable');
    const inventory = recordedIdentity(entry);
    const prove = async (request: TreeChallenge) => {
      if (!ports.owns() || !equal(request.tree, tree) || !equal(request.header, { ...header, requestId: request.header.requestId }))
        throw Error('Original control binding changed');
      const reply = await challengeTree(entry.controlSocket, request);
      const verified = processIdentity.verifyTreeIdentity(await processIdentity.readProcessSnapshot(ports.directory), inventory, request, reply);
      if (!verified?.agent || !equal(verified.activeRound, round)) throw Error('Original native process or round changed');
      return verified;
    };
    await prove({ kind: 'tree.challenge', tree, header: { ...header, requestId: randomUUID() }, challenge: randomUUID() });
    const cut = await hostRequest<{
      generation: number; vendorConnectionGeneration?: number; vendorSessionId?: string;
      config: object; launch?: object; session: { tree: Host['tree'] };
    }>(current.child, 'releaseAtSafePoint', 'safePointReleased', {});
    try {
      if (!equal(cut.session.tree, tree)) throw Error('Safe point belongs to another tree');
      const proof = await prove({ kind: 'tree.challenge', tree, header: { ...header, requestId: randomUUID() }, challenge: randomUUID() });
      const generation = cut.generation + 1;
      await bindReplacementHost(entry.controlSocket, proof, header, next.pid, generation);
      const originalChallenge = (message: HostMessage) => {
        if (message.method !== 'challengeOriginal') return;
        void prove(message.params as unknown as TreeChallenge).then(result => next.send({ id: message.id, result }),
          error => next.send({ id: message.id, error: String(error) }));
      };
      next.on('message', originalChallenge);
      try {
        await hostRequest(next, 'adoptLive', 'adopted', { open, challenge: original.challenge, registration: current.registration,
          config: original.config, ...original.workspace, wrapperPath: original.wrapperPath, ...(original.resume && { resume: original.resume }),
          sockets: join(ports.sockets, tree.launchId), checkpoint: join(ports.root, 'trees', tree.launchId, 'driver.json'),
          credentialNames: current.credentialNames, recovery: { header, generation, inventory, config: cut.config, launch: cut.launch,
            vendorConnectionGeneration: cut.vendorConnectionGeneration, vendorSessionId: cut.vendorSessionId, environment: current.environment } });
      } finally { next.off('message', originalChallenge); }
      const writer = ports.writer();
      if (!writer) throw Error('World writer unavailable after recycle');
      if (!current.handoff && current.socket && !current.socket.destroyed && writer.engineLaunchId === current.registration.engineLaunchId) {
        await activate();
        // The round's socket still owns reports, terminal settlement and the next wake.
        await hostRequest(next, 'resumeReports', 'reportsResumed', {});
        return;
      }
      if (!observation) throw Error('Original round no longer owns this tree');
      const binding = await ports.writerCall(writer, 'beginReconnect', { attemptId: round.attemptId, observation }) as {
        request: TreeChallenge; observation: unknown };
      const { request } = binding;
      source = { round, tree, connectionGeneration: request.header.connectionGeneration, engineLaunchId: request.header.engineLaunchId };
      observation = binding.observation;
      current.observation = observation;
      const verified = await prove({ kind: 'tree.challenge', tree, header: { ...header, requestId: request.header.requestId }, challenge: request.challenge });
      if (!equal(request.tree, tree)) throw Error('Writer changed original tree');
      current.handoff = { writer, identity: { ...verified, header: replyHeader(request.header) },
        challenge: { ...request, kind: 'driver.handshake' }, proxy: { tree, positions: verified.positions },
        link: { local: ports.local, peer: request.header.receiver, engineLaunchId: writer.engineLaunchId, connectionGeneration: request.header.connectionGeneration } };
      current.generation = request.header.connectionGeneration;
      await activate();
      await attachDriver(ports.local, current);
    } catch (error) {
      if (ports.owns()) await ports.reportLoss('宿主已释放原树读取位置，接回尚未确认', observation, source);
      throw error;
    }
  };
}
