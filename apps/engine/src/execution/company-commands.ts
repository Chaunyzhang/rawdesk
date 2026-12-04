import type { BroadcastChannel } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';
import { accountHandlers } from '@rawdesk/command-runtime/account-commands';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import type { AuthenticatedCaller, TransactionPort } from '@rawdesk/command-runtime/ports';
import { skillCommands } from '@rawdesk/command-runtime/skill-commands';
import { waitHandlers, type WaitServices } from '@rawdesk/command-runtime/wait-commands';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { readBlindReply, readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { localSkillPackages } from '@rawdesk/system-integrations/skills/local-package';
import type { mailHandlers } from '../server.js';
import type { Start } from '../runtime/writer-config.js';
import { canReadEvidence } from '../runtime/company-views.js';
import { legacyAccountSelection, readLegacyExecutionConfig } from './account-config.js';
import { holder } from './broker.js';
import { interventionMailHandler } from './intervene.js';
import { reconcileAction } from './provider-requests.js';
import { triggerHandlers } from './triggers.js';

export function waitServices(db: DatabaseSync, now = Date.now): WaitServices {
  return {
    now,
    readMailbox: (...args) => readGroupMailbox(db, ...args),
    canReadMailSource: (...args) => canReadEvidence(db, ...args),
    *readRows(domain) {
      for (const row of db.prepare('SELECT value_json, commit_sequence FROM current_rows WHERE domain=?').iterate(domain)) {
        yield { value: JSON.parse(String(row.value_json)), commitSequence: Number(row.commit_sequence) };
      }
    },
  };
}

export function companyMutations(db: DatabaseSync, root: string, mail: ReturnType<typeof mailHandlers>,
  trustedOwner: (caller: AuthenticatedCaller) => boolean) {
  const groups = groupHandlers({ trustedOwner, readBlindReply: (...args) => readBlindReply(db, ...args) });
  const ordinary = interventionMailHandler(mail('conversation.send'));
  const post = interventionMailHandler(groups['conversation.send']);
  return {
    ...accountHandlers({ legacySelection: (tx, role, scope) => legacyAccountSelection(tx, role, scope, readLegacyExecutionConfig(root)) }),
    ...groups, ...inboxHandlers({ trustedOwner, canReadSource: (_tx, ...args) => canReadEvidence(db, ...args) }),
    ...triggerHandlers(Date.now), ...waitHandlers(waitServices(db)), 'actions.reconcile': reconcileAction(db),
    'organization.create': mail('organization.create'), 'organization.archive': mail('organization.archive'),
    'organization.update': mail('organization.update'), 'organization.reviseSettings': mail('organization.reviseSettings'),
    'conversation.send': { ...ordinary, decide(...args: Parameters<typeof ordinary.decide>) {
      const { kind } = args[1].params;
      return (kind === undefined ? ordinary : kind === 'post' ? post : groups['conversation.send']).decide(...args);
    } },
  };
}

export function companySkillCommands(options: Start, writer: TransactionPort, committed: BroadcastChannel) {
  const packages = localSkillPackages(options.endpoint.instanceRoot, async ref => (await holder(options, 'resolve', ref)).realPath);
  const skill = skillCommands(writer, packages);
  const perform = async (wire: WireCommandEnvelope, caller: AuthenticatedCaller) => {
    const receipt = await skill(wire as Parameters<typeof skill>[0], caller);
    if (!('error' in receipt)) committed.postMessage(receipt.commitSequence);
    return receipt;
  };
  return { 'extensions.installSkill': perform, 'extensions.updateSkill': perform, 'extensions.shareSkill': perform };
}
