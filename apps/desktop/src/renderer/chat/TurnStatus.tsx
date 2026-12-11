import type {
  CancelState, Correction, InterruptReceipt, MessageDelivery, MessageDeliveryState, RoundEnd, RoundRef,
} from '@rawdesk/contracts/intervention';
import type { Locale } from '../errors.js';

// Each message and each interrupt keeps its own evidence. Nothing here is inferred from another line.
// Undelivered, vendor accepted, confirmed in a round and needs reconciliation are separate states.
export type DeliveryPhase = 'undelivered' | 'vendorAccepted' | 'inRound' | 'needsReconciliation';

export const deliveryPhase: Record<MessageDeliveryState, DeliveryPhase> = {
  queued: 'undelivered',
  dispatching: 'undelivered',
  nextRound: 'undelivered',
  vendorAccepted: 'vendorAccepted',
  consumed: 'inRound',
  needsReconciliation: 'needsReconciliation',
};

const words = {
  zh: {
    round: '轮', generation: '代次', session: '会话', attempt: '尝试',
    states: {
      queued: '未送达 · 已排队', dispatching: '未送达 · 正在递交', nextRound: '未送达 · 已排队，下一轮送达',
      vendorAccepted: '厂商已接受', consumed: '已进入', needsReconciliation: '待核对：发出后没有收到回执',
    } satisfies Record<MessageDeliveryState, string>,
    evidence: '证据',
    message: '消息号',
    interrupt: '打断',
    target: '目标',
    cancel: '取消应答',
    cancelStates: {
      withdrawnBeforeSend: '发出前已撤回', awaitingReady: '等原轮到可安全取消的时机', sent: '已向原轮发出取消，厂商还没应答',
      vendorAcknowledged: '厂商已应答取消', unconfirmed: '停止未确认',
    } satisfies Record<CancelState, string>,
    reply: '应答',
    terminal: '原轮终态',
    noTerminal: '还没收到原轮终态',
    ends: { completed: '正常结束', interrupted: '已打断', failed: '失败' } satisfies Record<RoundEnd['state'], string>,
    source: '来源',
    correction: '纠偏',
    correctsAction: '指向原行动',
    settings: '生效设定',
    originalRef: '原文引用',
    deliveries: '插话送达',
    interrupts: '打断回报',
    corrections: '纠偏引用',
  },
  en: {
    round: 'round', generation: 'generation', session: 'session', attempt: 'attempt',
    states: {
      queued: 'Not delivered · queued', dispatching: 'Not delivered · sending', nextRound: 'Not delivered · queued for the next round',
      vendorAccepted: 'Accepted by the vendor', consumed: 'Entered', needsReconciliation: 'Needs reconciliation: sent without a receipt',
    } satisfies Record<MessageDeliveryState, string>,
    evidence: 'evidence',
    message: 'Message',
    interrupt: 'Interrupt',
    target: 'target',
    cancel: 'Cancel reply',
    cancelStates: {
      withdrawnBeforeSend: 'Withdrawn before sending', awaitingReady: 'Waiting until the round can be cancelled safely',
      sent: 'Cancel sent to the round, no vendor reply yet', vendorAcknowledged: 'Vendor acknowledged the cancel',
      unconfirmed: 'Stop not confirmed',
    } satisfies Record<CancelState, string>,
    reply: 'reply',
    terminal: 'Round end',
    noTerminal: 'No end report from the round yet',
    ends: { completed: 'Completed', interrupted: 'Interrupted', failed: 'Failed' } satisfies Record<RoundEnd['state'], string>,
    source: 'source',
    correction: 'Correction',
    correctsAction: 'refers to the original action',
    settings: 'settings in force',
    originalRef: 'original',
    deliveries: 'Message delivery',
    interrupts: 'Interrupt reports',
    corrections: 'Correction references',
  },
};

// A round is named by every part of its identity: an interrupt never stands for "whatever round is current".
export function roundLabel(round: RoundRef, locale: Locale): string {
  const text = words[locale];
  return `${text.round} ${round.roundId} · ${text.generation} ${round.occupancyGeneration} · ${text.session} ${round.sessionId}`
    + ` · ${text.attempt} ${round.attemptId}`;
}

export function deliveryText(delivery: MessageDelivery, locale: Locale): string {
  const text = words[locale];
  const state = text.states[delivery.state];
  const round = delivery.round ? ` ${roundLabel(delivery.round, locale)}` : '';
  const evidence = delivery.evidenceRef ? ` · ${text.evidence} ${delivery.evidenceRef}` : '';
  return `${state}${round}${evidence}`;
}

export function cancelText(receipt: InterruptReceipt, locale: Locale): string {
  const text = words[locale];
  const reply = receipt.replyRef ? ` · ${text.reply} ${receipt.replyRef}` : '';
  return `${text.cancel}：${text.cancelStates[receipt.cancelState]}${reply}`;
}

// The original round's own end report. It is not derived from the cancel reply.
export function terminalText(receipt: InterruptReceipt, locale: Locale): string {
  const text = words[locale];
  const end = receipt.terminal;
  if (!end) return `${text.terminal}：${text.noTerminal}`;
  const failure = end.error ? ` · ${end.error.code} · ${end.error.vendorReason}${end.error.vendorRequestId ? ` (${end.error.vendorRequestId})` : ''}` : '';
  return `${text.terminal}：${text.ends[end.state]}${failure} · ${text.source} ${end.sourceRef}`;
}

export function correctionText(correction: Correction, locale: Locale): string {
  const text = words[locale];
  const action = correction.originalAction;
  return `${text.correction} ${text.message} ${correction.message.messageId} · ${text.correctsAction} ${action.sourceId}`
    + ` · ${roundLabel(action.round, locale)} · ${text.settings} ${action.settingsVersion} · ${text.originalRef} ${action.originalRef}`;
}

export function MessageDeliveryLine({ delivery, locale }: { delivery: MessageDelivery; locale: Locale }) {
  return (
    <li data-phase={deliveryPhase[delivery.state]}>
      {words[locale].message} {delivery.message.messageId} · {deliveryText(delivery, locale)}
    </li>
  );
}

// The cancel reply and the original round's end arrive independently and in either order, so they are two lines.
export function InterruptLine({ receipt, locale }: { receipt: InterruptReceipt; locale: Locale }) {
  const text = words[locale];
  return (
    <li>
      {text.interrupt} · {text.target} {roundLabel(receipt.round, locale)}
      <br />
      <span data-report="cancel">{cancelText(receipt, locale)}</span>
      <br />
      <span data-report="terminal">{terminalText(receipt, locale)}</span>
    </li>
  );
}

export function TurnStatus({ messages, corrections, interrupts, locale }: {
  messages: readonly MessageDelivery[]; corrections: readonly Correction[]; interrupts: readonly InterruptReceipt[];
  locale: Locale;
}) {
  const text = words[locale];
  return (
    <div>
      {messages.length > 0 && (
        <>
          <h3>{text.deliveries}</h3>
          <ul>
            {messages.map(delivery => (
              <MessageDeliveryLine
                key={`${delivery.commandId}\n${delivery.message.conversationId}\n${delivery.message.messageId}\n${delivery.message.role.roleId}`}
                delivery={delivery} locale={locale}
              />
            ))}
          </ul>
        </>
      )}
      {corrections.length > 0 && (
        <>
          <h3>{text.corrections}</h3>
          <ul>
            {corrections.map(correction => (
              <li key={`${correction.commandId}\n${correction.message.messageId}`}>{correctionText(correction, locale)}</li>
            ))}
          </ul>
        </>
      )}
      {interrupts.length > 0 && (
        <>
          <h3>{text.interrupts}</h3>
          <ul>
            {interrupts.map(receipt => <InterruptLine key={receipt.commandId} receipt={receipt} locale={locale} />)}
          </ul>
        </>
      )}
    </div>
  );
}
