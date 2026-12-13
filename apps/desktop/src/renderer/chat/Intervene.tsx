import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { CommandError, Receipt, RoleAddress, RoleSummary } from '@rawdesk/contracts/base';
import type { DeliveryStatus, InterruptReceipt, RoundRef } from '@rawdesk/contracts/intervention';
import type { OperationTypes as InterventionOperationTypes } from '@rawdesk/contracts/intervention/operations';
import type { OccupancyStatus, RoundAttemptState } from '@rawdesk/contracts/round';
import type { OperationTypes as RoundOperationTypes } from '@rawdesk/contracts/round/operations';
import type { MailApi, Outcome } from '../../preload/mail.js';
import { Chat, type CorrectionTarget } from '../ChatBody.js';
import { errorMessage, receiptLabel, type Locale } from '../errors.js';
import { roundLabel, TurnStatus } from './TurnStatus.js';

// Interjection is an ordinary conversation.send from the chat's own input box. This group only adds
// the explicit interrupt and the per-command evidence reads.
type Ops = InterventionOperationTypes & Pick<RoundOperationTypes, 'occupancy.status'>;
export type InterventionQuery = 'conversation.deliveryStatus' | 'occupancy.interruptStatus' | 'occupancy.status';

export type InterventionRequest<M extends keyof Ops> = { method: M; target: Ops[M]['target']; params: Ops[M]['params'] };
export type InterruptAction = InterventionRequest<'occupancy.interrupt'>;

// Implemented by the preload. Each call maps to one public handler on the local engine.
export interface InterventionApi {
  query<M extends InterventionQuery>(request: InterventionRequest<M>): Promise<Outcome<Ops[M]['result']>>;
  command(request: InterruptAction & { commandId: string }): Promise<Receipt<InterruptReceipt>>;
}

// States in which the bound attempt can still be running. The engine decides whether the cancel applies.
const live: ReadonlySet<RoundAttemptState> = new Set(['starting', 'inRound', 'waitingOwner', 'waitingCondition', 'needsReconciliation']);

// The interrupt names the exact generation, session, round and attempt that was read, never "the current round".
export function interruptAction(status: OccupancyStatus | undefined): InterruptAction | undefined {
  const attempt = status?.attempt;
  if (!attempt || attempt.terminalSourceId !== undefined || !live.has(attempt.state)) return undefined;
  return { method: 'occupancy.interrupt', target: attempt.binding.round.role, params: { round: attempt.binding.round } };
}

// One command id per round. Pressing again for the same round repeats the same command and reads the same action.
export function interruptCommandId(ids: Map<string, string>, round: RoundRef): string {
  const key = JSON.stringify([
    round.role.deviceId, round.role.instanceId, round.role.worldId, round.role.roleId,
    round.occupancyGeneration, round.sessionId, round.roundId, round.attemptId,
  ]);
  const known = ids.get(key);
  if (known) return known;
  const commandId = crypto.randomUUID();
  ids.set(key, commandId);
  return commandId;
}

const words = {
  zh: {
    interrupt: '打断这一轮', noRound: '现在没有可打断的轮', reload: '重新读取送达和打断', unread: '轮状态未读出',
  },
  en: {
    interrupt: 'Interrupt this round', noRound: 'No round to interrupt now', reload: 'Read delivery and interrupts again',
    unread: 'Round status unavailable',
  },
};

// The button carries its target round in both its label and its action.
export function InterruptBar({ status, locale, busy = false, onInterrupt }: {
  status: OccupancyStatus | undefined; locale: Locale; busy?: boolean; onInterrupt(action: InterruptAction): void;
}) {
  const text = words[locale];
  const action = interruptAction(status);
  if (!status) return <p>{text.unread}</p>;
  if (!action) return <p>{text.noRound}</p>;
  return (
    <p>
      <button type="button" disabled={busy} onClick={() => onInterrupt(action)}>
        {text.interrupt} · {roundLabel(action.params.round, locale)}
      </button>
    </p>
  );
}

// Wraps the mail port so the chat's input box keeps its own send flow. Every send that may have committed is
// reported with its recipient, and every conversation commit asks for fresh evidence.
export function watchedMail(
  mail: MailApi, onSent: (commandId: string, recipient: RoleAddress) => void, onCommit: () => void,
): MailApi {
  return {
    ...mail,
    async send(draft) {
      const receipt = await mail.send(draft);
      if (receipt.status !== 'failed') onSent(draft.commandId, draft.recipient);
      return receipt;
    },
    follow: (role, view, afterSequence, onUpdate, onEnd) => mail.follow(role, view, afterSequence, update => {
      onUpdate(update);
      onCommit();
    }, onEnd),
  };
}

const sameRole = (a: RoleAddress, b: RoleAddress) => a.deviceId === b.deviceId && a.instanceId === b.instanceId
  && a.worldId === b.worldId && a.roleId === b.roleId;

export interface Interrupted {
  round: RoundRef;
  commandId: string;
  // The command receipt while it still needs to be shown: a failure, or an unknown result not yet reconciled.
  receipt?: Receipt<InterruptReceipt>;
  status?: InterruptReceipt;
}

export interface InterveneView {
  status?: OccupancyStatus;
  deliveries: ReadonlyMap<string, DeliveryStatus>;
  interrupts: readonly Interrupted[];
  error?: CommandError | undefined;
  busy: boolean;
}

export const emptyIntervene: InterveneView = { deliveries: new Map(), interrupts: [], busy: false };

export interface InterveneSession {
  refresh(): Promise<void>;
  // A send from the chat box. Only a send to this session's role is tracked.
  sent(commandId: string, recipient: RoleAddress): void;
  commit(): void;
  interrupt(action: InterruptAction): Promise<void>;
  // After close nothing is shown and nothing more is read, including results of calls already in flight.
  close(): void;
}

// Interjection and interrupt evidence for one role. Switching roles closes the old session and opens a new one.
export function interveneSession(api: InterventionApi, role: RoleAddress, show: (view: InterveneView) => void): InterveneSession {
  let closed = false;
  let refreshing: Promise<void> | undefined;
  let dirty = false;
  let busy = false;
  let view = emptyIntervene;
  const sent: string[] = [];
  const interrupted: Interrupted[] = [];
  const ids = new Map<string, string>();
  const publish = (change: Partial<InterveneView>) => {
    view = { ...view, ...change };
    show(view);
  };

  // A burst of conversation commits needs one trailing snapshot. Keep the
  // first response visible even when more changes arrive during the read.
  function refresh(): Promise<void> {
    if (closed) return Promise.resolve();
    dirty = true;
    return refreshing ??= drain();
  }

  async function drain() {
    try {
      while (!closed && dirty) {
        dirty = false;
        await read();
      }
    } finally { refreshing = undefined; }
  }

  async function read() {
    const commands = [...sent];
    // A command that was not committed has no interrupt record to read.
    const tracked = interrupted.filter(entry => !entry.status?.terminal && (entry.status !== undefined || entry.receipt?.status !== 'failed'));
    const [read, ...rest] = await Promise.all([
      api.query({ method: 'occupancy.status', target: role, params: {} }),
      ...commands.map(commandId => api.query({ method: 'conversation.deliveryStatus', target: role, params: { commandId } })),
    ]);
    if (closed) return;
    const reports = await Promise.all(tracked.map(entry => api.query({
      method: 'occupancy.interruptStatus', target: entry.round.role, params: { commandId: entry.commandId },
    })));
    if (closed) return;
    const failed = [read!, ...rest, ...reports].find(outcome => !outcome.ok);
    const deliveries = new Map(view.deliveries);
    rest.forEach((outcome, at) => {
      if (outcome.ok) deliveries.set(commands[at]!, outcome.value);
    });
    reports.forEach((outcome, at) => {
      if (!outcome.ok) return;
      // The record is read back, so the unknown receipt is settled.
      tracked[at]!.status = outcome.value;
      delete tracked[at]!.receipt;
    });
    publish({
      ...(read!.ok ? { status: read!.value } : {}),
      deliveries, interrupts: [...interrupted], error: failed && !failed.ok ? failed.error : undefined,
    });
  }

  return {
    refresh,
    sent(commandId, recipient) {
      if (closed || !sameRole(recipient, role)) return;
      if (!sent.includes(commandId)) sent.push(commandId);
      void refresh();
    },
    commit() {
      void refresh();
    },
    async interrupt(action) {
      if (closed || busy || !sameRole(action.target, role)) return;
      const round = action.params.round;
      const commandId = interruptCommandId(ids, round);
      busy = true;
      publish({ busy });
      let receipt: Receipt<InterruptReceipt>;
      try {
        receipt = await api.command({ ...action, commandId });
      } finally {
        busy = false;
        if (!closed) publish({ busy });
      }
      if (closed) return;
      let entry = interrupted.find(known => known.commandId === commandId);
      if (!entry) {
        entry = { round, commandId };
        interrupted.push(entry);
      }
      if ('error' in receipt) entry.receipt = receipt;
      else {
        delete entry.receipt;
        entry.status = receipt.result;
      }
      publish({ interrupts: [...interrupted] });
      void refresh();
    },
    close() {
      closed = true;
      dirty = false;
    },
  };
}

// The Task-4 chat plus the explicit interrupt and the evidence of each interjection and interrupt.
// A new session starts with an empty input; history is never placed into it.
// correcting is the role's action the chat box's next send corrects.
export function Intervene({ mail, api, role, roles, locale, correcting, onCorrecting }: {
  mail: MailApi; api: InterventionApi; role: RoleSummary; roles: readonly RoleSummary[]; locale: Locale;
  correcting?: CorrectionTarget | undefined; onCorrecting?: Dispatch<SetStateAction<CorrectionTarget | undefined>>;
}) {
  const text = words[locale];
  const { worldId, deviceId, instanceId, roleId } = role.address;
  const [view, setView] = useState(emptyIntervene);
  const session = useRef<InterveneSession>(undefined);

  useEffect(() => {
    const opened = interveneSession(api, { worldId, deviceId, instanceId, roleId }, setView);
    session.current = opened;
    setView(emptyIntervene);
    void opened.refresh();
    return () => opened.close();
  }, [api, worldId, deviceId, instanceId, roleId]);

  // Stable while the mail port is unchanged, so the chat does not re-read. Late sends go to the open session,
  // which ignores a recipient other than its own role.
  const watched = useMemo(() => watchedMail(
    mail,
    (commandId, recipient) => session.current?.sent(commandId, recipient),
    () => session.current?.commit(),
  ), [mail]);

  const { status, deliveries, interrupts, error, busy } = view;
  const failedReceipts = interrupts.flatMap(entry => entry.receipt && 'error' in entry.receipt ? [entry.receipt] : []);
  const delivery = [...deliveries.values()];
  return (
    <section>
      <InterruptBar status={status} locale={locale} busy={busy} onInterrupt={action => void session.current?.interrupt(action)} />
      {failedReceipts.map(receipt => 'error' in receipt && (
        <p role="alert" key={receipt.commandId}>{receiptLabel(receipt.status, locale)} · {errorMessage(receipt.error, locale)}</p>
      ))}
      {error && <p role="alert">{errorMessage(error, locale)}</p>}
      <Chat
        api={watched} role={role} roles={roles} locale={locale} correcting={correcting}
        {...(onCorrecting ? { onCorrecting } : {})}
      />
      <TurnStatus
        messages={delivery.flatMap(status => status.messages)}
        corrections={delivery.flatMap(status => status.corrections)}
        interrupts={interrupts.flatMap(entry => entry.status ? [entry.status] : [])}
        locale={locale}
      />
      <button type="button" onClick={() => void session.current?.refresh()}>{text.reload}</button>
    </section>
  );
}
