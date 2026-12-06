import { useState } from 'react';
import type { Receipt, RoleAddress } from '@rawdesk/contracts/base';
import type { ArtifactVersion, AssignmentView, DeliveryView, MessageAuthor, WorkspaceRef, Worktree } from '@rawdesk/contracts/work';
import { draftFor, editDraft } from '../ChatBody.js';
import type { Locale } from '../errors.js';
import { companyOf, type Namer, type WorkAction, type WorkLink } from './Workers.js';

const words = {
  zh: {
    delivery: '交货', from: '来自', initiator: '发起人', owner: '老板', deliverAs: '交货岗位', commit: '提交', tests: '测试', noTests: '没有登记测试', pr: 'PR', record: '原记录号',
    assignment: '打开原派单', mail: '打开交货信', sender: '打开交货人聊天',
    worktree: '工作树', file: '文件', testCommand: '测试命令', testResult: '测试结果', prRepo: 'PR 仓库', prNumber: 'PR 号',
    register: '登记成果', registered: '已登记', body: '交货说明', deliver: '交货',
  },
  en: {
    delivery: 'Delivery', from: 'from', initiator: 'initiated by', owner: 'Owner', deliverAs: 'Deliver as', commit: 'Commit', tests: 'Tests', noTests: 'No tests registered', pr: 'PR', record: 'Original record',
    assignment: 'Open original assignment', mail: 'Open delivery mail', sender: 'Open sender chat',
    worktree: 'Worktree', file: 'File', testCommand: 'Test command', testResult: 'Test result', prRepo: 'PR repository', prNumber: 'PR number',
    register: 'Register artifact', registered: 'Registered', body: 'Delivery note', deliver: 'Deliver',
  },
};

// The authenticated author of the delivery: the owner, or the role that actually sent it.
export const initiatorName = (initiator: MessageAuthor, name: Namer, locale: Locale) =>
  initiator.kind === 'owner' ? words[locale].owner : name({ roleId: initiator.subjectId });

// A delivery row: commits, tests and PR source, with links back to the original assignment and the chats.
export function DeliveryRow({ view, name, locale, onOpen }: {
  view: DeliveryView; name: Namer; locale: Locale; onOpen(link: WorkLink): void;
}) {
  const text = words[locale];
  const { delivery } = view;
  return (
    <li>
      <p>{text.delivery} {delivery.deliveryId} · {text.from} {name(delivery.sender.role)} · {text.initiator} {initiatorName(delivery.initiator, name, locale)}{view.recordId && ` · ${text.record} ${view.recordId}`}</p>
      <ul>
        {view.artifacts.map(artifact => (
          <li key={`${artifact.ref.artifactId}@${artifact.ref.version}`}>
            {text.commit} {artifact.commit}
            {artifact.pullRequest && ` · ${text.pr} ${artifact.pullRequest.repository}#${artifact.pullRequest.number}`}
            <br />
            {text.tests}：{artifact.tests.length === 0 ? text.noTests
              : artifact.tests.map(test => `${test.command} → ${test.result}`).join('；')}
          </li>
        ))}
      </ul>
      <button
        type="button"
        onClick={() => onOpen({ kind: 'assignment', company: companyOf(delivery.mail.role), assignmentId: delivery.assignmentId })}
      >
        {text.assignment}
      </button>
      <button
        type="button"
        onClick={() => onOpen({
          kind: 'chat', role: delivery.mail.role, displayName: name(delivery.mail.role),
          conversationId: delivery.mail.conversationId, messageId: delivery.mail.messageId,
        })}
      >
        {text.mail}
      </button>
      <button
        type="button"
        onClick={() => onOpen({ kind: 'chat', role: delivery.sender.role, displayName: name(delivery.sender.role) })}
      >
        {text.sender}
      </button>
    </li>
  );
}

// POSIX path of a file inside the registered checkout.
export const fileInCheckout = (checkout: WorkspaceRef, file: string): WorkspaceRef => ({
  ...checkout,
  relativePath: checkout.relativePath === '.' ? file : `${checkout.relativePath}/${file}`,
});

export interface ArtifactInput {
  commit: string;
  file: string;
  testCommand: string;
  testResult: string;
  prRepository: string;
  prNumber: string;
}

// A half-filled PR or a test result without its command is not registered; the version could not be corrected later.
export function registerAction(
  assignmentId: string, sender: RoleAddress, worktree: Worktree, input: ArtifactInput,
): WorkAction | undefined {
  const commit = input.commit.trim();
  const file = input.file.trim();
  const testCommand = input.testCommand.trim();
  const testResult = input.testResult.trim();
  const repository = input.prRepository.trim();
  const number = input.prNumber.trim();
  if (!commit || !file || (testResult && !testCommand)) return undefined;
  const pullRequest = repository || number ? { repository, number: Number(number) } : undefined;
  if (pullRequest && (!repository || !/^\d+$/.test(number) || pullRequest.number < 1 || pullRequest.number > Number.MAX_SAFE_INTEGER)) {
    return undefined;
  }
  return {
    method: 'artifacts.register',
    target: sender,
    params: {
      assignmentId,
      worktreeId: worktree.worktreeId,
      commit,
      file: fileInCheckout(worktree.checkout.workspace, file),
      tests: testCommand ? [{ command: testCommand, result: testResult }] : [],
      ...(pullRequest ? { pullRequest } : {}),
    },
  };
}

// Delivery does not need a claim. The claim version is sent only when the assignment has one.
export function deliverAction(
  view: AssignmentView, sender: RoleAddress, artifacts: readonly ArtifactVersion[], body: string, messageId: string,
): WorkAction {
  const { assignment, claim } = view;
  return {
    method: 'assignments.deliver',
    target: sender,
    params: {
      assignmentId: assignment.assignmentId,
      ...(claim ? { claimVersion: claim.claimVersion } : {}),
      artifacts: artifacts.map(artifact => artifact.ref), body, messageId,
    },
  };
}

const sameVersion = (a: ArtifactVersion, b: ArtifactVersion) =>
  a.ref.holder.deviceId === b.ref.holder.deviceId && a.ref.holder.instanceId === b.ref.holder.instanceId
  && a.ref.artifactId === b.ref.artifactId && a.ref.version === b.ref.version;

const emptyInput: ArtifactInput = { commit: '', file: '', testCommand: '', testResult: '', prRepository: '', prNumber: '' };

// Registers artifacts from an active worktree, then delivers them. With a claim the claimant delivers;
// without one the owner chooses which role delivers.
export function DeliverForm({ view, senders, name, locale, busy, onRun }: {
  view: AssignmentView; senders: readonly RoleAddress[]; name: Namer; locale: Locale; busy: boolean;
  // Resolves to undefined when another command of this view is still in flight.
  onRun(action: WorkAction): Promise<Receipt<Record<string, unknown>> | undefined>;
}) {
  const text = words[locale];
  const choices = view.claim ? [view.claim.claimant.role] : senders;
  const [senderId, setSenderId] = useState(choices[0]?.roleId ?? '');
  const sender = choices.find(role => role.roleId === senderId) ?? choices[0];
  const active = view.worktrees.filter(worktree => worktree.state === 'active');
  const [worktreeId, setWorktreeId] = useState(active[0]?.worktreeId ?? '');
  const [input, setInput] = useState(emptyInput);
  const [registered, setRegistered] = useState<ArtifactVersion[]>([]);
  const [draft, setDraft] = useState(() => draftFor(''));
  const worktree = active.find(candidate => candidate.worktreeId === worktreeId) ?? active[0];
  const field = (key: keyof ArtifactInput, label: string) => (
    <label>{label} <input value={input[key]} onChange={event => setInput({ ...input, [key]: event.target.value })} /></label>
  );

  const registration = sender && worktree && registerAction(view.assignment.assignmentId, sender, worktree, input);

  async function register() {
    if (!registration) return;
    const receipt = await onRun(registration);
    if (receipt && !('error' in receipt)) {
      const version = receipt.result as ArtifactVersion;
      setRegistered(current => current.some(known => sameVersion(known, version)) ? current : [...current, version]);
      setInput(emptyInput);
    }
  }

  async function deliver() {
    if (!sender) return;
    const receipt = await onRun(deliverAction(view, sender, registered, draft.body, draft.messageId));
    if (receipt && !('error' in receipt)) {
      setRegistered([]);
      setDraft(draftFor(''));
    }
  }

  return (
    <div>
      <label>{text.deliverAs} <select value={sender?.roleId ?? ''} onChange={event => setSenderId(event.target.value)}>
        {choices.map(role => <option key={role.roleId} value={role.roleId}>{name(role)}</option>)}
      </select></label>
      <form onSubmit={event => { event.preventDefault(); void register(); }}>
        <label>{text.worktree} <select value={worktree?.worktreeId ?? ''} onChange={event => setWorktreeId(event.target.value)}>
          {active.map(candidate => (
            <option key={candidate.worktreeId} value={candidate.worktreeId}>{candidate.checkout.workspace.relativePath}</option>
          ))}
        </select></label>
        {field('commit', text.commit)}
        {field('file', text.file)}
        {field('testCommand', text.testCommand)}
        {field('testResult', text.testResult)}
        {field('prRepository', text.prRepo)}
        {field('prNumber', text.prNumber)}
        <button type="submit" disabled={busy || !registration}>{text.register}</button>
      </form>
      {registered.length > 0 && (
        <p>{text.registered}：{registered.map(artifact => `${artifact.commit} (${artifact.ref.artifactId}@${artifact.ref.version})`).join('，')}</p>
      )}
      <form onSubmit={event => { event.preventDefault(); void deliver(); }}>
        <textarea
          value={draft.body} rows={3} placeholder={text.body}
          onChange={event => setDraft(current => editDraft(current, event.target.value))}
        />
        <button type="submit" disabled={busy || !sender || draft.body.trim() === ''}>{text.deliver}</button>
      </form>
    </div>
  );
}
