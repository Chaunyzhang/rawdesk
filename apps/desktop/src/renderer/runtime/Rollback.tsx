import { useEffect, useRef, useState } from 'react';
import type { Receipt } from '@rawdesk/contracts/base';
import type { BuildRef, UpdateLookup, UpdateStatus, WriterIdentity } from '@rawdesk/contracts/update';
import { errorMessage, receiptLabel, type Locale } from '../errors.js';
import type { DeskResume } from '../../main/runtime-route.js';
import type { RuntimeApi } from './UpdateStatus.js';

type Pending = NonNullable<DeskResume['rollback']>;

const words = {
  zh: {
    to: (build: string) => `退回到上一健康构建 ${build}`, sending: '正在请求守护退回…',
    none: '这次更新还没有守护选择，没有可退回的构建。',
    done: (build: string) => `已退回到上一健康构建 ${build}`,
  },
  en: {
    to: (build: string) => `Roll back to the previous healthy build ${build}`, sending: 'Asking the supervisor to roll back…',
    none: 'The supervisor has not selected a build for this update, so there is nothing to roll back to.',
    done: (build: string) => `Rolled back to the previous healthy build ${build}`,
  },
};

const sameBuild = (a: BuildRef, b: BuildRef) => a.buildId === b.buildId && a.artifactDigest === b.artifactDigest;

// Same check as main/runtime-route.ts, whose Node and Electron imports the renderer cannot load.
export const sameWriter = (a: WriterIdentity, b: WriterIdentity) =>
  a.company.companyId === b.company.companyId && a.company.deviceId === b.company.deviceId
  && a.company.instanceId === b.company.instanceId && a.engineLaunchId === b.engineLaunchId
  && a.writerEpoch === b.writerEpoch && sameBuild(a.build, b.build);

// The rollback the supervisor would make for this status, or undefined when it has no selection.
// done means the company database already runs the previous healthy build for this update.
export function rollbackFor(status: UpdateStatus): { params: UpdateLookup; build: string; done: boolean } | undefined {
  const { selection, activation } = status;
  if (!selection) return undefined;
  const { buildId, artifactDigest } = selection.previousHealthyBuild;
  const done = status.stage === 'rolledBack' && activation !== undefined && activation.updateId === selection.updateId
    && sameWriter(selection.writer, activation.writer) && sameBuild(selection.writer.build, selection.previousHealthyBuild);
  return { params: { updateId: selection.updateId }, build: `${buildId}-${artifactDigest}`, done };
}

// The same rollback keeps its command id until the supervisor commits a receipt, so a retry repeats the same command.
export function rollbackCommand(pending: Pending | undefined, params: UpdateLookup): Pending {
  return pending && pending.params.updateId === params.updateId ? pending : { commandId: crypto.randomUUID(), params };
}

// pending is an unsettled rollback carried over a switch; onPending reports it for RuntimeApi.remember.
export function Rollback({ api, status, locale, pending, onPending, onApplied }: {
  api: Pick<RuntimeApi, 'rollback'>; status: UpdateStatus; locale: Locale; pending?: Pending | undefined;
  onPending?: ((pending: Pending | undefined) => void) | undefined;
  onApplied(status: UpdateStatus): void;
}) {
  const text = words[locale];
  const unsettled = useRef(pending);
  // The desk may hand over a carried rollback after this button mounted.
  useEffect(() => { unsettled.current = pending; }, [pending]);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<Receipt<UpdateStatus>>();
  const target = rollbackFor(status);
  if (!target) return <p>{text.none}</p>;
  if (target.done) return <p role="status">{text.done(target.build)}</p>;
  const rollback = target;

  async function run() {
    if (busy) return;
    setBusy(true);
    try {
      const command = unsettled.current = rollbackCommand(unsettled.current, rollback.params);
      onPending?.(command);
      const sent = await api.rollback(command.commandId, command.params);
      if (!('error' in sent)) {
        unsettled.current = undefined;
        onPending?.(undefined);
        onApplied(sent.result);
      }
      setReceipt(sent);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <button type="button" disabled={busy} onClick={() => void run()}>{busy ? text.sending : text.to(rollback.build)}</button>
      {receipt && ('error' in receipt
        ? <p role="alert">{receiptLabel(receipt.status, locale)} · {errorMessage(receipt.error, locale)}</p>
        : <p role="status">{receiptLabel(receipt.status, locale)}</p>)}
    </div>
  );
}
