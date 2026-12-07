import type { WorldAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { type PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import { issueSessionToken, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { execute } from '@rawdesk/command-runtime/execute';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { put } from '../../../src/execution/wake.js';
import { worldPeerMail } from '../../../src/execution/peer-receive.js';
import { peerMailWriter } from '../../../src/execution/peer-mail.js';
import { worldMutations } from '../../../src/execution/world-commands.js';
import { mailHandlers } from '../../../src/server.js';
import { worldSessions } from '../../../src/runtime/readers.js';
import { editor, proofWorld, state } from './fixture.js';

const presets = new URL('../../../../../presets/', import.meta.url).pathname;
const operations = { 'devices.receiveMail': { kind: 'command', version: 1 },
  'devices.acknowledgeMail': { kind: 'command', version: 1 } } satisfies LanPorts['operations'];

export function letters(store: ReturnType<typeof proofWorld>, peer: PeerIdentity, network: () => ReturnType<typeof createLanNode>) {
  const { db, world, writer, workspace, commit, owner } = store;
  const mailbox = peerMailWriter({ db, world, commit, state: state(), sourceGeneration: 1,
    mailbox: worldPeerMail(db, world, writer, commit), publish() {}, wake() {},
    transport: { async control() {
      const link = network().control(peer);
      if (!link) throw localFailure('HOST_OFFLINE');
      return link;
    }, send: (_target, generation, wire, signal) => network().requestOnControl(peer, generation, 'command', wire, signal) },
  });
  const assignments = assignmentHandlers({ peerMail: mailbox.services, sessions: worldSessions(db), artifacts: { registered: () => undefined },
    settingsFor() { throw Error('Unexpected placement'); } });
  const commands = { ...assignments, ...worldMutations(db, mailHandlers(presets, world), () => true, mailbox.services) };
  const handlers = new Map(Object.entries(commands).map(([name, handler]) => [name,
    async (request: WireCommandEnvelope, caller: AuthenticatedCaller) => execute(writer, request, caller, handler)]));
  const ports = { operations, async *deliver(_kind, wire, hello) {
    yield await mailbox.incoming({ method: wire.method, hello, payload: wire.params.payload });
  } } satisfies Pick<LanPorts, 'operations' | 'deliver'>;
  return {
    ...ports, handlers, settle: mailbox.kick, close: mailbox.close,
    async assignTo(destination: WorldAddress) {
      const source = editor(world);
      const session = commit('test.group', tx => {
        put(tx, { domain: 'organization.business', id: 'editorial' },
          { organization: { archived: false, values: { executionScope: { scope: 'world', worldId: world.worldId },
            relations: [{ relationId: 'member', kind: 'member', from: { kind: 'role', id: 'editor' }, to: { kind: 'node', id: 'editorial' } }] } } });
        const binding = { scope: 'world' as const, worldId: world.worldId, role: source, execution: owner.source,
          occupancyGeneration: 1, sessionId: 'source-role', tree: { treeId: 'source', launchId: 'source', treeGeneration: 1 } };
        const token = issueSessionToken(binding);
        tx.apply(token.changes);
        put(tx, { domain: 'occupancy.current', id: source.roleId }, { occupancyGeneration: 1, sessionId: binding.sessionId });
        return { ...binding, tokenDigest: sessionDigest(token.secret), revoked: false };
      });
      const command = { protocolMajor: 1, method: 'assignments.dispatch', commandId: 'peer-assignment', target: source,
        params: { dispatch: { conversationId: 'deliveries', messageId: 'brief', body: '原单', groupId: 'editorial',
          offeredTo: editor(destination), workspace } } } as const;
      const caller = { source: owner.source, principal: 'role' as const, subjectId: 'editor', sourceGeneration: 1, session };
      const result = await handlers.get(command.method)!(command, caller);
      if ('error' in result) throw result;
      return (result.result as AssignmentView<'wire'>).remoteOriginal!;
    },
    bodies() {
      return db.prepare(`SELECT json_extract(value_json, '$.body') AS body FROM current_rows WHERE domain='conversations.message'`).all();
    },
  };
}
