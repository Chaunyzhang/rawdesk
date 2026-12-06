import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { CommandError, CompanyAddress, Receipt, RoleAddress, RoleSummary, SentMessage } from '@rawdesk/contracts/base';
import type {
  ApprovalCard, ApprovalState, ApprovalTarget, ApproveParams, CoverageObservation, LiveInvocation, MailboxRef, OriginalSource,
  ReadApprovalParams, RejectParams, RoundRef,
} from '@rawdesk/contracts/approval';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { MailApi, Outcome } from '../../preload/mail.js';
import type { OwnerApi, OwnerChange, OwnerResult } from '../../preload/owner.js';
import { ConfirmChange, type ChangeLines } from '../Budget.js';
import { draftFor, outgoing, ReceiptLine, type DraftIds } from '../ChatBody.js';
import { errorMessage, type Locale } from '../errors.js';
import { roleName } from '../names.js';

const words = {
  zh: {
    title: '不可逆操作审批', loading: '正在读取…', retry: '重新读取', state: '状态', approval: '审批号', action: '动作号', role: '原岗',
    round: '原轮', business: '业务', execution: '执行设备', operation: '操作', target: '目标', head: 'head', base: 'base', anyBase: '不限定 base',
    bothEnds: '执行时同时核对 head 和 base 两端提交', strategy: '合并方式', expires: '有效期至', ruleVersion: '清单版本', grantVersion: '授权版本',
    parameterDigest: '参数摘要', bindingDigest: '动作摘要', request: '原请求', coverage: '受管路径的实测覆盖',
    noCoverage: '没有实测覆盖记录，这张卡不声称这条路径已拦住。',
    scopeNote: '只保证拦住经过审批通道的操作；Agent 绕开通道，直接用脚本、浏览器或桌面软件做的操作，不保证拦住。',
    tested: '实测于', evidence: '证据', program: '程序', sdk: 'SDK', auth: '登录方式', host: '宿主', why: '原因',
    decision: '决定', decisionId: '决定号', consumption: '放行记录', result: '执行结果', commit: '结果提交',
    approve: '批准', reject: '驳回', rejectReason: '驳回原因（会原样发回原岗）', openMessage: '打开原岗消息', openAction: '打开原行动',
    report: '汇报', noReport: '本轮没有汇报', latestSpeech: '这一轮最近说的话', openRound: '打开这一轮',
    reply: '直接回复', sendReply: '发送回复', sending: '正在发送…', replyNote: (role: string) => `点选项或回复会发信给 ${role}，不算批准。`,
    vendor: (request: string, tool: string, session: string) => `厂商请求 ${request} · 工具调用 ${tool} · 厂商会话 ${session}`,
    session: (request: string, connection: string) => `会话请求 ${request} · 连接 ${connection}`,
    pr: (repository: string, number: number, branch: string) => `${repository} #${number} → ${branch}`,
    object: (id: string, version: string) => `${id} · 版本 ${version}`,
    approveSummary: (operation: string, target: string) => `批准：${operation} · ${target}`,
    rejectSummary: (operation: string, target: string, reason: string) => `驳回：${operation} · ${target} · 原因：${reason}`,
    approveImpact: '只放行这一次请求。放行前后台会再核对原请求还在、清单版本和目标都没变；有一项变了，这次批准作废。',
    rejectImpact: (role: string) => `驳回和原因会原样发回 ${role}，由它自己调整方案继续做。`,
  },
  en: {
    title: 'Irreversible action approval', loading: 'Loading…', retry: 'Read again', state: 'State', approval: 'Approval', action: 'Action', role: 'Source role',
    round: 'Source round', business: 'Business', execution: 'Execution device', operation: 'Operation', target: 'Target', head: 'head', base: 'base', anyBase: 'Any base',
    bothEnds: 'Both the head and base commits are checked when it runs', strategy: 'Merge strategy', expires: 'Valid until', ruleVersion: 'Rule list version', grantVersion: 'Grant version',
    parameterDigest: 'Parameter digest', bindingDigest: 'Action digest', request: 'Original request', coverage: 'Measured coverage of managed paths',
    noCoverage: 'No coverage was measured, so this card makes no claim that this path is intercepted.',
    scopeNote: 'Only actions that go through the approval channel are held. Actions an Agent takes directly through scripts, a browser or desktop apps are not guaranteed to be held.',
    tested: 'Tested at', evidence: 'Evidence', program: 'Program', sdk: 'SDK', auth: 'Sign-in', host: 'Host', why: 'Reason',
    decision: 'Decision', decisionId: 'Decision', consumption: 'Release', result: 'Result', commit: 'Result commit',
    approve: 'Approve', reject: 'Reject', rejectReason: 'Reason for rejecting (sent verbatim to the source role)', openMessage: 'Open the source message', openAction: 'Open the original action',
    report: 'Report', noReport: 'No report this round', latestSpeech: 'Latest words this round', openRound: 'Open this round',
    reply: 'Reply', sendReply: 'Send reply', sending: 'Sending…', replyNote: (role: string) => `An option or reply is sent to ${role} as a message. It does not approve.`,
    vendor: (request: string, tool: string, session: string) => `Vendor request ${request} · tool call ${tool} · vendor session ${session}`,
    session: (request: string, connection: string) => `Session request ${request} · connection ${connection}`,
    pr: (repository: string, number: number, branch: string) => `${repository} #${number} → ${branch}`,
    object: (id: string, version: string) => `${id} · version ${version}`,
    approveSummary: (operation: string, target: string) => `Approve: ${operation} · ${target}`,
    rejectSummary: (operation: string, target: string, reason: string) => `Reject: ${operation} · ${target} · reason: ${reason}`,
    approveImpact: 'Releases this one request only. Before release the service checks again that the request is still live and the rule list and target are unchanged. If any changed, this approval lapses.',
    rejectImpact: (role: string) => `The rejection and its reason go back verbatim to ${role}, which adjusts its plan and carries on.`,
  },
};

const stateText: Record<ApprovalState, Record<Locale, string>> = {
  pending: { zh: '等老板决定', en: 'Waiting for you' },
  approved: { zh: '已批准', en: 'Approved' },
  rejected: { zh: '已驳回', en: 'Rejected' },
  expired: { zh: '已过期', en: 'Expired' },
  targetChanged: { zh: '目标已改变', en: 'Target changed' },
  requestClosed: { zh: '原请求已关闭', en: 'Request closed' },
};

const strategyText = {
  merge: { zh: '合并提交', en: 'Merge commit' }, squash: { zh: '压缩合并', en: 'Squash' }, rebase: { zh: '变基合并', en: 'Rebase' },
};

const pathText: Record<CoverageObservation['path'], Record<Locale, string>> = {
  managedTool: { zh: 'RawDesk 受管工具', en: 'RawDesk managed tool' },
  preToolUse: { zh: 'PreToolUse 回调', en: 'PreToolUse callback' },
  canUseTool: { zh: 'canUseTool 回调', en: 'canUseTool callback' },
  commandHook: { zh: '命令型 Hook', en: 'Command hook' },
};

const outcomeText: Record<CoverageObservation['outcome'], Record<Locale, string>> = {
  intercepted: { zh: '已拦住', en: 'Intercepted' },
  passedThrough: { zh: '没拦住', en: 'Passed through' },
  unconfirmed: { zh: '未确认', en: 'Unconfirmed' },
};

const dispatchText = {
  possiblySent: { zh: '可能已发出', en: 'Possibly sent' },
  releasedUnconfirmed: { zh: '已放行，未确认', en: 'Released, unconfirmed' },
};

const resultStateText = {
  confirmed: { zh: '已确认执行', en: 'Confirmed' },
  notApplied: { zh: '已确认未执行', en: 'Not applied' },
  unknown: { zh: '待核对', en: 'Needs reconciliation' },
};

const at = (ms: number) => new Date(ms).toISOString();

export function targetText(target: ApprovalTarget, locale: Locale): string {
  const text = words[locale];
  if (target.kind === 'pullRequestMerge') {
    const { repository, number } = target.pullRequest!;
    return text.pr(repository, number, target.targetBranch!);
  }
  return text.object(target.objectId!, target.version!);
}

function requestText(request: LiveInvocation, locale: Locale): string {
  const text = words[locale];
  return request.kind === 'vendor'
    ? text.vendor(request.vendorRequestId!, request.toolCallId!, request.target!.vendorSessionId)
    : text.session(request.requestId!, request.connectionId!);
}

// Read by any one of the shared inbox item, the original action or the approval.
export interface ApprovalApi {
  approval(company: CompanyAddress, params: ReadApprovalParams): Promise<Outcome<ApprovalCard>>;
}

export type Decision = { outcome: 'approved' } | { outcome: 'rejected'; reason: string };

export type DecisionChange =
  | OwnerChange<'approvals.approve', Omit<ApproveParams, 'proof'>>
  | OwnerChange<'approvals.reject', Omit<RejectParams, 'proof'>>;

// The owner decides the action and binding on the card at the approval row version it was read at.
export function decisionChange(company: CompanyAddress, card: ApprovalCard, decision: Decision, commandId: string): DecisionChange {
  const params = { approvalId: card.approval.approvalId, actionId: card.approval.actionId, bindingDigest: card.action.bindingDigest };
  return decision.outcome === 'approved'
    ? { operation: 'approvals.approve', commandId, company, params, expectedVersion: card.version }
    : { operation: 'approvals.reject', commandId, company, params: { ...params, reason: decision.reason }, expectedVersion: card.version };
}

export function decisionLines(change: DecisionChange, card: ApprovalCard, roles: readonly RoleSummary[], locale: Locale): ChangeLines {
  const text = words[locale];
  const { operation, target, originalAction } = card.action.binding;
  const { companyId, deviceId, instanceId } = change.company;
  const shown = targetText(target, locale);
  return change.operation === 'approvals.approve'
    ? { summary: text.approveSummary(operation, shown), target: `${companyId} · ${deviceId}/${instanceId}`, impact: text.approveImpact }
    : {
      summary: text.rejectSummary(operation, shown, change.params.reason), target: `${companyId} · ${deviceId}/${instanceId}`,
      impact: text.rejectImpact(roleName(roles, originalAction.round.role)),
    };
}

function Coverage({ coverage, locale }: { coverage: readonly CoverageObservation[]; locale: Locale }) {
  const text = words[locale];
  return (
    <section aria-label={text.coverage}>
      <h4>{text.coverage}</h4>
      {coverage.length === 0 ? <p>{text.noCoverage}</p> : (
        <ul>
          {coverage.map(seen => (
            <li key={`${seen.path}\n${seen.scope}\n${seen.evidenceRef}`}>
              {pathText[seen.path][locale]} · {seen.scope} · {outcomeText[seen.outcome][locale]}
              {' · '}{text.program} {seen.programVersion}{seen.sdkVersion !== undefined && <> · {text.sdk} {seen.sdkVersion}</>}
              {' · '}{text.auth} {seen.authMode} · {text.host} {seen.hostVersion}
              {' · '}{text.tested} {at(seen.testedAtMs)} · {text.evidence} {seen.evidenceRef}
            </li>
          ))}
        </ul>
      )}
      <small>{text.scopeNote}</small>
    </section>
  );
}

// The owner's answer on the card that is not a decision: an option the Agent offered, or a free reply.
// It goes to the source role as a correction of the original action.
export interface CardReply {
  text: string;
  onText(text: string): void;
  onSend(): void;
  onOption(option: string): void;
  sending: boolean;
  receipt?: Receipt<SentMessage> | undefined;
}

// Sends an option or a reply as a message to the original action's role, correcting that action. Each text keeps
// its ids in drafts until a committed receipt, so sending the same text again repeats the same command.
export async function sendReply(
  mail: Pick<MailApi, 'send'>, drafts: Map<string, DraftIds>, action: OriginalSource, body: string,
): Promise<Receipt<SentMessage>> {
  const draft = drafts.get(body) ?? draftFor(body, action.sourceId);
  drafts.set(body, draft);
  const receipt = await mail.send(outgoing(draft, action.round.role));
  if (!('error' in receipt)) drafts.delete(body);
  return receipt;
}

export interface DecisionCardBodyProps {
  card: ApprovalCard;
  roles: readonly RoleSummary[];
  locale: Locale;
  // The rejection reason being typed. Rejecting needs a non-blank one.
  reason: string;
  onReason(reason: string): void;
  // Absent while a decision is under review, so no second one starts.
  onDecide?(decision: Decision): void;
  onOpenMessage(mailbox: MailboxRef): void;
  onOpenAction(action: OriginalSource): void;
  // Opens the source round in the role's chat.
  onOpenRound?(round: RoundRef): void;
  reply?: CardReply;
}

// The card as the service projects it. States, expiry and reconciliation come from the service only.
export function DecisionCardBody({
  card, roles, locale, reason, onReason, onDecide, onOpenMessage, onOpenAction, onOpenRound, reply,
}: DecisionCardBodyProps) {
  const text = words[locale];
  const { approval, action, decision, consumption, result } = card;
  const { binding } = action;
  const { target } = binding;
  const deciding = approval.state === 'pending' && onDecide !== undefined;
  return (
    <section aria-label={text.title} data-approval-id={approval.approvalId}>
      <h3>{text.title} · {stateText[approval.state][locale]}</h3>
      {card.reason !== undefined && <p role="status">{text.why} {card.reason}</p>}
      <section aria-label={text.report}>
        <h4>{text.report}</h4>
        {card.report ? <p style={{ whiteSpace: 'pre-wrap' }}>{card.report}</p> : (
          <>
            <p>{text.noReport}</p>
            {card.latestSpeech !== undefined && <p style={{ whiteSpace: 'pre-wrap' }}>{text.latestSpeech}：{card.latestSpeech}</p>}
          </>
        )}
        {card.round && onOpenRound && <button type="button" onClick={() => onOpenRound(card.round!)}>{text.openRound}</button>}
      </section>
      {reply && (
        <div>
          {(card.options ?? []).length > 0 && (
            <p>
              {card.options!.map((option, index) => (
                <button
                  key={`${index}\n${option}`} type="button" disabled={reply.sending || option.trim() === ''}
                  onClick={() => reply.onOption(option)}
                >
                  {option}
                </button>
              ))}
            </p>
          )}
          <p>
            <label>
              {text.reply}{' '}
              <textarea value={reply.text} onChange={event => reply.onText(event.target.value)} />
            </label>
            {' '}
            <button type="button" disabled={reply.sending || reply.text.trim() === ''} onClick={reply.onSend}>
              {reply.sending ? text.sending : text.sendReply}
            </button>
          </p>
          <small>{text.replyNote(roleName(roles, binding.originalAction.round.role))}</small>
          {reply.receipt && <ReceiptLine receipt={reply.receipt} roles={roles} locale={locale} />}
        </div>
      )}
      <dl>
        <dt>{text.role}</dt><dd>{roleName(roles, binding.originalAction.round.role)} · {text.round} {binding.originalAction.round.roundId}</dd>
        <dt>{text.business}</dt><dd>{binding.businessId} · {text.execution} {binding.execution.deviceId}/{binding.execution.instanceId}</dd>
        <dt>{text.operation}</dt><dd>{binding.operation}</dd>
        <dt>{text.target}</dt><dd>{targetText(target, locale)}</dd>
        {target.kind === 'pullRequestMerge' && (
          <>
            <dt>{text.head}</dt><dd><code>{target.headSha}</code></dd>
            <dt>{text.base}</dt><dd>{target.baseSha === undefined ? text.anyBase : <><code>{target.baseSha}</code> · {text.bothEnds}</>}</dd>
            <dt>{text.strategy}</dt><dd>{strategyText[target.strategy!][locale]}</dd>
          </>
        )}
        <dt>{text.expires}</dt><dd>{at(binding.expiresAtMs)}</dd>
        <dt>{text.ruleVersion}</dt><dd>{binding.ruleVersion} · {text.grantVersion} {binding.grantVersion}</dd>
        <dt>{text.request}</dt><dd>{requestText(binding.request, locale)}</dd>
        <dt>{text.parameterDigest}</dt><dd><code>{binding.parameterDigest}</code></dd>
        <dt>{text.bindingDigest}</dt><dd><code>{action.bindingDigest}</code></dd>
        {decision && (
          <>
            <dt>{text.decision}</dt>
            <dd>{stateText[decision.outcome][locale]} · {text.decisionId} {decision.decisionId}{decision.reason !== undefined && <> · {text.why} {decision.reason}</>}</dd>
          </>
        )}
        {consumption && (
          <>
            <dt>{text.consumption}</dt>
            <dd>{dispatchText[consumption.dispatchState][locale]} · {consumption.consumptionId} · {at(consumption.consumedAtMs)}</dd>
          </>
        )}
        {result && (
          <>
            <dt>{text.result}</dt>
            <dd>
              {resultStateText[result.state][locale]}
              {result.reason !== undefined && <> · {text.why} {result.reason}</>}
              {result.evidenceRef !== undefined && <> · {text.evidence} {result.evidenceRef}</>}
              {result.resultCommit !== undefined && <> · {text.commit} <code>{result.resultCommit}</code></>}
            </dd>
          </>
        )}
      </dl>
      <Coverage coverage={action.coverage} locale={locale} />
      <small>{text.approval} {approval.approvalId} · {text.action} {approval.actionId}</small>
      {approval.state === 'pending' && (
        <div>
          <button type="button" disabled={!deciding} onClick={() => onDecide?.({ outcome: 'approved' })}>{text.approve}</button>
          <label>
            {text.rejectReason}{' '}
            <textarea value={reason} disabled={!deciding} onChange={event => onReason(event.target.value)} />
          </label>
          <button
            type="button" disabled={!deciding || reason.trim() === ''}
            onClick={() => onDecide?.({ outcome: 'rejected', reason })}
          >
            {text.reject}
          </button>
        </div>
      )}
      <button type="button" onClick={() => onOpenMessage(binding.mailbox)}>{text.openMessage}</button>
      <button type="button" onClick={() => onOpenAction(binding.originalAction)}>{text.openAction}</button>
    </section>
  );
}

export interface DecisionCardProps {
  api: OwnerApi & ApprovalApi;
  // Sends an option or a reply to the source role.
  mail: Pick<MailApi, 'send'>;
  company: CompanyAddress;
  // The shared inbox item. The inbox and the source chat read the card by this same id.
  itemId: string;
  roles: readonly RoleSummary[];
  locale: Locale;
  onOpenMessage(mailbox: MailboxRef): void;
  onOpenAction(action: OriginalSource): void;
  onOpenRound(round: RoundRef): void;
  // Called after the service answered a decision, so the list holding the card reads its items again.
  onSettled?(): void;
}

// Each decision is its own command with its own system owner confirmation.
export function DecisionCard({
  api, mail, company, itemId, roles, locale, onOpenMessage, onOpenAction, onOpenRound, onSettled,
}: DecisionCardProps) {
  const text = words[locale];
  const [card, setCard] = useState<ApprovalCard>();
  const [error, setError] = useState<CommandError>();
  const [reads, setReads] = useState(0);
  const [reason, setReason] = useState('');
  const [change, setChange] = useState<DecisionChange>();
  const [replyText, setReplyText] = useState('');
  const replyDrafts = useRef(new Map<string, DraftIds>());
  const [sending, setSending] = useState(false);
  const [replyReceipt, setReplyReceipt] = useState<Receipt<SentMessage>>();
  // One send at a time, and only the card it was sent from shows its result. Another card or leaving bumps the number.
  const replying = useRef(false);
  const cardNumber = useRef(0);
  const { companyId, deviceId, instanceId } = company;

  // Another item or company starts empty: no card, reason or open confirmation of the previous one stays.
  useEffect(() => {
    setCard(undefined);
    setError(undefined);
    setReason('');
    setChange(undefined);
    setReplyText('');
    replyDrafts.current = new Map();
    setReplyReceipt(undefined);
    replying.current = false;
    setSending(false);
    const number = ++cardNumber.current;
    return () => {
      if (cardNumber.current === number) cardNumber.current += 1;
    };
  }, [companyId, deviceId, instanceId, itemId]);

  useEffect(() => {
    let current = true;
    void api.approval({ companyId, deviceId, instanceId }, { itemId }).then(outcome => {
      if (!current) return;
      if (outcome.ok) setCard(outcome.value);
      setError(outcome.ok ? undefined : outcome.error);
    });
    return () => {
      current = false;
    };
  }, [api, companyId, deviceId, instanceId, itemId, reads]);

  const reload = () => setReads(count => count + 1);

  // Any answer from the service, a refusal included, may mean the card moved on. Read it again.
  function settled(result: OwnerResult) {
    if (!('commandId' in result)) return;
    reload();
    onSettled?.();
  }

  // One reply at a time. A committed reply clears the box if it still holds the text that was sent.
  async function send(action: OriginalSource, body: string) {
    if (replying.current || body.trim() === '') return;
    const number = cardNumber.current;
    const drafts = replyDrafts.current;
    replying.current = true;
    setSending(true);
    try {
      const receipt = await sendReply(mail, drafts, action, body);
      if (cardNumber.current !== number) return;
      setReplyReceipt(receipt);
      if (!('error' in receipt)) setReplyText(current => current === body ? '' : current);
    } finally {
      if (cardNumber.current === number) {
        replying.current = false;
        setSending(false);
      }
    }
  }

  const replyFor = (action: OriginalSource): CardReply => ({
    text: replyText, sending, receipt: replyReceipt, onText: setReplyText,
    onSend: () => void send(action, replyText), onOption: option => void send(action, option),
  });

  return (
    <div>
      {error && <p role="alert">{errorMessage(error, locale)} <button type="button" onClick={reload}>{text.retry}</button></p>}
      {!card ? (!error && <p>{text.loading}</p>) : (
        <DecisionCardBody
          card={card} roles={roles} locale={locale} reason={reason} onReason={setReason}
          onOpenMessage={onOpenMessage} onOpenAction={onOpenAction} onOpenRound={onOpenRound} reply={replyFor(card.action.binding.originalAction)}
          {...(change ? {} : { onDecide: (decision: Decision) => setChange(decisionChange(company, card, decision, crypto.randomUUID())) })}
        />
      )}
      {card && change && (
        <ConfirmChange
          api={api} change={change} lines={decisionLines(change, card, roles, locale)} locale={locale}
          onResult={settled} onClose={() => setChange(undefined)}
        />
      )}
    </div>
  );
}

const companyOf = (role: RoleAddress): CompanyAddress =>
  ({ companyId: role.companyId, deviceId: role.deviceId, instanceId: role.instanceId });

// One card per company and item, so a card never carries state over to another.
export const approvalKey = ({ sourceRole: { deviceId, instanceId, companyId }, itemId }: InboxItem) =>
  [deviceId, instanceId, companyId, itemId].join('\n');

// The cardFor of OwnerItems and ChatItems: an approval item shows its DecisionCard, read by the item id.
// onChanged reads the holding list again once a decision is answered.
export const approvalCardFor = (props: Omit<DecisionCardProps, 'company' | 'itemId' | 'onSettled'>) =>
  (item: InboxItem, onChanged?: () => void): ReactNode | undefined =>
    item.kind === 'approval'
      ? (
        <DecisionCard
          key={approvalKey(item)} {...props} company={companyOf(item.sourceRole)} itemId={item.itemId}
          {...(onChanged ? { onSettled: onChanged } : {})}
        />
      )
      : undefined;
