import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CommandError, CompanyAddress, Receipt, RoleAddress, RoleSummary,
} from '@rawdesk/contracts/base';
import type { OccupancyStatus, WorkerView } from '@rawdesk/contracts/work';
import type { operations as workOperations, OperationTypes as WorkOperationTypes } from '@rawdesk/contracts/work/operations';
import type { OperationTypes as RoundOperationTypes } from '@rawdesk/contracts/round/operations';
import type { Outcome } from '../../preload/mail.js';
import { errorMessage, receiptLabel, type Locale } from '../errors.js';

// The ordinary public operations this view calls. Role status comes from the round group.
type Ops = WorkOperationTypes & Pick<RoundOperationTypes, 'occupancy.status'>;
type WorkMethod = keyof WorkOperationTypes;
export type WorkCommand = { [M in WorkMethod]: (typeof workOperations)[M]['kind'] extends 'command' ? M : never }[WorkMethod];
export type WorkQuery = Exclude<keyof Ops, WorkCommand>;
// Conditional writes in the work group. Each carries the row version the caller read.
export type ConditionalCommand = 'occupancy.close' | 'occupancy.pause' | 'occupancy.resume'
  | 'assignments.claim' | 'workspaces.releaseWorktree';

export type WorkRequest<M extends keyof Ops> = {
  method: M;
  target: Ops[M]['target'];
  params: Ops[M]['params'];
} & (M extends ConditionalCommand ? { expectedVersion: number } : { expectedVersion?: number });

export type WorkAction = { [M in WorkCommand]: WorkRequest<M> }[WorkCommand];

// Implemented by the preload. Each call maps to one public handler on the local engine.
export interface WorkApi {
  query<M extends WorkQuery>(request: WorkRequest<M>): Promise<Outcome<Ops[M]['result']>>;
  command<M extends WorkCommand>(request: WorkRequest<M> & { commandId: string }): Promise<Receipt<Ops[M]['result']>>;
}

// Where a button leads. A chat link reuses the role chat; an assignment link opens the original dispatch.
export type WorkLink =
  | { kind: 'chat'; role: RoleAddress; displayName: string; conversationId?: string; messageId?: string }
  | { kind: 'assignment'; company: CompanyAddress; assignmentId: string };

export const companyOf = ({ companyId, deviceId, instanceId }: RoleAddress): CompanyAddress =>
  ({ companyId, deviceId, instanceId });

// The same action keeps its command id until a committed receipt, so a retry repeats the same command.
export const actionKey = (action: WorkAction) => JSON.stringify([
  action.method, action.target, action.params, 'expectedVersion' in action ? action.expectedVersion : null,
]);

export function commandIdFor(ids: Map<string, string>, action: WorkAction): string {
  const key = actionKey(action);
  const known = ids.get(key);
  if (known) return known;
  const commandId = crypto.randomUUID();
  ids.set(key, commandId);
  return commandId;
}

export function settleCommand(ids: Map<string, string>, action: WorkAction, receipt: Receipt<Record<string, unknown>>): void {
  if (!('error' in receipt)) ids.delete(actionKey(action));
}

// One command at a time per view. A second call while one is in flight resolves to undefined.
export function useWorkCommands(api: WorkApi, onApplied: () => void) {
  const ids = useRef(new Map<string, string>());
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<Receipt<Record<string, unknown>>>();
  const run = useCallback(async (action: WorkAction) => {
    if (inFlight.current) return undefined;
    inFlight.current = true;
    setBusy(true);
    try {
      const sent = await api.command({ ...action, commandId: commandIdFor(ids.current, action) } as never) as Receipt<Record<string, unknown>>;
      settleCommand(ids.current, action, sent);
      setReceipt(sent);
      if (!('error' in sent)) onApplied();
      return sent;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [api, onApplied]);
  const clear = useCallback(() => setReceipt(undefined), []);
  return { run, busy, receipt, clear };
}

export function ActionReceipt({ receipt, locale }: { receipt: Receipt<Record<string, unknown>>; locale: Locale }) {
  return 'error' in receipt
    ? <p role="alert">{receiptLabel(receipt.status, locale)} · {errorMessage(receipt.error, locale)}</p>
    : <p role="status">{receiptLabel(receipt.status, locale)} · {receipt.commandId}</p>;
}

// Workers with the same display name differ by role id, so the id is always shown.
export type Namer = (role: Pick<RoleAddress, 'roleId'>) => string;

export const namer = (roles: readonly RoleSummary[], workers: readonly WorkerView[]): Namer => role => {
  const worker = workers.find(view => view.worker.role.roleId === role.roleId);
  if (worker) return `${worker.displayName} · ${role.roleId}`;
  return roles.find(summary => summary.address.roleId === role.roleId)?.displayName ?? role.roleId;
};

const stateText = {
  zh: {
    starting: '正在启动', inRound: '正在跑一轮', waitingOwner: '等老板', waitingCondition: '等条件', idle: '空闲',
    released: '已释放', paused: '已暂停', terminated: '已结束', needsReconciliation: '待核对',
  },
  en: {
    starting: 'Starting', inRound: 'In a round', waitingOwner: 'Waiting for the owner', waitingCondition: 'Waiting',
    idle: 'Idle', released: 'Released', paused: 'Paused', terminated: 'Ended', needsReconciliation: 'Needs reconciliation',
  },
} as const;

export const words = {
  zh: {
    roles: '岗位', workers: '临时 Worker', open: '打开聊天', close: '收回', closed: '已收回', noRun: '还没有运行',
    parent: '上级', unread: '状态未读出', spawn: '派出 Worker', name: '名字', preset: '预设岗位', reload: '重新读取', loading: '正在读取…',
    noGeneration: '还没有在岗代次，暂时不能收回',
  },
  en: {
    roles: 'Roles', workers: 'Temporary workers', open: 'Open chat', close: 'Close', closed: 'Closed', noRun: 'Not run yet',
    parent: 'Parent', unread: 'Status unavailable', spawn: 'Spawn worker', name: 'Name', preset: 'Preset role', reload: 'Read again', loading: 'Loading…',
    noGeneration: 'No occupancy generation yet; cannot close.',
  },
};

// The committed state of the current attempt. An archived worker shows as closed.
// No status means it could not be read; a status without an attempt means the role has not run.
export function runningLabel(status: OccupancyStatus | undefined, locale: Locale, archived = false): string {
  if (archived) return words[locale].closed;
  if (!status) return words[locale].unread;
  return status.attempt ? stateText[locale][status.attempt.state] : words[locale].noRun;
}

// An active worker reports its occupancy generation from placement, so it can be closed before its first round.
export const closeAction = (view: WorkerView): WorkAction | undefined => {
  const generation = view.occupancyGeneration ?? view.occupancy.attempt?.binding.round.occupancyGeneration;
  return generation === undefined ? undefined
    : {
      method: 'occupancy.close', target: view.worker.role, params: { occupancyGeneration: generation },
      expectedVersion: view.worker.version,
    };
};

export const spawnAction = (parent: RoleAddress, displayName: string, presetRoleKey: string): WorkAction =>
  ({ method: 'organization.spawnWorker', target: parent, params: { displayName, presetRoleKey } });

const sameRole = (a: RoleAddress, b: RoleAddress) => a.deviceId === b.deviceId && a.instanceId === b.instanceId
  && a.companyId === b.companyId && a.roleId === b.roleId;

export interface RoleRow {
  role: RoleSummary;
  status?: OccupancyStatus | undefined;
}

export function WorkerRows({ roles, workers, locale, onOpen, onRun, busy = false }: {
  roles: readonly RoleRow[]; workers: readonly WorkerView[]; locale: Locale; busy?: boolean;
  onOpen(link: WorkLink): void; onRun(action: WorkAction): void;
}) {
  const text = words[locale];
  const name = namer(roles.map(row => row.role), workers);
  return (
    <>
      <h3>{text.roles}</h3>
      <ul>
        {roles.map(({ role, status }) => (
          <li key={role.address.roleId}>
            {role.displayName} · {runningLabel(status, locale)}{' '}
            <button type="button" onClick={() => onOpen({ kind: 'chat', role: role.address, displayName: role.displayName })}>
              {text.open}
            </button>
          </li>
        ))}
      </ul>
      <h3>{text.workers}</h3>
      <ul>
        {workers.map(view => {
          const close = view.worker.archived ? undefined : closeAction(view);
          return (
            <li key={view.worker.role.roleId}>
              {name(view.worker.role)} · {runningLabel(view.occupancy, locale, view.worker.archived)} · {text.parent} {name(view.worker.parent)}{' '}
              <button
                type="button"
                onClick={() => onOpen({
                  kind: 'chat', role: view.worker.role, displayName: name(view.worker.role), conversationId: view.conversationId,
                })}
              >
                {text.open}
              </button>
              {!view.worker.archived && (
                <button
                  type="button" disabled={busy || !close} title={close ? undefined : text.noGeneration}
                  onClick={() => close && onRun(close)}
                >
                  {text.close}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

export async function loadWorkers(api: WorkApi, company: CompanyAddress): Promise<Outcome<WorkerView[]>> {
  const workers: WorkerView[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.query({ method: 'organization.listWorkers', target: company, params: cursor === undefined ? {} : { cursor } });
    if (!page.ok) return page;
    workers.push(...page.value.workers);
    cursor = page.value.position.nextCursor;
  } while (cursor !== undefined);
  return { ok: true, value: workers };
}

function SpawnForm({ roles, locale, busy, onRun }: {
  roles: readonly RoleSummary[]; locale: Locale; busy: boolean; onRun(action: WorkAction): void;
}) {
  const text = words[locale];
  const [parentId, setParentId] = useState(roles[0]?.address.roleId ?? '');
  const [displayName, setDisplayName] = useState('');
  const [presetRoleKey, setPresetRoleKey] = useState('worker');
  const parent = roles.find(role => role.address.roleId === parentId) ?? roles[0];
  return (
    <form onSubmit={event => {
      event.preventDefault();
      if (parent && displayName.trim() && presetRoleKey.trim()) onRun(spawnAction(parent.address, displayName.trim(), presetRoleKey.trim()));
    }}>
      <label>{text.parent} <select value={parent?.address.roleId ?? ''} onChange={event => setParentId(event.target.value)}>
        {roles.map(role => <option key={role.address.roleId} value={role.address.roleId}>{role.displayName}</option>)}
      </select></label>
      <label>{text.name} <input value={displayName} onChange={event => setDisplayName(event.target.value)} /></label>
      <label>{text.preset} <input value={presetRoleKey} onChange={event => setPresetRoleKey(event.target.value)} /></label>
      <button type="submit" disabled={busy || !parent || !displayName.trim() || !presetRoleKey.trim()}>{text.spawn}</button>
    </form>
  );
}

// Roles from the Task-4 roster plus temporary workers, each with its committed running state.
export function Workers({ api, company, roles, locale, onOpen }: {
  api: WorkApi; company: CompanyAddress; roles: readonly RoleSummary[]; locale: Locale; onOpen(link: WorkLink): void;
}) {
  const text = words[locale];
  const [rows, setRows] = useState<RoleRow[]>();
  const [workers, setWorkers] = useState<WorkerView[]>([]);
  const [error, setError] = useState<CommandError>();
  const run = useRef(0);

  const load = useCallback(async () => {
    const current = ++run.current;
    const [listed, ...statuses] = await Promise.all([
      loadWorkers(api, company),
      ...roles.map(role => api.query({ method: 'occupancy.status', target: role.address, params: {} })),
    ]);
    if (current !== run.current) return;
    const failed = [listed!, ...statuses].find(outcome => !outcome.ok);
    setError(failed && !failed.ok ? failed.error : undefined);
    if (listed!.ok) setWorkers(listed!.value);
    // A failed read keeps the role's last status that was read.
    setRows(previous => roles.map((role, at) => {
      const status = statuses[at]!;
      return {
        role,
        status: status.ok ? status.value
          : previous?.find(row => sameRole(row.role.address, role.address))?.status,
      };
    }));
  }, [api, company, roles]);

  useEffect(() => {
    void load();
    return () => { run.current += 1; };
  }, [load]);

  const commands = useWorkCommands(api, () => void load());

  return (
    <section aria-label={text.workers}>
      {error && <p role="alert">{errorMessage(error, locale)}</p>}
      {rows ? (
        <WorkerRows
          roles={rows} workers={workers} locale={locale} busy={commands.busy}
          onOpen={onOpen} onRun={action => void commands.run(action)}
        />
      ) : <p>{text.loading}</p>}
      <button type="button" onClick={() => void load()}>{text.reload}</button>
      <SpawnForm roles={roles} locale={locale} busy={commands.busy} onRun={action => void commands.run(action)} />
      {commands.receipt && <ActionReceipt receipt={commands.receipt} locale={locale} />}
    </section>
  );
}
