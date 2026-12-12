import type { AgentPermissionMode } from '@rawdesk/contracts/harness';
import type { PermissionMode } from './fixtures.js';

export const autoMode = { mode: '', name: '自动批准', description: '自动批准 Agent 的请求，不可逆操作仍需审批。' };

const ask = { name: '操作前确认', description: '修改文件或执行命令前需确认。' };
const edits = { name: '自动批准编辑', description: '自动批准文件修改，执行命令前需确认。' };
const plan = { name: '计划模式', description: '仅读取和制定计划，执行前需确认。' };
const modes = new Map([
  ['claude:default', ask],
  ['claude:acceptEdits', edits],
  ['claude:plan', plan],
  ['claude:auto', { name: '自动审核', description: '自动批准安全操作，风险不明时需确认。' }],
  ['claude:dontAsk', { name: '仅限已授权', description: '仅执行已授权操作，其他请求自动拒绝。' }],
  ['claude:bypassPermissions', { name: '完全访问', description: '调用所有工具均无需确认。' }],
  ['codex:read-only', { name: '只读', description: '允许读取文件和执行安全命令，其他操作需确认。' }],
  ['codex:auto', { name: '工作目录内自动批准', description: '允许在工作目录内修改文件和执行命令，超出范围需确认。' }],
  ['codex:full-access', { name: '完全访问', description: '在任意目录修改文件或执行命令均无需确认。' }],
  ['agy:default', ask],
  ['agy:accept-edits', edits],
  ['agy:plan', plan],
  ['agy:auto', { name: '自动审核', description: '自动批准文件修改和安全命令，不可逆操作需确认。' }],
  ['agy:full-access', { name: '完全访问', description: 'Agent 执行命令无需确认。' }],
]);

export function permissionMode(driverId: string, { mode, displayName, asks, isDefault }: AgentPermissionMode): PermissionMode {
  const label = modes.get(`${driverId}:${mode}`) ?? { name: displayName || mode };
  return { mode, asks, ...label, ...(isDefault && { isDefault }) };
}
