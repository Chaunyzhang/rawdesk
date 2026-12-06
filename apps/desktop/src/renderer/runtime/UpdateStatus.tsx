import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Receipt, RoleAddress, SentMessage } from '@rawdesk/contracts/base';
import type { BuildRef, UpdateLookup, UpdateStatus as Status, WriterIdentity } from '@rawdesk/contracts/update';
import type { DeskResume, RuntimeView, SavedDesk } from '../../main/runtime-route.js';
import { emptyChat, type ChatState, type DraftIds } from '../ChatBody.js';
import { errorMessage, type Locale } from '../errors.js';
import { Rollback, sameWriter } from './Rollback.js';

// Implemented by the preload over the runtime channels of main/runtime-route.ts.
export interface RuntimeApi {
  status(): Promise<RuntimeView>;
  rollback(commandId: string, params: UpdateLookup): Promise<Receipt<Status>>;
  // The desk tells the main process what to reopen after a switch.
  remember(desk: DeskResume): Promise<void>;
  // Read once by the desktop the supervisor started.
  resume(): Promise<SavedDesk | undefined>;
}

const stageText: Record<Status['stage'], Record<Locale, string>> = {
  idle: { zh: '没有进行中的更新', en: 'No update in progress' },
  building: { zh: '正在构建候选版本', en: 'Building the candidate' },
  staged: { zh: '候选版本已暂存', en: 'Candidate staged' },
  prepared: { zh: '候选版本已预检', en: 'Candidate prepared' },
  handedOff: { zh: '已交锁，等守护选择', en: 'Writer handed off, waiting for selection' },
  selected: { zh: '守护已选，等公司库激活', en: 'Selected, waiting for activation' },
  activated: { zh: '已激活', en: 'Activated' },
  observing: { zh: '已激活，观察中', en: 'Activated, observing' },
  healthy: { zh: '已激活，运行正常', en: 'Activated and healthy' },
  failed: { zh: '切换失败', en: 'Switch failed' },
  rolledBack: { zh: '已退回', en: 'Rolled back' },
};

const words = {
  zh: {
    title: '版本', stage: '状态', update: '更新号', desktop: '本桌面实载构建', devDesktop: '不在本实例的版本目录里运行',
    running: '后台实际运行构建', engineOffline: '后台引擎没有回报', candidate: '候选构建', selected: '守护已选构建',
    previous: '上一健康构建', activation: '公司库激活', notActivated: '还没有激活', epoch: '写代次', commit: '提交序号',
    mismatch: '守护选择和公司库激活不是同一构建或同一写代次，等核对后再切换', reason: '失败原因', crash: '崩溃记录',
    loading: '正在读取…', retry: '重新读取',
  },
  en: {
    title: 'Version', stage: 'State', update: 'Update', desktop: 'Build this desktop runs', devDesktop: 'Not running from this instance\'s versions',
    running: 'Build the service runs', engineOffline: 'The engine did not report', candidate: 'Candidate build', selected: 'Selected build',
    previous: 'Previous healthy build', activation: 'Company database activation', notActivated: 'Not activated yet', epoch: 'Writer epoch', commit: 'Commit',
    mismatch: 'The selection and the activation differ in build or writer epoch. Switching waits until they are reconciled.', reason: 'Failure reason', crash: 'Crash record',
    loading: 'Loading…', retry: 'Read again',
  },
};

const buildText = (build: BuildRef) => `${build.buildId}-${build.artifactDigest}`;
const writerText = (writer: WriterIdentity, locale: Locale) =>
  `${buildText(writer.build)} · ${words[locale].epoch} ${writer.writerEpoch}`;

// One status as the supervisor reported it. Selection and activation are shown separately.
export function UpdateStatusBody({ view, locale, action }: {
  view: RuntimeView; locale: Locale; action?: ReactNode;
}) {
  const text = words[locale];
  const status = view.status.ok ? view.status.value : undefined;
  const { selection, activation } = status ?? {};
  const differs = selection && activation
    && (selection.updateId !== activation.updateId || !sameWriter(selection.writer, activation.writer));
  const reason = status?.reason ?? status?.observation?.reason;
  return (
    <section aria-label={text.title}>
      <h2>{text.title}</h2>
      <dl>
        <dt>{text.desktop}</dt><dd>{view.desktopBuild ?? text.devDesktop}</dd>
        {status && (
          <>
            <dt>{text.running}</dt><dd>{status.running?.buildId ?? text.engineOffline}</dd>
            <dt>{text.stage}</dt><dd data-stage={status.stage}>{stageText[status.stage][locale]}</dd>
            {status.updateId && <><dt>{text.update}</dt><dd>{status.updateId}</dd></>}
            {status.candidate && <><dt>{text.candidate}</dt><dd>{buildText(status.candidate)}</dd></>}
            {selection && (
              <>
                <dt>{text.selected}</dt><dd>{writerText(selection.writer, locale)}</dd>
                <dt>{text.previous}</dt><dd>{buildText(selection.previousHealthyBuild)}</dd>
              </>
            )}
            <dt>{text.activation}</dt>
            <dd data-activated={activation ? 'true' : 'false'}>
              {activation ? `${writerText(activation.writer, locale)} · ${text.commit} ${activation.commitSequence}` : text.notActivated}
            </dd>
            {reason && <><dt>{text.reason}</dt><dd>{reason}</dd></>}
            {status.observation?.crashRef && <><dt>{text.crash}</dt><dd>{status.observation.crashRef}</dd></>}
          </>
        )}
      </dl>
      {differs && <p role="alert">{text.mismatch}</p>}
      {!view.status.ok && <p role="alert">{errorMessage(view.status.error, locale)}</p>}
      {action}
    </section>
  );
}

export function UpdateStatus({ api, locale, pending, onPending }: {
  api: RuntimeApi; locale: Locale; pending?: DeskResume['rollback']; onPending?: ((pending: DeskResume['rollback']) => void) | undefined;
}) {
  const [view, setView] = useState<RuntimeView>();
  // Each read or applied rollback takes a number. An older read that answers later is dropped.
  const run = useRef(0);
  const load = useCallback(() => {
    const current = ++run.current;
    void api.status().then(next => {
      if (current === run.current) setView(next);
    });
  }, [api]);
  useEffect(load, [load]);
  const text = words[locale];
  if (!view) return <p>{text.loading}</p>;
  const status = view.status.ok ? view.status.value : undefined;
  return (
    <UpdateStatusBody
      view={view} locale={locale}
      action={(
        <>
          {status && (
            <Rollback api={api} status={status} locale={locale} pending={pending} onPending={onPending} onApplied={next => {
              run.current += 1;
              setView(current => ({ ...current ?? view, status: { ok: true, value: next } }));
            }} />
          )}
          <button type="button" onClick={load}>{text.retry}</button>
        </>
      )}
    />
  );
}

// What the desk reports through RuntimeApi.remember while a chat is open.
export const chatResume = (
  role: RoleAddress, chat: ChatState, draft: DraftIds, lastReceipt?: Receipt<SentMessage>,
): NonNullable<DeskResume['chat']> =>
  ({ role, watermark: chat.watermark, draft, ...(lastReceipt ? { lastReceipt } : {}) });

const sameRole = (a: RoleAddress, b: RoleAddress) =>
  a.companyId === b.companyId && a.deviceId === b.deviceId && a.instanceId === b.instanceId && a.roleId === b.roleId;

// Reopening the saved role starts from its watermark and keeps the draft's command and message ids.
export function resumedChat(saved: SavedDesk | undefined, role: RoleAddress) {
  const chat = saved?.desk.chat;
  if (!chat || !sameRole(chat.role, role)) return undefined;
  const state: ChatState = { ...emptyChat, watermark: chat.watermark };
  return { chat: state, draft: chat.draft, lastReceipt: chat.lastReceipt };
}
