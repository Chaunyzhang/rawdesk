import type { BroadcastChannel } from 'node:worker_threads';
import { peerSendHandler, type PeerMailServices } from '@rawdesk/command-runtime/assignment-commands';
import type { ConstraintPort } from '@rawdesk/command-runtime/constraint-port';
import type { DatabaseSync } from 'node:sqlite';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import { mcpHandlers } from '@rawdesk/command-runtime/mcp-commands';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import { skillCommands } from '@rawdesk/command-runtime/skill-commands';
import { waitHandlers, type WaitServices } from '@rawdesk/command-runtime/wait-commands';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { readBlindReply } from '@rawdesk/sqlite-store/group-read';
import { localSkillPackages } from '@rawdesk/system-integrations/skills/local-package';
import type { mailHandlers } from '../server.js';
import type { Start } from '../runtime/writer-config.js';
import { canReadEvidence } from '../runtime/world-views.js';
import { holder } from './broker.js';
import { interventionMailHandler } from './intervene.js';
import { reconcileReservation } from '@rawdesk/budget/settle';
import { reconcileAction } from './provider-requests.js';
import { keepAwakeHandlers, keepAwakeSupported } from './keep-awake.js';
import { triggerHandlers } from './triggers.js';

export function waitServices(db: DatabaseSync, now = Date.now): WaitServices {
  const sequence = db.prepare('SELECT commit_sequence FROM current_rows WHERE domain=? AND id=?');
  return {
    now,
    rowSequence(domain, id) {
      const row = sequence.get(domain, id);
      return row && Number(row.commit_sequence);
    },
    canReadMailSource: (...args) => canReadEvidence(db, ...args),
    *readRows(domain) {
      for (const row of db.prepare('SELECT value_json, commit_sequence FROM current_rows WHERE domain=?').iterate(domain)) {
        yield { value: JSON.parse(String(row.value_json)), commitSequence: Number(row.commit_sequence) };
      }
    },
  };
}

// Roles whose settings name the MCP server, read inside the writer's transaction.
function rolesUsingMcp(db: DatabaseSync) {
  return (_tx: unknown, name: string) => db.prepare(`SELECT id FROM current_rows WHERE domain='organization.role' AND EXISTS
    (SELECT 1 FROM json_each(value_json, '$.organization.settings.mcpServers') WHERE value=?) ORDER BY id`).all(name).map(row => String(row.id));
}

export function worldMutations(db: DatabaseSync, mail: ReturnType<typeof mailHandlers>,
  trustedOwner: (caller: AuthenticatedCaller) => boolean, peerMail?: PeerMailServices, constraints?: ConstraintPort) {
  const groups = groupHandlers({ trustedOwner, readBlindReply: (...args) => readBlindReply(db, ...args), ...(constraints !== undefined && { constraints }) });
  const ordinary = interventionMailHandler(mail('conversation.send'));
  const remote = peerMail && peerSendHandler(peerMail, constraints);
  const post = interventionMailHandler(groups['conversation.send']);
  return {
    ...groups, ...inboxHandlers({ trustedOwner, canReadSource: (_tx, ...args) => canReadEvidence(db, ...args) }),
    ...triggerHandlers(Date.now), ...keepAwakeHandlers(db, Date.now, keepAwakeSupported), ...mcpHandlers(rolesUsingMcp(db)), ...waitHandlers(waitServices(db)), 'actions.reconcile': reconcileAction(db, reconcileReservation),
    'organization.create': mail('organization.create'), 'organization.apply': mail('organization.apply'),
    'organization.archive': mail('organization.archive'),
    'organization.update': mail('organization.update'), 'organization.reviseSettings': mail('organization.reviseSettings'),
    'conversation.send': { ...ordinary,
      versionedRow: (wire: WireCommandEnvelope, caller: AuthenticatedCaller, tx: Parameters<typeof ordinary.decide>[0]) =>
        (remote && 'destination' in wire.params ? remote : ordinary).versionedRow!(wire, caller, tx),
      decide(...args: Parameters<typeof ordinary.decide>) {
        const { params } = args[1];
        if (remote && 'destination' in params) return remote.decide(...args);
        return (params.kind === undefined ? ordinary : params.kind === 'post' ? post : groups['conversation.send']).decide(...args);
      } },
  };
}

export function worldSkillCommands(options: Start, writer: TransactionPort, committed: BroadcastChannel) {
  const packages = localSkillPackages(options.endpoint.instanceRoot, async ref => (await holder(options, 'resolve', ref)).realPath);
  const skill = skillCommands(writer, packages);
  const perform = async (wire: WireCommandEnvelope, caller: AuthenticatedCaller) => {
    const receipt = await skill(wire as Parameters<typeof skill>[0], caller);
    if (!('error' in receipt)) committed.postMessage(receipt.commitSequence);
    return receipt;
  };
  return { 'extensions.installSkill': perform, 'extensions.updateSkill': perform, 'extensions.shareSkill': perform };
}
