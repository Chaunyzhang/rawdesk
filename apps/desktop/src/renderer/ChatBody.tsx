import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type {
  CommandError, ConversationSnapshot, ConversationUpdate, Message, MessageAuthor, Receipt, RecipientReceipt,
  RoleAddress, RoleSummary, SentMessage,
} from '@rawdesk/contracts/base';
import type { Draft, MailApi, MailView } from '../preload/mail.js';
import { deliveryLabel, errorMessage, receiptLabel, type Locale } from './errors.js';
import { roleName } from './names.js';

export interface ChatState {
  messages: Message[];
  deliveries: RecipientReceipt[];
  // Highest commit already shown. Following resumes after it.
  watermark: number;
  connectionGeneration: number;
}

export const emptyChat: ChatState = { messages: [], deliveries: [], watermark: 0, connectionGeneration: 0 };

const deliveryKey = (delivery: RecipientReceipt) =>
  `${delivery.messageId}\n${delivery.recipient.companyId}\n${delivery.recipient.roleId}`;

function merge(state: ChatState, messages: readonly Message[], deliveries: readonly RecipientReceipt[]) {
  const byId = new Map(state.messages.map(message => [message.messageId, message]));
  for (const message of messages) byId.set(message.messageId, message);
  const byKey = new Map(state.deliveries.map(delivery => [deliveryKey(delivery), delivery]));
  // A replayed older delivery never replaces a newer one.
  for (const delivery of deliveries) {
    const previous = byKey.get(deliveryKey(delivery));
    if (!previous || delivery.commitSequence >= previous.commitSequence) byKey.set(deliveryKey(delivery), delivery);
  }
  return {
    messages: [...byId.values()].sort((a, b) => a.commitSequence - b.commitSequence),
    deliveries: [...byKey.values()],
  };
}

// A snapshot page only adds or updates items. Pages from an older connection generation are ignored.
export function applySnapshot(state: ChatState, snapshot: ConversationSnapshot): ChatState {
  const { position } = snapshot;
  if (position.connectionGeneration < state.connectionGeneration) return state;
  return {
    ...merge(state, snapshot.messages, snapshot.deliveries),
    watermark: Math.max(state.watermark, position.watermark),
    connectionGeneration: position.connectionGeneration,
  };
}

export function applyUpdate(state: ChatState, update: ConversationUpdate): ChatState {
  return {
    ...state,
    ...merge(state, update.messages, update.deliveries),
    watermark: Math.max(state.watermark, update.commitSequence),
  };
}

// One read pass over all pages. Following resumes after the lowest page watermark.
export interface ReadPass {
  state: ChatState;
  after: number;
}

export const startPass = (state: ChatState): ReadPass => ({ state, after: Number.POSITIVE_INFINITY });

// A page from an older connection generation abandons the pass.
export function takePage(pass: ReadPass, snapshot: ConversationSnapshot): ReadPass | undefined {
  if (snapshot.position.connectionGeneration < pass.state.connectionGeneration) return undefined;
  return { state: applySnapshot(pass.state, snapshot), after: Math.min(pass.after, snapshot.position.watermark) };
}

// The role's mailbox, plus the owner's conversation with the role for replies addressed only to the owner.
const chatViews: readonly MailView[] = ['mailbox', 'owner'];

export interface DraftIds {
  body: string;
  commandId: string;
  messageId: string;
  // Source id of the role's action this draft corrects.
  correctionOf?: string;
}

// New text gets new ids. Unchanged text keeps them, so a resend repeats the same command.
export const draftFor = (body: string, correctionOf?: string): DraftIds =>
  ({ body, commandId: crypto.randomUUID(), messageId: crypto.randomUUID(), ...(correctionOf === undefined ? {} : { correctionOf }) });

export const editDraft = (draft: DraftIds, body: string): DraftIds =>
  body === draft.body ? draft : draftFor(body, draft.correctionOf);

// Another correction target is another command: the text stays, the ids are new.
export const correctDraft = (draft: DraftIds, correctionOf?: string): DraftIds =>
  correctionOf === draft.correctionOf ? draft : draftFor(draft.body, correctionOf);

// The role's action a send corrects: its source id, shown by its original reference and round.
export interface CorrectionTarget {
  sourceId: string;
  originalRef: string;
  round: { roundId: string };
}

// The send for a draft: to the chat's role, and a correction when the draft names an action.
export const outgoing = (draft: DraftIds, recipient: RoleAddress): Draft => ({
  commandId: draft.commandId, messageId: draft.messageId, body: draft.body, recipient,
  ...(draft.correctionOf === undefined ? {} : { correctionOf: draft.correctionOf }),
});

// Only a committed receipt clears the box, and only while it still holds the draft that was sent.
export const settleDraft = (current: DraftIds, sent: DraftIds, receipt: Receipt<SentMessage>): DraftIds =>
  !('error' in receipt) && current.commandId === sent.commandId ? draftFor('') : current;

const authorName = (roles: readonly RoleSummary[], author: MessageAuthor, locale: Locale) =>
  author.kind === 'owner' ? (locale === 'zh' ? '老板' : 'Owner') : roleName(roles, { roleId: author.subjectId });

const words = {
  zh: {
    toOwner: '只回复老板', messageId: '消息号', send: '发送', sending: '正在发送…', reload: '重新读取', placeholder: '写给', ended: '已停止接收新消息',
    correcting: '纠正动作', round: '原轮', cancelCorrecting: '取消纠正',
  },
  en: {
    toOwner: 'To the owner only', messageId: 'Message', send: 'Send', sending: 'Sending…', reload: 'Read again', placeholder: 'Write to', ended: 'No longer receiving new messages.',
    correcting: 'Correcting action', round: 'round', cancelCorrecting: 'Cancel correction',
  },
};

export interface ChatBodyProps {
  role: RoleSummary;
  roles: readonly RoleSummary[];
  chat: ChatState;
  draft: string;
  sending: boolean;
  lastReceipt?: Receipt<SentMessage> | undefined;
  readError?: CommandError | undefined;
  // The stream closed without an error. Reading again resumes from the watermark.
  streamEnded: boolean;
  // The role's action the next send corrects.
  correcting?: CorrectionTarget | undefined;
  onCancelCorrecting?(): void;
  locale: Locale;
  onDraft(text: string): void;
  onSend(): void;
  onReload(): void;
}

export function ReceiptLine({ receipt, roles, locale }: {
  receipt: Receipt<SentMessage>; roles: readonly RoleSummary[]; locale: Locale;
}) {
  if ('error' in receipt) {
    return <p role="alert">{receiptLabel(receipt.status, locale)} · {errorMessage(receipt.error, locale)}</p>;
  }
  return (
    <p role="status">
      {receiptLabel(receipt.status, locale)} · {words[locale].messageId} {receipt.result.messageId}
      {receipt.result.deliveries.map(delivery => (
        <span key={deliveryKey(delivery)}> · {roleName(roles, delivery.recipient)}：{deliveryLabel(delivery.status, locale)}</span>
      ))}
    </p>
  );
}

export function ChatBody(props: ChatBodyProps) {
  const { role, roles, chat, locale } = props;
  const text = words[locale];
  return (
    <section aria-label={role.displayName}>
      <h2>{role.displayName}</h2>
      <ol>
        {chat.messages.map(message => (
          <li key={message.messageId}>
            <strong>{authorName(roles, message.sender, locale)}</strong>
            <p style={{ whiteSpace: 'pre-wrap' }}>{message.body}</p>
            <small>
              {text.messageId} {message.messageId}
              {message.recipients.length === 0 && <span> · {text.toOwner}</span>}
              {chat.deliveries.filter(delivery => delivery.messageId === message.messageId).map(delivery => (
                <span key={deliveryKey(delivery)}> · {roleName(roles, delivery.recipient)}：{deliveryLabel(delivery.status, locale)}</span>
              ))}
            </small>
          </li>
        ))}
      </ol>
      {(props.readError || props.streamEnded) && (
        <p role="alert">
          {props.readError ? errorMessage(props.readError, locale) : text.ended}{' '}
          <button type="button" onClick={props.onReload}>{text.reload}</button>
        </p>
      )}
      {props.lastReceipt && <ReceiptLine receipt={props.lastReceipt} roles={roles} locale={locale} />}
      <form onSubmit={event => { event.preventDefault(); props.onSend(); }}>
        {props.correcting && (
          <p>
            {text.correcting} {props.correcting.originalRef} · {text.round} {props.correcting.round.roundId}{' '}
            <button type="button" onClick={props.onCancelCorrecting}>{text.cancelCorrecting}</button>
          </p>
        )}
        <textarea
          value={props.draft}
          placeholder={`${text.placeholder} ${role.displayName}`}
          onChange={event => props.onDraft(event.target.value)}
          rows={4}
        />
        <button type="submit" disabled={props.sending || props.draft.trim() === ''}>
          {props.sending ? text.sending : text.send}
        </button>
      </form>
    </section>
  );
}

// correcting is the role's action the next send corrects. onCorrecting clears it once that send commits,
// or when the owner cancels.
export function Chat<T extends CorrectionTarget>({ api, role, roles, locale, correcting, onCorrecting }: {
  api: MailApi; role: RoleSummary; roles: readonly RoleSummary[]; locale: Locale;
  correcting?: T | undefined; onCorrecting?: Dispatch<SetStateAction<T | undefined>>;
}) {
  const { companyId, deviceId, instanceId, roleId } = role.address;
  const [chat, setChat] = useState(emptyChat);
  const [draft, setDraft] = useState(() => draftFor(''));
  const [sending, setSending] = useState(false);
  const [lastReceipt, setLastReceipt] = useState<Receipt<SentMessage>>();
  const [readError, setReadError] = useState<CommandError>();
  const [streamEnded, setStreamEnded] = useState(false);
  const latest = useRef(emptyChat);
  const open = useRef<() => void>(() => {});

  useEffect(() => {
    const address: RoleAddress = { companyId, deviceId, instanceId, roleId };
    // Each read pass gets a number. Results of a superseded pass are dropped.
    let run = 0;
    let stop = () => {};
    const show = (next: ChatState) => {
      latest.current = next;
      setChat(next);
    };
    show(emptyChat);
    setDraft(draftFor(''));
    setLastReceipt(undefined);

    open.current = async () => {
      stop();
      stop = () => {};
      const current = ++run;
      setReadError(undefined);
      setStreamEnded(false);
      // Each view is read in full, then followed from its own lowest page watermark.
      let state = latest.current;
      const resume: [MailView, number][] = [];
      for (const view of chatViews) {
        let pass = startPass(state);
        let cursor: string | undefined;
        do {
          const page = await api.read(address, view, cursor);
          if (current !== run) return;
          if (!page.ok) {
            setReadError(page.error);
            return;
          }
          const next = takePage(pass, page.value);
          if (!next) {
            setStreamEnded(true);
            return;
          }
          pass = next;
          cursor = page.value.position.nextCursor;
        } while (cursor !== undefined);
        state = pass.state;
        resume.push([view, pass.after]);
      }
      show(state);
      const stops = resume.map(([view, after]) => api.follow(
        address, view, after,
        update => {
          if (current === run) show(applyUpdate(latest.current, update));
        },
        error => {
          if (current !== run) return;
          if (error) setReadError(error);
          else setStreamEnded(true);
        },
      ));
      stop = () => stops.forEach(stopView => stopView());
    };
    void open.current();
    return () => {
      run += 1;
      stop();
    };
  }, [api, companyId, deviceId, instanceId, roleId]);

  const correctionOf = correcting?.sourceId;
  useEffect(() => setDraft(current => correctDraft(current, correctionOf)), [api, companyId, deviceId, instanceId, roleId, correctionOf]);

  async function send() {
    if (sending || draft.body.trim() === '') return;
    const sent = draft;
    setSending(true);
    try {
      const receipt = await api.send(outgoing(sent, role.address));
      setLastReceipt(receipt);
      setDraft(current => settleDraft(current, sent, receipt));
      if (sent.correctionOf !== undefined && !('error' in receipt)) {
        onCorrecting?.(current => current?.sourceId === sent.correctionOf ? undefined : current);
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <ChatBody
      role={role} roles={roles} chat={chat} draft={draft.body} sending={sending}
      lastReceipt={lastReceipt} readError={readError} streamEnded={streamEnded} locale={locale}
      correcting={correcting} onCancelCorrecting={() => onCorrecting?.(undefined)}
      onDraft={body => setDraft(current => editDraft(current, body))}
      onSend={() => void send()}
      onReload={() => void open.current()}
    />
  );
}
