import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { CommandError, Message, RoleAddress, RoleSummary } from '@rawdesk/contracts/base';
import type { Correction, DeliveryStatus } from '@rawdesk/contracts/intervention';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { OriginalSource } from '@rawdesk/contracts/round';
import type { MailApi } from '../preload/mail.js';
import type { OwnerApi } from '../preload/owner.js';
import { Budget } from './Budget.js';
import type { CorrectionTarget } from './ChatBody.js';
import { Intervene, watchedMail, type InterventionApi } from './chat/Intervene.js';
import { Rounds, type RoundFocus, type RoundsApi } from './chat/Rounds.js';
import { TurnStatus } from './chat/TurnStatus.js';
import { errorMessage, type Locale } from './errors.js';
import { ChatItems } from './OwnerItems.js';

const words = {
  zh: {
    assignments: '相关派单', assignment: '派单', open: '打开原派单',
    history: '历史送达', corrections: '纠偏', correction: '纠偏消息', action: '原行动', openAction: '查看原行动',
  },
  en: {
    assignments: 'Related assignments', assignment: 'Assignment', open: 'Open assignment',
    history: 'Delivery history', corrections: 'Corrections', correction: 'Correction', action: 'original action',
    openAction: 'View original action',
  },
};

// The owner's conversation with a role. Same rule as ownerConversationId in main/shell.ts.
const ownerConversationId = (role: RoleAddress) => `owner/${role.roleId}`;

// Passes the chat's reads through unchanged and reports every message they bring, with the role read.
export function watchMessages(mail: MailApi, onMessages: (role: RoleAddress, messages: readonly Message[]) => void): MailApi {
  return {
    ...mail,
    async read(role, view, cursor) {
      const page = await mail.read(role, view, cursor);
      if (page.ok) onMessages(role, page.value.messages);
      return page;
    },
    follow: (role, view, afterSequence, onUpdate, onEnd) => mail.follow(role, view, afterSequence, update => {
      onMessages(role, update.messages);
      onUpdate(update);
    }, onEnd),
  };
}

// Keep assignment links in mailbox order across snapshot pages and live updates.
export function addAssignmentCauses(known: readonly string[], messages: readonly Message[]): readonly string[] {
  const causes = new Set(known);
  for (const { causeKind, causeId } of messages) {
    if (causeKind === 'assignment' && causeId !== undefined) causes.add(causeId);
  }
  return causes.size === known.length ? known : [...causes];
}

const sameRole = (a: RoleAddress, b: RoleAddress) => a.deviceId === b.deviceId && a.instanceId === b.instanceId
  && a.worldId === b.worldId && a.roleId === b.roleId;

export function CauseLinks({ causes, locale, onOpenAssignment }: {
  causes: readonly string[]; locale: Locale; onOpenAssignment(assignmentId: string): void;
}) {
  const text = words[locale];
  if (causes.length === 0) return null;
  return (
    <section aria-label={text.assignments}>
      <h3>{text.assignments}</h3>
      <ul>
        {causes.map(causeId => (
          <li key={causeId}>
            {text.assignment} {causeId}{' '}
            <button type="button" onClick={() => onOpenAssignment(causeId)}>{text.open}</button>
          </li>
        ))}
      </ul>
    </section>
  );
}

// Delivery evidence of the owner's conversation with the role, read when the chat opens and after each commit
// or send. Intervene already shows the commands sent since the chat opened, so the history leaves them out.
export interface ConversationEvidence {
  status?: DeliveryStatus;
  // Commands sent from this chat since it opened, as of the read.
  sent: ReadonlySet<string>;
  error?: CommandError | undefined;
}

export function earlierEvidence({ status, sent }: ConversationEvidence) {
  return {
    messages: (status?.messages ?? []).filter(delivery => !sent.has(delivery.commandId)),
    corrections: (status?.corrections ?? []).filter(correction => !sent.has(correction.commandId)),
  };
}

// Every correction in the conversation, each with a way to its original action. The full reference is in the
// delivery evidence above.
export function CorrectionLinks({ corrections, locale, onOpenAction }: {
  corrections: readonly Correction[]; locale: Locale; onOpenAction(source: OriginalSource): void;
}) {
  const text = words[locale];
  if (corrections.length === 0) return null;
  return (
    <section aria-label={text.corrections}>
      <h3>{text.corrections}</h3>
      <ul>
        {corrections.map(correction => (
          <li key={`${correction.commandId}\n${correction.message.messageId}`}>
            {text.correction} {correction.message.messageId} · {text.action} {correction.originalAction.sourceId}{' '}
            <button type="button" onClick={() => onOpenAction(correction.originalAction)}>{text.openAction}</button>
          </li>
        ))}
      </ul>
    </section>
  );
}

// A role's chat: the budget its current round runs under, the owner items it raised (an approval item shows
// the same card as the inbox), what each of its rounds did, the conversation with its interrupt and delivery
// evidence, earlier delivery evidence and corrections, then the assignments its messages came from.
// 纠正 on any round item puts the chat box into a correction of that item.
export function RoleChat({
  mail, owner, intervention, rounds, role, roles, locale, focusItemId, focusRound, cardFor, onOpenInbox, onOpenAssignment,
  onOpenAction, onOpenOriginal,
}: {
  mail: MailApi; owner: OwnerApi; intervention: InterventionApi; rounds: RoundsApi; role: RoleSummary; roles: readonly RoleSummary[];
  locale: Locale; focusItemId?: string | undefined; focusRound?: RoundFocus | undefined;
  cardFor(item: InboxItem, onChanged: () => void): ReactNode | undefined;
  onOpenInbox(itemId: string): void; onOpenAssignment(assignmentId: string): void; onOpenAction(source: OriginalSource): void;
  onOpenOriginal(recordId: string): void;
}) {
  const text = words[locale];
  const { deviceId, instanceId, worldId, roleId } = role.address;
  const [causes, setCauses] = useState<readonly string[]>([]);
  const [correcting, setCorrecting] = useState<CorrectionTarget>();
  const [evidence, setEvidence] = useState<ConversationEvidence>({ sent: new Set() });
  const current = useRef(role.address);
  current.current = role.address;
  const sent = useRef(new Set<string>());
  // The chat box, focused when the owner picks an item to correct.
  const composer = useRef<HTMLDivElement>(null);
  const correct = (target: CorrectionTarget) => {
    setCorrecting(target);
    composer.current?.querySelector<HTMLTextAreaElement>('form textarea')?.focus();
  };
  const reads = useRef(0);
  const evidenceRead = useRef<{ dirty: boolean } | undefined>(undefined);
  // Set once this chat has made its own first read for the role on screen.
  const ready = useRef(false);

  // Only the latest read, and only for the role on screen, is shown. The sends left out are those known when
  // the result arrives, so a send that commits during the read is not shown twice.
  const readEvidence = useRef(() => {});
  readEvidence.current = () => {
    if (evidenceRead.current) {
      evidenceRead.current.dirty = true;
      return;
    }
    const pending = { dirty: false };
    evidenceRead.current = pending;
    const read = ++reads.current;
    const target = current.current;
    void intervention.query({
      method: 'conversation.deliveryStatus', target, params: { conversationId: ownerConversationId(target) },
    }).then(outcome => {
      if (read !== reads.current || !sameRole(target, current.current)) return;
      setEvidence(known => outcome.ok ? { status: outcome.value, sent: new Set(sent.current) } : { ...known, error: outcome.error });
    }).finally(() => {
      if (evidenceRead.current !== pending) return;
      evidenceRead.current = undefined;
      if (pending.dirty) readEvidence.current();
    });
  };

  // Another role starts empty. Late reads for the previous role are dropped.
  useEffect(() => {
    setCauses([]);
    setCorrecting(undefined);
    sent.current = new Set();
    setEvidence({ sent: new Set() });
    readEvidence.current();
    ready.current = true;
    return () => {
      ready.current = false;
      reads.current += 1;
      evidenceRead.current = undefined;
    };
  }, [intervention, deviceId, instanceId, worldId, roleId]);

  // Intervene reads the role status once on every refresh: after a send, a commit, an interrupt and the owner's
  // reload. The conversation's evidence is read again at the same times.
  const watchedIntervention = useMemo((): InterventionApi => ({
    ...intervention,
    query(request) {
      if (request.method === 'occupancy.status' && ready.current && sameRole(request.target as RoleAddress, current.current)) {
        readEvidence.current();
      }
      return intervention.query(request);
    },
  }), [intervention]);

  // Stable while the mail port is unchanged, so the chat does not read again.
  const watched = useMemo(() => watchedMail(
    watchMessages(mail, (read, messages) => {
      if (sameRole(read, current.current)) setCauses(known => addAssignmentCauses(known, messages));
    }),
    // Intervene shows this send from now on, so the history leaves it out at once.
    (commandId, recipient) => {
      if (!sameRole(recipient, current.current)) return;
      sent.current.add(commandId);
      setEvidence(known => ({ ...known, sent: new Set(sent.current) }));
    },
    () => {},
  ), [mail]);

  const earlier = earlierEvidence(evidence);
  return (
    <div>
      <Budget api={owner} source={{ role: role.address }} locale={locale} />
      <ChatItems
        api={owner} role={role.address} roles={roles} locale={locale} focusItemId={focusItemId}
        cardFor={cardFor} onOpenInbox={onOpenInbox}
      />
      <Rounds
        api={rounds} role={role.address} locale={locale} focus={focusRound}
        onCorrect={correct} onOpenOriginal={onOpenOriginal}
      />
      <div ref={composer}>
        <Intervene
          mail={watched} api={watchedIntervention} role={role} roles={roles} locale={locale}
          correcting={correcting} onCorrecting={setCorrecting}
        />
      </div>
      {evidence.error && <p role="alert">{errorMessage(evidence.error, locale)}</p>}
      {(earlier.messages.length > 0 || earlier.corrections.length > 0) && (
        <section aria-label={text.history}>
          <h3>{text.history}</h3>
          <TurnStatus messages={earlier.messages} corrections={earlier.corrections} interrupts={[]} locale={locale} />
        </section>
      )}
      <CorrectionLinks corrections={evidence.status?.corrections ?? []} locale={locale} onOpenAction={onOpenAction} />
      <CauseLinks causes={causes} locale={locale} onOpenAssignment={onOpenAssignment} />
    </div>
  );
}
