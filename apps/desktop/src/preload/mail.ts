import { contextBridge, ipcRenderer, type IpcRenderer, type IpcRendererEvent } from 'electron';
import type {
  ActivityUpdate, WorldAddress,
  BlindReplyView, CommandError, ConversationEntry, ConversationSnapshot, ConversationUpdate, CreatedOrganization,
  FactPosition, Message, MessageAttachment, Receipt, RecipientReceipt, RoleAddress, RoundReply, SentMessage, SnapshotPosition, SpeechDraft,
} from '@rawdesk/contracts/base';

// The only channels between the renderer and the main process for mail. Each maps to one fixed operation.
export const mailChannels = {
  current: 'mail:current',
  chooseWorkspace: 'mail:choose-workspace',
  send: 'mail:send',
  read: 'mail:read',
  follow: 'mail:follow',
  unfollow: 'mail:unfollow',
  watchWorld: 'mail:watch-world',
  update: 'mail:update',
  end: 'mail:end',
} as const;

export const mailGlobal = 'rawdeskMail';

// 'mailbox' is the role's whole mailbox. 'owner' is the owner's conversation with the role, including its replies.
export type MailView = 'mailbox' | 'owner';

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: CommandError };

// The engine returns a conversation as one ordered list of entries (letters with their receipts, round
// replies, blind replies, owner items). The desk splits them by kind while keeping round replies,
// processed message ids, and each entry's createdPosition so processed letters and replies stay visible
// in the exact order returned by the engine even after live delivery rows are cleared.
export interface MailEntries {
  messages: Message[];
  deliveries: RecipientReceipt[];
  roundReplies?: RoundReply[];
  processed?: string[];
  messagePositions?: Record<string, FactPosition>;
  replyPositions?: Record<string, FactPosition>;
  blindReplies?: BlindReplyView[];
  itemIds?: string[];
  // The text the role is still speaking in its current round (owner conversation, round activity included).
  speechDraft?: SpeechDraft;
}

export interface MailSnapshot extends MailEntries {
  position: SnapshotPosition;
}

export interface MailUpdate extends MailEntries {
  // Highest commit this update covers. Following resumes after it.
  commitSequence: number;
  // The previously shown draft is gone (the round ended or the subscription resumed).
  draftCleared?: boolean;
  // Some round of this role changed (a new activity item, a state change). An update that carries only
  // a draft has neither entries nor round changes, so the desk can show it without reading again.
  roundsChanged?: boolean;
}

function splitEntries(entries: readonly ConversationEntry[], speechDraft: SpeechDraft | undefined): MailEntries {
  const split = {
    messages: [] as Message[],
    deliveries: [] as RecipientReceipt[],
    roundReplies: [] as RoundReply[],
    processed: [] as string[],
    messagePositions: {} as Record<string, FactPosition>,
    replyPositions: {} as Record<string, FactPosition>,
    blindReplies: [] as BlindReplyView[],
    itemIds: [] as string[],
  };
  for (const entry of entries) {
    if (entry.kind === 'message') {
      const message = entry.value as Message;
      split.messages.push(message);
      split.messagePositions[message.messageId] = entry.createdPosition;
      if (entry.mailState === 'processed') split.processed.push(message.messageId);
      for (const { messageId, recipient, memberVersion, status, commitSequence } of entry.deliveries ?? []) {
        split.deliveries.push({ messageId, recipient, memberVersion, status, commitSequence });
      }
    } else if (entry.kind === 'roundReply') {
      const reply = entry.value as unknown as RoundReply;
      split.roundReplies.push(reply);
      split.replyPositions[reply.sourceId] = entry.createdPosition;
    } else if (entry.kind === 'blindReply') split.blindReplies.push(entry.value as unknown as BlindReplyView);
    else if (entry.kind === 'ownerItem' && entry.key.itemId !== undefined) split.itemIds.push(entry.key.itemId);
  }
  return speechDraft ? { ...split, speechDraft } : split;
}

export const mailSnapshot = (snapshot: ConversationSnapshot): MailSnapshot =>
  ({ ...splitEntries(snapshot.entries, snapshot.speechDraft), position: snapshot.position });

// Something was committed in the world: how many events and through which commit. The page reads again.
export interface WorldChange {
  events: number;
  commitSequence: number;
}

export const worldChange = (update: ActivityUpdate): WorldChange => ({ events: update.events.length, commitSequence: update.through.commitSequence });

export const mailUpdate = (update: ConversationUpdate): MailUpdate => ({
  ...splitEntries(update.entries, update.speechDraft),
  commitSequence: update.through.commitSequence,
  ...(update.draftCleared ? { draftCleared: true } : {}),
  ...(update.roundChanges?.length ? { roundsChanged: true } : {}),
});

export interface DeskState {
  instanceId: string;
  company?: CreatedOrganization;
  // Local path of the company's workspace root, shown only on its holding device.
  workspacePath?: string;
}

// The client keeps the same ids while the text is unchanged, so resending repeats the same command.
export interface Draft {
  commandId: string;
  messageId: string;
  body: string;
  recipient: RoleAddress;
  // Source id of the recipient's action this message corrects (causeKind 'correction').
  correctionOf?: string;
  // Files already uploaded with artifacts.upload (see preload/files.ts).
  attachments?: MessageAttachment[];
}

export type WorldAction = 'retry' | 'start';
export type WorldOutcome = { ok: true; value: DeskState } | {
  ok: false; error: CommandError; failure?: 'timeout' | 'launch'; canStart?: boolean;
};

export interface MailApi {
  current(action?: WorldAction): Promise<WorldOutcome>;
  // Resolves to the unchanged state when the owner cancels the folder picker.
  chooseWorkspace(): Promise<Outcome<DeskState>>;
  send(draft: Draft): Promise<Receipt<SentMessage>>;
  read(role: RoleAddress, view: MailView, cursor?: string): Promise<Outcome<MailSnapshot>>;
  // Delivers commits after the given watermark until the stream ends. The returned function stops it.
  follow(
    role: RoleAddress,
    view: MailView,
    afterSequence: number,
    onUpdate: (update: MailUpdate) => void,
    onEnd: (error?: CommandError) => void,
  ): () => void;
  // Calls onChange each time something is committed in the world after the given watermark. The returned function stops it.
  watchWorld(world: WorldAddress, afterSequence: number, onChange: (change: WorldChange) => void, onEnd: (error?: CommandError) => void): () => void;
}

declare global {
  interface Window {
    [mailGlobal]: MailApi;
  }
}

type Ipc = Pick<IpcRenderer, 'invoke' | 'on' | 'removeListener'>;

// Starts one stream on the given channel and routes mail:update / mail:end with its id to the callbacks.
function listen<T>(ipc: Ipc, channel: string, args: unknown[], onUpdate: (value: T) => void, onEnd: (error?: CommandError) => void): () => void {
  const id = crypto.randomUUID();
  let ended = false;
  const update = (_: IpcRendererEvent, from: string, value: T) => {
    if (from === id) onUpdate(value);
  };
  const end = (_: IpcRendererEvent, from: string, error?: CommandError) => {
    if (from !== id) return;
    ended = true;
    detach();
    onEnd(error);
  };
  const detach = () => {
    ipc.removeListener(mailChannels.update, update);
    ipc.removeListener(mailChannels.end, end);
  };
  ipc.on(mailChannels.update, update);
  ipc.on(mailChannels.end, end);
  // A rejected call ends the stream like a closed one.
  ipc.invoke(channel, id, ...args).catch(() => {
    if (ended) return;
    ended = true;
    detach();
    onEnd();
  });
  return () => {
    if (ended) return;
    ended = true;
    detach();
    ipc.invoke(mailChannels.unfollow, id).catch(() => {});
  };
}

export function createMailApi(ipc: Ipc): MailApi {
  return {
    current: action => ipc.invoke(mailChannels.current, action),
    chooseWorkspace: () => ipc.invoke(mailChannels.chooseWorkspace),
    send: draft => ipc.invoke(mailChannels.send, draft),
    read: (role, view, cursor) => ipc.invoke(mailChannels.read, role, view, cursor),
    follow: (role, view, afterSequence, onUpdate, onEnd) => listen(ipc, mailChannels.follow, [role, view, afterSequence], onUpdate, onEnd),
    watchWorld: (world, afterSequence, onChange, onEnd) => listen(ipc, mailChannels.watchWorld, [world, afterSequence], onChange, onEnd),
  };
}

export function exposeMailApi(): void {
  contextBridge.exposeInMainWorld(mailGlobal, createMailApi(ipcRenderer));
}
