import { workDirectory } from '@rawdesk/command-runtime/assignment-commands';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import { readAccountStatus } from '@rawdesk/occupancy/account-status';
import { seatExecutionScope } from '@rawdesk/occupancy/accounts';
import { dispatchStatus, occupancyOf } from '@rawdesk/occupancy/close-worker';
import { canAppointRole } from '@rawdesk/organization/workers';
import { listedModelTable } from './agent-models.js';
import { checkRoleReadiness, dispatchIssue } from './role-readiness.js';

const bindingHint = '用 agents_bindings 和 agents_list（params.view="agents"）核对该岗绑定和可选模型。有授权再用 occupancy_select_agent 连接，按当前绑定版本操作。已有单据先恢复原单，勿重派。';

// A point-in-time check for the caller, including replays. Never return a launch
// profile, login reference or local path. An applied edit does not start a round.
export function createdRoleReadiness(tx: TransactionReader, role: RoleAddress, instanceRoot: string) {
  const scope = seatExecutionScope(tx, role);
  if (!canAppointRole(tx, role)) return {
    ready: false, role, scope, reasonCode: 'archived', reason: '岗位已归档，不能接单。',
  };
  let workspace: WorkspaceRef | null;
  try { workspace = workDirectory(tx, scope, role).workspace; }
  catch { workspace = null; }

  const { deviceId, instanceId } = tx.world;
  const instance = { deviceId, instanceId };
  const readiness = checkRoleReadiness(tx, role, scope, { instance, instanceRoot });
  const { account } = readiness;
  const { current } = occupancyOf(tx, role, false);
  const profile = readiness.ready ? readiness.profile : undefined;
  const model = profile?.officialDefaultModel ? null : account.model ?? profile?.model ?? null;
  const seat = {
    role, scope, workspace, agent: account.agent ?? null, model,
    bindingVersion: account.version, occupancyGeneration: current?.sessionId ? Number(current.occupancyGeneration) : 0,
  };
  if (!readiness.ready) return {
    ...seat, ready: false, reasonCode: readiness.reasonCode,
    reason: readiness.reasonCode === 'notConnected' ? '岗位已创建，尚未连接 Agent，无法开工。' : '该岗的 Agent 当前不可用。',
    hint: bindingHint,
  };
  if (!workspace) return {
    ...seat, ready: false, reasonCode: 'workspaceUnavailable', reason: '没有可用的默认工作目录，请核对岗位和所在范围的工作区。',
  };
  if (dispatchStatus(tx, role).paused) return {
    ...seat, ready: false, reasonCode: 'paused', reason: '该岗已暂停派活，请先确认是否恢复。',
  };
  if (!profile || account.source !== 'explicit') return {
    ...seat, ready: null, reasonCode: 'unverified', reason: '尚未核实执行机上的模型和目录。', hint: bindingHint,
  };
  const state = readAccountStatus(tx, account.account.accountRef);
  if (state.state === 'loginRequired') return {
    ...seat, ready: false, reasonCode: 'loginRequired', reason: '请老板先登录该岗的 Agent。已有单据无需重派。',
  };
  if ((state.state === 'exhausted' || state.state === 'cooldown') && (state.retryAtMs === undefined || state.retryAtMs > Date.now())) {
    return { ...seat, ready: false, ...dispatchIssue(state.state === 'exhausted' ? 'quotaExhausted' : 'rateLimited', state.retryAtMs) };
  }
  const table = listedModelTable(instanceRoot, instance, account.account);
  const listed = table?.models.find(row => model === null ? row.isDefault : row.model === model || row.aliases?.includes(model));
  if (!listed || table?.stale) return {
    ...seat, ready: null, reasonCode: 'modelUnconfirmed', reason: '已连接 Agent，当前模型尚未从有效清单中确认。',
    hint: '用 agents_list（params.view="agents"）核对该 Agent 支持的模型。未获授权时保留当前选择并报告阻塞，已有单据勿重派。',
  };
  return { ...seat, ready: true, model: listed.model, hint: '岗位配置已就绪。实际开工以原单和运行状态为准。' };
}
