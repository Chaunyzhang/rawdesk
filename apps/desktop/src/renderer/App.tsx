import { useEffect, useMemo, useRef, useState } from 'react';
import type { CommandError, CompanyAddress, RoleAddress, RoleSummary } from '@rawdesk/contracts/base';
import type { OriginalSource } from '@rawdesk/contracts/round';
import type { DeskState, Outcome } from '../preload/mail.js';
import { approvalCardFor } from './approval/DecisionCard.js';
import { RuleList } from './approval/RuleList.js';
import { BusinessBudget } from './BusinessBudget.js';
import { RoleChat } from './Chat.js';
import { Originals, OriginalsEntry, type OriginalApi, type OriginalLink } from './chat/Originals.js';
import type { RoundFocus } from './chat/Rounds.js';
import { errorMessage, type Locale } from './errors.js';
import { OwnerItems } from './OwnerItems.js';
import { Privacy } from './Privacy.js';
import { chatRole, companyKey, namedRoles, summaryOf, type WorkerNames } from './names.js';
import { Roster } from './Roster.js';
import { Assignment } from './work/Assignment.js';
import { companyOf, loadWorkers, Workers, type WorkLink } from './work/Workers.js';

// The default preset's business key. organization.read does not report business ids yet.
const businessId = 'business';

// A chat opened from a link may name a worker, which is not on the roster. focusRound is the round it opens at.
type Page =
  | { kind: 'chat'; roleId?: string; role?: RoleSummary; focusItemId?: string; focusRound?: RoundFocus }
  | { kind: 'workers' }
  | { kind: 'assignment'; company: CompanyAddress; assignmentId: string }
  // An original opened by record number, or by the holder and source id of a correction's original action.
  | { kind: 'original'; start: OriginalLink }
  | { kind: 'source'; company: CompanyAddress; source: OriginalSource }
  | { kind: 'inbox'; focusItemId?: string }
  | { kind: 'budget' }
  | { kind: 'privacy' }
  | { kind: 'rules' };

const words = {
  zh: {
    instance: '实例', loading: '正在读取…', choose: '选择工作目录', workspace: '工作目录', retry: '重新读取',
    noWorkspace: '先选一个业务工作目录，RawDesk 会在这里建公司。', pick: '从左边选一个岗位开始聊天。',
    pages: '老板', inbox: '找老板的事', budget: '预算', privacy: '业务凭据授权', rules: '不可逆清单', workers: 'Worker',
    noSource: '读不到这条原行动：可能没有权限，或后台还没采集到', watermark: '已采集到提交',
  },
  en: {
    instance: 'Instance', loading: 'Loading…', choose: 'Choose workspace folder', workspace: 'Workspace', retry: 'Read again',
    noWorkspace: 'Choose a business folder. RawDesk creates the company there.', pick: 'Pick a role on the left to chat.',
    pages: 'Owner', inbox: 'Owner items', budget: 'Budget', privacy: 'Business credential grants', rules: 'Irreversible actions',
    workers: 'Workers',
    noSource: 'This original action cannot be read: not permitted, or not collected yet', watermark: 'collected through commit',
  },
};

// A correction names its original action by holder and source id. The record found there opens like any other.
function SourceOriginal({ api, company, source, roles, locale }: {
  api: OriginalApi; company: CompanyAddress; source: OriginalSource; roles: readonly RoleSummary[]; locale: Locale;
}) {
  const text = words[locale];
  // Not found carries the collected watermark: the record may simply not be collected yet.
  const [found, setFound] = useState<Outcome<{ link: OriginalLink } | { watermark: number }>>();
  const [reads, setReads] = useState(0);
  useEffect(() => {
    let current = true;
    setFound(undefined);
    const { holder, sourceId } = source;
    void api.graph({ target: company, params: { source: { holder, sourceId } } }).then(outcome => {
      if (!current) return;
      if (!outcome.ok) return setFound(outcome);
      const result = outcome.value;
      // The read itself reports a refusal, such as another instance's holder, as an error result.
      if (result.status === 'error' && result.error) return setFound({ ok: false, error: result.error });
      const record = result.items.find(item => item.sourceId === sourceId
        && item.holder.deviceId === holder.deviceId && item.holder.instanceId === holder.instanceId);
      setFound({ ok: true, value: record
        ? { link: { kind: 'original', company, recordId: record.recordId } } : { watermark: result.position.watermark } });
    });
    return () => { current = false; };
  }, [api, company, source, reads]);
  if (!found) return <p>{text.loading}</p>;
  const value = found.ok ? found.value : undefined;
  if (value && 'link' in value) return <Originals api={api} start={value.link} roles={roles} locale={locale} />;
  return (
    <>
      {found.ok
        ? <p>{text.noSource} · {text.watermark} {value?.watermark}</p>
        : <p role="alert">{errorMessage(found.error, locale)}</p>}
      <button type="button" onClick={() => setReads(reads + 1)}>{text.retry}</button>
    </>
  );
}

export default function App() {
  const mail = window.rawdeskMail;
  const owner = window.rawdeskOwner;
  const work = window.rawdeskWork;
  const intervention = window.rawdeskIntervention;
  const originals = window.rawdeskOriginals;
  const approval = window.rawdeskApproval;
  // The approval card and the rule list read through their own port and change through the owner control.
  const decisions = useMemo(() => ({ ...owner, ...approval }), [owner, approval]);
  const locale: Locale = 'zh';
  const text = words[locale];
  const [desk, setDesk] = useState<DeskState>();
  const [error, setError] = useState<CommandError>();
  const [choosing, setChoosing] = useState(false);
  const [page, setPage] = useState<Page>({ kind: 'chat' });
  // Numbers each 打开这一轮, so opening the round on screen again scrolls to it again.
  const focusRequests = useRef(0);

  const take = (outcome: Outcome<DeskState>) => {
    if (outcome.ok) setDesk(outcome.value);
    setError(outcome.ok ? undefined : outcome.error);
  };

  const load = () => void mail.current().then(take);

  useEffect(load, [mail]);

  async function choose() {
    setChoosing(true);
    try {
      take(await mail.chooseWorkspace());
    } finally {
      setChoosing(false);
    }
  }

  const company = desk?.company;
  const roles = useMemo(() => company?.roles ?? [], [company]);
  // Temporary workers are not on the roster. Their names come from the worker list, read again on each page change,
  // so that a card, an owner item or a chat names a worker instead of showing its role id.
  // The list is kept with the company it was read for, so another company's workers never name anything here.
  const [workerRead, setWorkerRead] = useState<WorkerNames>();
  useEffect(() => {
    if (!company) return;
    let current = true;
    const key = companyKey(company.company);
    void loadWorkers(work, company.company).then(outcome => {
      if (current && outcome.ok) {
        setWorkerRead({ companyKey: key, workers: outcome.value.map(view => ({ address: view.worker.role, displayName: view.displayName })) });
      }
    });
    return () => { current = false; };
  }, [work, company, page]);
  const named = useMemo(() => namedRoles(roles, workerRead, company?.company), [roles, workerRead, company]);
  const nameOf = (address: RoleAddress) => summaryOf(named, address);
  // Named from the current list on every render, so the heading follows a worker list read after the page opened.
  const selected = useMemo(() => page.kind === 'chat' ? chatRole(named, page.roleId, page.role) : undefined, [named, page]);
  const open = (link: WorkLink) => setPage(link.kind === 'chat'
    ? { kind: 'chat', roleId: link.role.roleId, role: { address: link.role, displayName: link.displayName } }
    : { kind: 'assignment', company: link.company, assignmentId: link.assignmentId });
  // The inbox and the source chat show the same card for an approval item, read by the item id.
  const cardFor = approvalCardFor({
    api: decisions, mail, roles: named, locale,
    onOpenMessage: mailbox => setPage({ kind: 'chat', roleId: mailbox.role.roleId, role: nameOf(mailbox.role) }),
    onOpenAction: source => setPage({ kind: 'source', company: companyOf(source.round.role), source }),
    onOpenRound: round => setPage({
      kind: 'chat', roleId: round.role.roleId, focusRound: { attemptId: round.attemptId, seq: ++focusRequests.current },
      role: nameOf(round.role),
    }),
  });
  const pageButton = (kind: 'inbox' | 'budget' | 'privacy' | 'rules' | 'workers') => (
    <li>
      <button type="button" aria-current={page.kind === kind ? 'page' : undefined} onClick={() => setPage({ kind })}>
        {text[kind]}
      </button>
    </li>
  );

  function body() {
    if (!company) {
      return (
        <p>
          {text.noWorkspace} <button type="button" disabled={choosing} onClick={() => void choose()}>{text.choose}</button>
        </p>
      );
    }
    switch (page.kind) {
      case 'inbox':
        return (
          <OwnerItems
            api={owner} company={company.company} roles={named} locale={locale} focusItemId={page.focusItemId} cardFor={cardFor}
            // A worker is not on the roster, so the item's own role address opens its chat.
            onOpenSource={source => setPage({
              kind: 'chat', roleId: source.role.roleId, role: nameOf(source.role), focusItemId: source.itemId,
            })}
          />
        );
      case 'budget':
        return <BusinessBudget owner={owner} work={work} company={company.company} roles={roles} businessId={businessId} locale={locale} />;
      case 'privacy':
        return <Privacy api={owner} company={company.company} businessId={businessId} locale={locale} />;
      case 'rules':
        return <RuleList api={decisions} company={company.company} locale={locale} />;
      case 'workers':
        return <Workers api={work} company={company.company} roles={roles} locale={locale} onOpen={open} />;
      case 'assignment':
        return (
          <>
            <Assignment
              api={work} company={page.company} assignmentId={page.assignmentId} roles={roles} locale={locale} onOpen={open}
            />
            <OriginalsEntry company={page.company} locale={locale} onOpen={start => setPage({ kind: 'original', start })} />
          </>
        );
      case 'original':
        return <Originals api={originals} start={page.start} roles={named} locale={locale} />;
      case 'source':
        return <SourceOriginal api={originals} company={page.company} source={page.source} roles={named} locale={locale} />;
      case 'chat':
        return selected ? (
          <RoleChat
            key={selected.address.roleId} mail={mail} owner={owner} intervention={intervention} rounds={originals} role={selected}
            roles={named} locale={locale} focusItemId={page.focusItemId} focusRound={page.focusRound} cardFor={cardFor}
            onOpenInbox={itemId => setPage({ kind: 'inbox', focusItemId: itemId })}
            onOpenAssignment={assignmentId => setPage({ kind: 'assignment', company: companyOf(selected.address), assignmentId })}
            onOpenAction={source => setPage({ kind: 'source', company: companyOf(selected.address), source })}
            onOpenOriginal={recordId => setPage({ kind: 'original', start: { kind: 'original', company: companyOf(selected.address), recordId } })}
          />
        ) : <p>{text.pick}</p>;
    }
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '220px 1fr', gap: 16, padding: 16 }}>
      <aside>
        <p>{text.instance} {desk?.instanceId ?? '…'}</p>
        {desk?.workspacePath && <p>{text.workspace} {desk.workspacePath}</p>}
        {company && (
          <nav aria-label={text.pages}>
            <ul>
              {pageButton('inbox')}
              {pageButton('budget')}
              {pageButton('privacy')}
              {pageButton('rules')}
              {pageButton('workers')}
            </ul>
          </nav>
        )}
        <Roster
          roles={roles} selectedRoleId={selected?.address.roleId} locale={locale}
          onSelect={roleId => setPage({ kind: 'chat', roleId })}
        />
      </aside>
      <main>
        {error && <p role="alert">{errorMessage(error, locale)}</p>}
        {desk ? body() : error ? <button type="button" onClick={load}>{text.retry}</button> : <p>{text.loading}</p>}
      </main>
    </div>
  );
}
