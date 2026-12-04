import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { createBudgetPort, settleRound } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { skillVersionRef } from '@rawdesk/command-runtime/organization-ports';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { ExecutionScope, RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { OpenRound } from '@rawdesk/contracts/driver';
import type { OrganizationRelation } from '@rawdesk/contracts/organization';
import type { RoundRef } from '@rawdesk/contracts/round';
import { grantRef } from '@rawdesk/privacy/grant';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { takeOpen, consumeOpenPermit, confirmTree } from '../../../src/execution/dispatch.js';
import { interventionMailHandler, ingestInterventionReport } from '../../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { nextMailSelection, prepareMailWake, put, refreshWake } from '../../../src/execution/wake.js';
import { mailHandlers } from '../../../src/server.js';

export const host = { deviceId: 'mac', instanceId: 'instance' };
export const company = { ...host, companyId: 'studio' };
export const ceo = { ...company, roleId: 'ceo' };
export const editor = { ...company, roleId: 'editor' };
export const owner = { source: host, subjectId: 'owner', principal: 'owner' as const, sourceGeneration: 1 };
export const global: ExecutionScope = { scope: 'company', companyId: company.companyId };
export const business = (businessId: string): ExecutionScope => ({ scope: 'business', companyId: company.companyId, businessId });
const root = (rootId: string): WorkspaceRef => ({ ownerDeviceId: host.deviceId, rootId, relativePath: '.' });
export const [office, studio, repo, shop] = ['office', 'studio', 'repo', 'shop'].map(root) as [WorkspaceRef, WorkspaceRef, WorkspaceRef, WorkspaceRef];
const roleSettings = { soul: '岗位人设', prompt: '岗位提示', skills: [{ packageId: 'notes', version: 'v1' }],
  configurations: [{ name: 'daily', harness: 'claude', model: 'model', reasoningEffort: 'high', roleDescription: '岗位说明' }],
  selectedConfiguration: 'daily' };
export const account = { accountRef: 'account', accountConfigVersion: 'v1', accountWindowIds: ['w'], model: 'base', execution: host,
  driverVersion: 'test', grantVersion: 0, ruleVersion: 0 };
const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
const service = () => { throw new Error('No external service expected'); };

export function fixture() {
  const db = openCompanyDatabase({ path: ':memory:', company });
  const writer = companyTransactions(db, company);
  const budget = createBudgetPort(() => undefined);
  function write<T>(fn: (tx: WriteTransaction) => T): T {
    let value!: T;
    const commandId = randomUUID();
    const receipt = writer.commit({ method: 'execution.test', target: company, commandId, params: {}, protocolMajor: 1 }, owner, tx => {
      value = fn(tx);
      return { commandId, commitSequence: tx.commitSequence, result: {}, status: 'applied' };
    });
    if ('error' in receipt) throw receipt.error;
    return value;
  }
  const send = interventionMailHandler(mailHandlers(presets, company)('conversation.send'));
  const assignments = assignmentHandlers({ settingsFor: service, sessions: { revoke: service }, artifacts: { registered: service } });
  function post(scope: ExecutionScope | undefined, messageId: string, workspace?: WorkspaceRef, target = ceo) {
    return execute(writer, { commandId: messageId, protocolMajor: 1, method: 'conversation.send', target: company,
      params: { ...scope, conversationId: 'desk/' + target.roleId, recipients: [target], messageId, body: messageId, ...(workspace && { workspace }) } }, owner, send);
  }
  function offer(scope: ExecutionScope | undefined, messageId: string, workspace: WorkspaceRef, offeredTo = editor, origin = ceo) {
    return execute(writer, { commandId: messageId, protocolMajor: 1, method: 'assignments.dispatch', target: origin,
      params: { ...scope, conversationId: 'offers', offeredTo, messageId, body: messageId, workspace } }, owner, assignments['assignments.dispatch']);
  }
  function configure(tx: WriteTransaction, role: RoleAddress, scope: ExecutionScope, prompt: string, version: number, edges: OrganizationRelation[] = []) {
    put(tx, { domain: 'organization.role', id: role.roleId }, { address: role, scope: scope.scope, ...(scope.businessId && { businessId: scope.businessId }),
      organization: { archived: false, settingsVersion: version, settings: { ...roleSettings, prompt },
        values: { executionScope: scope, displayName: role.roleId, relations: edges } } });
  }
  write(tx => {
    put(tx, { domain: 'organization.company', id: company.companyId }, { roleIds: ['ceo', 'editor'], businessId: 'a', office,
      organization: { archived: false, values: { executionScope: global, office, relations: [] } } });
    const roots = { preferredRoot: studio, roots: [{ kind: 'folder', workspace: studio }, { kind: 'repository', workspace: repo }] };
    put(tx, { domain: 'organization.business', id: 'a' }, { workspace: studio, roots, organization: { archived: false,
      settingsVersion: 1, settings: { businessRules: '制作规则' }, values: { executionScope: business('a'), roots } } });
    put(tx, { domain: 'organization.business', id: 'b' }, { workspace: shop });
    configure(tx, ceo, global, '总办', 1);
    configure(tx, editor, business('a'), '编辑', 1);
    put(tx, skillVersionRef(roleSettings.skills[0]!), { ...roleSettings.skills[0], name: '笔记', purpose: '记录结果',
      installedPath: '/installed/notes/v1', digest: 'a'.repeat(64), source: studio, roleIds: [] });
    for (const businessId of ['a', 'b']) put(tx, grantRef({ businessId, execution: host, credentialRef: 'ref' }),
      { businessId, execution: host, credentialRef: 'ref', granted: true, decisionId: 'grant/' + businessId });
  });
  function open(role: RoleAddress, scope: ExecutionScope, workspace: WorkspaceRef, hotReload = true) {
    return write(tx => {
      const selection = nextMailSelection(db, tx, role);
      expect(selection).toEqual({ scope, workspace });
      const input = settingsFor(tx, role, selection!);
      const session = prepareRoleSession(db, tx, role, input, account, { hotReload })!;
      const round: RoundRef = { role, sessionId: session.sessionId, occupancyGeneration: session.occupancyGeneration,
        attemptId: randomUUID(), roundId: randomUUID() };
      const tree = { launchId: round.sessionId, treeId: round.sessionId, treeGeneration: 1 };
      const intent = prepareMailWake(db, tx, budget, { round, tree, workspace, roleInput: input,
        credentialRefs: ['ref'], estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20,
          windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated', sourceRef: 'estimate', observedAtMs: 1 } } })!;
      const header = { sender: host, receiver: host, protocolMajor: 1, requestId: round.attemptId, engineLaunchId: 'engine', connectionGeneration: 1 };
      const frame = takeOpen(tx, round.attemptId, { local: host, peer: host, ...header }, { header, kind: 'tree.challenge', challenge: 'nonce', tree }, 'build')!;
      consumeOpenPermit(tx, budget, frame.permit);
      return { input, intent, frame, round, session };
    });
  }
  function accept(frame: OpenRound<'wire'>) {
    const { header, tree, workspace, permit: { binding } } = frame;
    const { round } = binding;
    const link = { local: host, peer: host, ...header };
    const target = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
    write(tx => {
      confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, header, challenge: 'nonce',
        bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
        proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
      ingestInterventionReport(db, tx, budget, link, tree, { kind: 'driver.roundOpened', header, tree, target,
        workspaceIdentity: { workspace, volumeId: 'volume', fileId: workspace.relativePath }, actualModel: binding.model,
        actualSettingsVersion: binding.settingsVersion, actualAccountConfigVersion: binding.accountConfigVersion,
        actualDriverVersion: binding.driverVersion, actualAccountRef: binding.accountRef });
      ingestInterventionReport(db, tx, budget, link, tree, { kind: 'driver.consumed',
        header: { ...header, requestId: 'echo/' + round.attemptId }, target,
        messageIds: [frame.inputs[0].messageId, ...frame.inputs.slice(1).map(i => i.messageId)],
        vendorRequestId: 'input/' + round.attemptId, evidenceRef: 'echo/' + round.attemptId });
    });
  }
  function finish(frame: OpenRound<'wire'>) {
    write(tx => {
      const { round } = frame.permit.binding;
      tx.apply(settleRound(tx, budget, frame.permit.consumptionId, { header: frame.header, kind: 'driver.terminal',
        target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 }, state: 'completed', sourceRef: 'finish/' + round.attemptId }));
      refreshWake(db, tx, round.role);
    });
  }
  return { db, writer, budget, write, open, accept, finish, post, offer, configure, assignments };
}
