import { useCallback, useEffect, useRef, useState } from 'react';
import type { CommandError, CompanyAddress, RoleSummary } from '@rawdesk/contracts/base';
import type { AssignmentView, WorkerView, Worktree } from '@rawdesk/contracts/work';
import { errorMessage, type Locale } from '../errors.js';
import { DeliverForm, DeliveryRow } from './Delivery.js';
import {
  ActionReceipt, loadWorkers, namer, runningLabel, useWorkCommands, type Namer, type WorkAction, type WorkApi, type WorkLink,
} from './Workers.js';

const words = {
  zh: {
    assignment: '派单', origin: '原派单信', openOrigin: '打开原聊天', offeredTo: '指定给', claim: '领取', claimedBy: '领取者',
    claimVersion: '领取版本', unclaimed: '还没有人领取', claimAs: '由它领取', openChat: '打开聊天', worktrees: '工作树',
    base: '基准', active: '在用', released: '已释放', release: '释放', deliveries: '交货', noDeliveries: '还没有交货',
    checkout: '检出位置', baseRevision: '基准版本', branch: '分支', create: '建工作树', record: '原记录号',
    loading: '正在读取…', reload: '重新读取',
  },
  en: {
    assignment: 'Assignment', origin: 'Original dispatch', openOrigin: 'Open original chat', offeredTo: 'Offered to', claim: 'Claim',
    claimedBy: 'Claimed by', claimVersion: 'claim version', unclaimed: 'Not claimed yet', claimAs: 'Claim as this worker',
    openChat: 'Open chat', worktrees: 'Worktrees', base: 'base', active: 'active', released: 'released', release: 'Release',
    deliveries: 'Deliveries', noDeliveries: 'No deliveries yet', checkout: 'Checkout path', baseRevision: 'Base revision',
    branch: 'Branch', create: 'Create worktree', record: 'Original record', loading: 'Loading…', reload: 'Read again',
  },
};

// The claim is conditional on the assignment version the owner read.
export const claimAction = (view: AssignmentView, worker: WorkerView): WorkAction => ({
  method: 'assignments.claim', target: worker.worker.role, params: { assignmentId: view.assignment.assignmentId },
  expectedVersion: view.version,
});

export const releaseAction = (worktree: Worktree): WorkAction => ({
  method: 'workspaces.releaseWorktree', target: worktree.worker, params: { worktreeId: worktree.worktreeId },
  expectedVersion: worktree.version,
});

// The new checkout lives under the assignment's workspace root on the same holder.
export function createWorktreeAction(view: AssignmentView, checkoutPath: string, baseRevision: string, branch: string): WorkAction | undefined {
  const { assignment, claim } = view;
  if (!claim) return undefined;
  return {
    method: 'workspaces.createWorktree',
    target: claim.claimant.role,
    params: {
      assignmentId: assignment.assignmentId,
      repository: assignment.workspace,
      checkout: { ownerDeviceId: assignment.workspace.ownerDeviceId, rootId: assignment.workspace.rootId, relativePath: checkoutPath },
      baseRevision,
      ...(branch ? { branch } : {}),
    },
  };
}

export function AssignmentBody({ view, workers, name, locale, busy = false, onOpen, onRun }: {
  view: AssignmentView; workers: readonly WorkerView[]; name: Namer; locale: Locale; busy?: boolean;
  onOpen(link: WorkLink): void; onRun(action: WorkAction): void;
}) {
  const text = words[locale];
  const { assignment, claim } = view;
  const { origin } = assignment;
  const claimant = claim && workers.find(worker => worker.worker.role.roleId === claim.claimant.role.roleId);
  const candidates = claim ? [] : workers.filter(worker => !worker.worker.archived
    && (!assignment.offeredTo || worker.worker.role.roleId === assignment.offeredTo.roleId));
  return (
    <>
      <h2>{text.assignment} {assignment.assignmentId}</h2>
      <p>
        {text.origin}：{name(origin.role)} · {origin.conversationId} · {origin.messageId}
        {view.recordId && ` · ${text.record} ${view.recordId}`}{' '}
        <button
          type="button"
          onClick={() => onOpen({
            kind: 'chat', role: origin.role, displayName: name(origin.role),
            conversationId: origin.conversationId, messageId: origin.messageId,
          })}
        >
          {text.openOrigin}
        </button>
      </p>
      {assignment.offeredTo && <p>{text.offeredTo} {name(assignment.offeredTo)}</p>}
      {claim ? (
        <p>
          {text.claimedBy} {name(claim.claimant.role)} · {text.claimVersion} {claim.claimVersion}
          {claimant && ` · ${runningLabel(claimant.occupancy, locale, claimant.worker.archived)}`}{' '}
          <button
            type="button"
            onClick={() => onOpen({
              kind: 'chat', role: claim.claimant.role, displayName: name(claim.claimant.role),
              ...(claimant ? { conversationId: claimant.conversationId } : {}),
            })}
          >
            {text.openChat}
          </button>
        </p>
      ) : (
        <ul aria-label={text.unclaimed}>
          {candidates.map(worker => (
            <li key={worker.worker.role.roleId}>
              {name(worker.worker.role)}{' '}
              <button type="button" disabled={busy} onClick={() => onRun(claimAction(view, worker))}>{text.claimAs}</button>
            </li>
          ))}
        </ul>
      )}
      <h3>{text.worktrees}</h3>
      <ul>
        {view.worktrees.map(worktree => (
          <li key={worktree.worktreeId}>
            {worktree.checkout.workspace.relativePath} · {text.base} {worktree.baseCommit} · {name(worktree.worker)} ·{' '}
            {worktree.state === 'active' ? text.active : text.released}
            {worktree.state === 'active' && (
              <> <button type="button" disabled={busy} onClick={() => onRun(releaseAction(worktree))}>{text.release}</button></>
            )}
          </li>
        ))}
      </ul>
      <h3>{text.deliveries}</h3>
      {view.deliveries.length === 0 ? <p>{text.noDeliveries}</p> : (
        <ul>
          {view.deliveries.map(delivery => (
            <DeliveryRow key={delivery.delivery.deliveryId} view={delivery} name={name} locale={locale} onOpen={onOpen} />
          ))}
        </ul>
      )}
    </>
  );
}

function WorktreeForm({ view, locale, busy, onRun }: {
  view: AssignmentView; locale: Locale; busy: boolean; onRun(action: WorkAction): void;
}) {
  const text = words[locale];
  const [checkout, setCheckout] = useState('');
  const [baseRevision, setBaseRevision] = useState('');
  const [branch, setBranch] = useState('');
  const action = checkout.trim() && baseRevision.trim()
    ? createWorktreeAction(view, checkout.trim(), baseRevision.trim(), branch.trim()) : undefined;
  return (
    <form onSubmit={event => { event.preventDefault(); if (action) onRun(action); }}>
      <label>{text.checkout} <input value={checkout} onChange={event => setCheckout(event.target.value)} /></label>
      <label>{text.baseRevision} <input value={baseRevision} onChange={event => setBaseRevision(event.target.value)} /></label>
      <label>{text.branch} <input value={branch} onChange={event => setBranch(event.target.value)} /></label>
      <button type="submit" disabled={busy || !action}>{text.create}</button>
    </form>
  );
}

// The original assignment: reads the record by id, so deliveries stay reachable after the worker is closed.
export function Assignment({ api, company, assignmentId, roles, locale, onOpen }: {
  api: WorkApi; company: CompanyAddress; assignmentId: string; roles: readonly RoleSummary[]; locale: Locale;
  onOpen(link: WorkLink): void;
}) {
  const text = words[locale];
  const [view, setView] = useState<AssignmentView>();
  const [workers, setWorkers] = useState<WorkerView[]>([]);
  const [error, setError] = useState<CommandError>();
  const run = useRef(0);

  const load = useCallback(async () => {
    const current = ++run.current;
    const [read, listed] = await Promise.all([
      api.query({ method: 'assignments.read', target: company, params: { assignmentId } }),
      loadWorkers(api, company),
    ]);
    if (current !== run.current) return;
    if (read.ok) setView(read.value);
    if (listed.ok) setWorkers(listed.value);
    setError(!read.ok ? read.error : !listed.ok ? listed.error : undefined);
  }, [api, company, assignmentId]);

  const commands = useWorkCommands(api, () => void load());
  const { clear } = commands;

  // Another assignment starts empty: no old view, error or receipt.
  useEffect(() => {
    setView(undefined);
    setError(undefined);
    clear();
    void load();
    return () => { run.current += 1; };
  }, [load, clear]);
  const runAction = (action: WorkAction) => void commands.run(action);
  const name = namer(roles, workers);
  // Without a claim, any open worker or roster role can be chosen to deliver.
  const senders = [
    ...workers.filter(worker => !worker.worker.archived).map(worker => worker.worker.role),
    ...roles.map(role => role.address),
  ];

  return (
    <section aria-label={`${text.assignment} ${assignmentId}`}>
      {error && <p role="alert">{errorMessage(error, locale)}</p>}
      {view ? (
        <>
          <AssignmentBody
            view={view} workers={workers} name={name} locale={locale} busy={commands.busy}
            onOpen={onOpen} onRun={runAction}
          />
          {view.claim && <WorktreeForm view={view} locale={locale} busy={commands.busy} onRun={runAction} />}
          {/* Delivery does not wait for a claim; the owner can deliver directly. */}
          <DeliverForm
            key={view.claim?.commandId ?? 'unclaimed'} view={view} senders={senders} name={name} locale={locale}
            busy={commands.busy} onRun={commands.run}
          />
        </>
      ) : !error && <p>{text.loading}</p>}
      <button type="button" onClick={() => void load()}>{text.reload}</button>
      {commands.receipt && <ActionReceipt receipt={commands.receipt} locale={locale} />}
    </section>
  );
}
