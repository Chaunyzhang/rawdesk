import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { connectLocal } from '@rawdesk/device-transport/local';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it } from 'vitest';
import { pair, repo, wire, withInstances, type Guardian, type Site } from '../workspaces/instances.js';

const engine = createRequire(join(repo, 'apps/engine/package.json'));
const { issueSessionToken } = engine('@rawdesk/command-runtime/session-caller');
const role = (s: Site) => ({ ...s.world, roleId: 'editor' });
const workspace = (s: Site) => ({ ownerDeviceId: s.address.deviceId, rootId: 'docs', relativePath: '.' });

// Install only the two occupied seats before either writer starts. All business records come from the running engines.
function seat(site: Site) {
  const db = new DatabaseSync(site.database);
  try {
    const sessionId = randomUUID();
    const issued = issueSessionToken({ role: role(site), execution: site.address, occupancyGeneration: 1, sessionId,
      scope: 'world', worldId: site.id, tree: { launchId: sessionId, treeId: sessionId, treeGeneration: 1 } });
    worldTransactions(db, site.world).commit(wire(site.world, 'fixture.seat', {}, 'seat'),
      { principal: 'owner', source: site.address, subjectId: 'owner', sourceGeneration: 1 }, tx => {
        tx.apply({ rows: [
          { ref: { domain: 'organization.world', id: site.id }, expectedVersion: 0, next: { version: 1,
            value: { office: workspace(site), roleIds: ['editor'],
              organization: { archived: false, values: { executionScope: { scope: 'world', worldId: site.id }, office: workspace(site), relations: [] } } } } },
          { ref: { domain: 'organization.role', id: 'editor' }, expectedVersion: 0, next: { version: 1,
            value: { displayName: 'Editor', scope: 'world',
              organization: { archived: false, values: { displayName: 'Editor', executionScope: { scope: 'world', worldId: site.id } } } } } },
          { ref: { domain: 'occupancy.current', id: 'editor' }, expectedVersion: 0, next: { version: 1,
            value: { occupancyGeneration: 1, sessionId } } },
        ] });
        tx.apply(issued.changes);
        return { status: 'applied', commandId: 'seat', commitSequence: tx.commitSequence, result: {} };
      });
    return issued.secret as string;
  } finally { db.close(); }
}

// This relay never terminates TLS. Cut every socket before forwarding A's first bytes
// after A has recorded the returned delivery publicly, so B cannot have received that confirmation.
async function relay(port: number, committed: () => Promise<boolean>, onStateChange: () => void) {
  const sockets = new Set<Socket>();
  let armed = false;
  let dropped = false;
  function cut() {
    for (const socket of sockets) socket.destroy();
    onStateChange();
  }
  const server = createServer(local => {
    const remote = createConnection({ host: '127.0.0.1', port });
    for (const [socket, other] of [[local, remote], [remote, local]] as const) {
      sockets.add(socket);
      socket.on('error', () => { other.destroy(); onStateChange(); });
      socket.once('close', () => { sockets.delete(socket); other.destroy(); onStateChange(); });
    }
    remote.pipe(local);
    let queue = Promise.resolve();
    local.on('data', chunk => {
      if (!armed) {
        if (!remote.destroyed) remote.write(chunk);
        return;
      }
      local.pause();
      queue = queue.then(async () => {
        if (dropped || local.destroyed || remote.destroyed) return;
        if (armed && await committed()) {
          armed = false;
          dropped = true;
          cut();
          return;
        }
        if (!remote.destroyed) remote.write(chunk);
      }).finally(() => {
        if (!local.destroyed && !dropped) local.resume();
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    address: 'wss://127.0.0.1:' + (server.address() as AddressInfo).port,
    cut,
    get dropped() { return dropped; },
    arm() { armed = true; },
    async close() {
      const done = once(server, 'close');
      server.close();
      cut();
      await done;
    },
  };
}

async function roleCli(site: Guardian, token: string, args: string[], params: object, id: string, target: Site['world'] = role(site)) {
  return site.cli([...args,
    '--instance', site.id, '--target', JSON.stringify(target), '--params', JSON.stringify(params), '--command-id', id],
  { ...site.env, RAWDESK_SESSION_TOKEN: token, RAWDESK_ROLE: JSON.stringify(role(site)) });
}

it('returns an offline delivery to the issuing seat once after losing its first acknowledgement', async () => {
  let author: string, editor: string;
  await withInstances('world', async (a, b, resources) => {
    const connA = await connectLocal(a.endpoint);
    const connB = await connectLocal(b.endpoint);
    const readA = connA.query as (w: WireCommandEnvelope) => Promise<any>;
    const readB = connB.query as (w: WireCommandEnvelope) => Promise<any>;

    let rev = 0;
    const listeners = new Set<() => void>();
    const bump = () => {
      rev++;
      for (const fn of [...listeners]) fn();
    };
    const subAbort = new AbortController();
    let streamError: Error | undefined;
    const eventsA: Array<{ kind: string; eventId?: string }> = [];
    const eventsB: Array<{ kind: string; eventId?: string }> = [];
    const watchActivity = (conn: Awaited<ReturnType<typeof connectLocal>>, target: Site['world'], sink: typeof eventsA) => {
      void (async () => {
        let iter: AsyncIterator<unknown> | undefined;
        const onAbort = () => { void iter?.return?.(); };
        subAbort.signal.addEventListener('abort', onAbort, { once: true });
        try {
          const stream = conn.subscribe(wire(target, 'activity.subscribe', { after: { commitSequence: 0, atCommitEnd: true } }) as any);
          iter = (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]();
          for (;;) {
            const step = await iter.next();
            if (step.done || subAbort.signal.aborted) break;
            const batch = step.value as { events?: typeof eventsA };
            if (batch.events?.length) sink.push(...batch.events);
            bump();
          }
          if (!subAbort.signal.aborted) {
            streamError ??= Error(`activity.subscribe ended for ${target.worldId}`);
            bump();
          }
        } catch (err) {
          if (!subAbort.signal.aborted) {
            streamError ??= err instanceof Error ? err : Error(String(err));
            bump();
          }
        } finally { subAbort.signal.removeEventListener('abort', onAbort); }
      })();
    };
    watchActivity(connA, a.world, eventsA);
    watchActivity(connB, b.world, eventsB);
    resources.defer(() => subAbort.abort());

    const waitUntil = async <T>(label: string, read: () => Promise<T>): Promise<T> => {
      let lastError: unknown;
      for (;;) {
        const seen = rev;
        try { return await read(); }
        catch (err) { lastError = err; }
        if (streamError) {
          throw Error(`${label}: ${streamError.message} (${lastError instanceof Error ? lastError.message : String(lastError)})`, { cause: streamError });
        }
        if (resources.disposed || subAbort.signal.aborted) {
          throw Error(`${label}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
        }
        if (rev !== seen) continue;
        await new Promise<void>(resolve => {
          const wake = () => {
            subAbort.signal.removeEventListener('abort', wake);
            listeners.delete(wake);
            resolve();
          };
          subAbort.signal.addEventListener('abort', wake, { once: true });
          listeners.add(wake);
        });
      }
    };

    const status = (site: Site, query: typeof readA, commandId: string) =>
      query(wire(role(site), 'conversation.deliveryStatus', { commandId }));

    const { port } = await b.call(wire(b.address, 'pairing.info'));
    if (resources.disposed) throw Error('Slice instance closed');
    const link = await relay(port, async () => {
      const ds = await status(a, readA, 'return');
      return ds.peerDeliveries?.some((d: { mail?: { commandId?: string } }) => d.mail?.commandId === 'return') ?? false;
    }, bump);
    resources.defer(async () => link.close());

    const reconnect = await pair(a, b, link.address);
    const offered = await roleCli(a, author, ['assignments', 'dispatch'], { dispatch: { conversationId: 'draft',
      messageId: 'brief', body: 'Revise the draft', offeredTo: role(b), workspace: workspace(a) } }, 'dispatch');
    const original = offered.result.remoteOriginal;
    expect(original).toMatchObject({ origin: { role: role(a), messageId: 'brief' }, assignee: role(b) });

    await waitUntil('dispatch confirmed at A', async () => {
      expect(await status(a, readA, 'dispatch')).toMatchObject({
        peerDeliveries: [{ confirmedThrough: 1, gaps: [], waitingForPeer: false }],
      });
    });
    const inbox = await readB(wire(role(b), 'conversation.read'));
    expect(inbox.entries).toMatchObject([{ kind: 'message', mailState: 'inFlight',
      deliveries: [{ messageId: 'brief', recipient: role(b), status: 'pending' }],
      value: { messageId: 'brief', body: 'Revise the draft', mentions: [role(b)] } }]);
    const received = await readB(wire(role(b), 'assignments.read', { assignmentId: inbox.entries[0].value.causeId }));
    expect(received.remoteOriginal).toEqual(original);

    link.cut();
    await Promise.all(([[a, b], [b, a]] as const).map(([local, peer]) => waitUntil('peer offline', async () => {
      const snapshot = await local.call(wire(local.world, 'devices.status', { peer: peer.address }));
      expect(snapshot.devices).toMatchObject([{ state: 'offline', connectionGeneration: 2, peer: { address: peer.address } }]);
    })));

    const filed = await roleCli(b, editor, ['assignments', 'deliver'], { original: received.remoteOriginal, delivery: {
      assignmentId: original.assignmentId, messageId: 'revision', body: 'Revised text', artifacts: [],
    } }, 'return');
    expect(filed.result).toMatchObject({ source: b.world, target: a.world, sourceSequence: 1, commandId: 'return' });
    expect(filed.result).not.toHaveProperty('targetCommitSequence');
    expect((await status(a, readA, 'return')).peerDeliveries).toBeUndefined();
    expect(await status(b, readB, 'return')).toMatchObject({
      peerDeliveries: [{ waitingForPeer: true, waitingReason: 'peerOffline', sendStatus: 'queued' }],
    });

    const newMail = await roleCli(b, editor, ['conversation', 'send'], { destination: a.world, message: {
      conversationId: 'followup', messageId: 'followup', body: 'Later request', recipients: [role(a)], workspace: workspace(b),
    } }, 'offline-request', b.world);
    const cancel = { source: b.world, target: a.world, sourceGeneration: newMail.result.sourceGeneration, commandId: 'offline-request' };
    await waitUntil('offline-request queued at B', async () => {
      expect(await status(b, readB, cancel.commandId)).toMatchObject({
        peerDeliveries: [{ waitingForPeer: true, waitingReason: 'peerOffline', sendStatus: 'queued' }],
      });
    });
    expect(await roleCli(b, editor, ['devices', 'cancel-mail'], cancel, 'cancel')).toMatchObject({ result: { status: 'cancelled' } });
    expect(await status(b, readB, cancel.commandId)).toMatchObject({ peerDeliveries: [{ waitingForPeer: false, sendStatus: 'cancelled' }] });

    link.arm();
    try { await reconnect(3); }
    catch (reason) {
      // The deliberate cut can also interrupt the chunks handshake after control delivered the return.
      if (!link.dropped || (reason as { error?: { code: string } })?.error?.code !== 'HOST_OFFLINE') throw reason;
    }
    await waitUntil('relay dropped acknowledgement', async () => { expect(link.dropped).toBe(true); });

    const aStatusBeforeReplay = await status(a, readA, 'return');
    expect(aStatusBeforeReplay).toMatchObject({
      peerDeliveries: [{ confirmedThrough: 1, mail: { commandId: 'return', sourceSequence: 1 } }],
    });
    const bStatusBeforeReplay = await status(b, readB, 'return');
    expect(bStatusBeforeReplay).toMatchObject({ peerDeliveries: [{ waitingForPeer: true, sendStatus: 'possiblySent' }] });
    const aDeliveriesBefore = await readA(wire(role(a), 'assignments.read', { original }));
    const aDeliveredEventsBefore = eventsA.filter(e => e.kind === 'assignments.delivered');
    expect(aDeliveredEventsBefore).toHaveLength(1);
    const actABefore = await readA(wire(a.world, 'activity.query', { roleId: 'editor' }));
    const roleSnapABefore = actABefore.events.find((e: { kind: string }) => e.kind === 'activity.roleSnapshot')!.data;
    expect(roleSnapABefore.unreadDeliveries.count).toBe(1);

    await reconnect(4);
    await waitUntil('return confirmed at B after reconnect', async () => {
      expect(await status(b, readB, 'return')).toMatchObject({
        peerDeliveries: [{ confirmedThrough: 1, gaps: [], waitingForPeer: false }],
      });
    });

    const aStatusAfterReplay = await status(a, readA, 'return');
    expect({ messages: aStatusAfterReplay.messages, peerDeliveries: aStatusAfterReplay.peerDeliveries }).toEqual({
      messages: aStatusBeforeReplay.messages,
      peerDeliveries: aStatusBeforeReplay.peerDeliveries,
    });
    const aDeliveriesAfter = await readA(wire(role(a), 'assignments.read', { original }));
    expect(aDeliveriesAfter.deliveries).toEqual(aDeliveriesBefore.deliveries);
    expect(eventsA.filter(e => e.kind === 'assignments.delivered')).toHaveLength(1);
    const actAAfter = await readA(wire(a.world, 'activity.query', { roleId: 'editor' }));
    expect(actAAfter.events.find((e: { kind: string }) => e.kind === 'activity.roleSnapshot')!.data.unreadDeliveries)
      .toEqual(roleSnapABefore.unreadDeliveries);

    const mailbox = await readA(wire(role(a), 'conversation.read', { conversationId: 'draft' }));
    expect(mailbox.entries).toMatchObject([
      { kind: 'message', value: { messageId: 'brief' } },
      { kind: 'message', value: { messageId: 'revision', body: 'Revised text',
        causeId: original.assignmentId, mentions: [role(a)], sender: { worldId: b.id, subjectId: 'editor' } } },
    ]);
    expect(aDeliveriesAfter.deliveries).toMatchObject([
      { delivery: { assignmentId: original.assignmentId, sender: { role: role(b) } }, message: { messageId: 'revision' } },
    ]);
    expect((await readB(wire(role(b), 'conversation.read'))).entries.filter((e: { kind: string; value: { messageId?: string } }) =>
      e.kind === 'message' && e.value.messageId === 'brief')).toHaveLength(1);
    expect((await status(a, readA, 'offline-request')).peerDeliveries).toBeUndefined();
  }, (a, b) => { author = seat(a); editor = seat(b); });
}, 15_000);
