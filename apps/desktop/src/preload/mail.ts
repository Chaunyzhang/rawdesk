import { contextBridge, ipcRenderer, type IpcRenderer, type IpcRendererEvent } from 'electron';
import type {
  CommandError, ConversationSnapshot, ConversationUpdate, CreatedOrganization, Receipt, RoleAddress, SentMessage,
} from '@rawdesk/contracts/base';

// The only channels between the renderer and the main process for mail. Each maps to one fixed operation.
export const mailChannels = {
  current: 'mail:current',
  chooseWorkspace: 'mail:choose-workspace',
  send: 'mail:send',
  read: 'mail:read',
  follow: 'mail:follow',
  unfollow: 'mail:unfollow',
  update: 'mail:update',
  end: 'mail:end',
} as const;

export const mailGlobal = 'rawdeskMail';

// 'mailbox' is the role's whole mailbox. 'owner' is the owner's conversation with the role, including its replies.
export type MailView = 'mailbox' | 'owner';

export type Outcome<T> = { ok: true; value: T } | { ok: false; error: CommandError };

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
}

export interface MailApi {
  current(): Promise<Outcome<DeskState>>;
  // Resolves to the unchanged state when the owner cancels the folder picker.
  chooseWorkspace(): Promise<Outcome<DeskState>>;
  send(draft: Draft): Promise<Receipt<SentMessage>>;
  read(role: RoleAddress, view: MailView, cursor?: string): Promise<Outcome<ConversationSnapshot>>;
  // Delivers commits after the given watermark until the stream ends. The returned function stops it.
  follow(
    role: RoleAddress,
    view: MailView,
    afterSequence: number,
    onUpdate: (update: ConversationUpdate) => void,
    onEnd: (error?: CommandError) => void,
  ): () => void;
}

declare global {
  interface Window {
    [mailGlobal]: MailApi;
  }
}

type Ipc = Pick<IpcRenderer, 'invoke' | 'on' | 'removeListener'>;

export function createMailApi(ipc: Ipc): MailApi {
  return {
    current: () => ipc.invoke(mailChannels.current),
    chooseWorkspace: () => ipc.invoke(mailChannels.chooseWorkspace),
    send: draft => ipc.invoke(mailChannels.send, draft),
    read: (role, view, cursor) => ipc.invoke(mailChannels.read, role, view, cursor),
    follow(role, view, afterSequence, onUpdate, onEnd) {
      const id = crypto.randomUUID();
      let ended = false;
      const update = (_: IpcRendererEvent, from: string, value: ConversationUpdate) => {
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
      ipc.invoke(mailChannels.follow, id, role, view, afterSequence).catch(() => {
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
    },
  };
}

export function exposeMailApi(): void {
  contextBridge.exposeInMainWorld(mailGlobal, createMailApi(ipcRenderer));
}
