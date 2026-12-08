import { useEffect, useState } from 'react';
import type { CommandError, WorldAddress, RoleSummary } from '@rawdesk/contracts/base';
import type {
  GraphParams, GraphResult, OriginalRecord, OriginalRecordKind, OriginalRelation, RelationKind,
} from '@rawdesk/contracts/original';
import type { OperationTypes as OriginalOperationTypes } from '@rawdesk/contracts/original/operations';
import type { Outcome } from '../../preload/mail.js';
import { errorMessage, type Locale } from '../errors.js';
import { roleName } from '../names.js';
import { roundLabel } from './TurnStatus.js';

// Implemented by the preload. One public read: follow explicit relations from a known record.
// The engine authorizes the start, every edge and every endpoint for the reader.
export interface OriginalApi {
  graph(request: {
    target: OriginalOperationTypes['memory.graph']['target']; params: GraphParams;
  }): Promise<Outcome<GraphResult>>;
}

// Opening an original only navigates. It never writes to a chat or a session input.
export interface OriginalLink {
  kind: 'original';
  company: WorldAddress;
  recordId: string;
}

const words = {
  zh: {
    open: '查看原话', record: '记录号', back: '返回上一条', loading: '正在读取…', reload: '重新读取',
    empty: '读不到这条原话：可能没有权限，或后台还没采集到', watermark: '已采集到提交',
    author: '作者', owner: '老板', role: '岗位', round: '原轮', settings: '生效设定', holder: '持有者', time: '时间',
    command: '命令号', cause: '起因', source: '来源号', originalRef: '原文引用', conversation: '对话',
    relations: '显式关系', entry: '按记录号打开原话', kinds: {
      message: '消息', reply: '回复', assignment: '派单', delivery: '交货', action: '行动', result: '结果',
      correction: '纠偏', approval: '批准', rejection: '驳回',
    } satisfies Record<OriginalRecordKind, string>,
    // Another record points at the one on screen.
    incoming: {
      reply: '收到的回复', dispatchDelivery: '收到的交货', approvalAction: '对它的批准', corrects: '对它的纠偏', supplements: '对它的补充',
    } satisfies Record<RelationKind, string>,
    // The record on screen points at another.
    outgoing: {
      reply: '所回复的原话', dispatchDelivery: '所交的原派单', approvalAction: '所批准的原行动', corrects: '所纠偏的原行动',
      supplements: '所补充的原话',
    } satisfies Record<RelationKind, string>,
  },
  en: {
    open: 'View original', record: 'Record', back: 'Back', loading: 'Loading…', reload: 'Read again',
    empty: 'This original cannot be read: not permitted, or not collected yet', watermark: 'collected through commit',
    author: 'Author', owner: 'Owner', role: 'Role', round: 'Original round', settings: 'Settings in force', holder: 'Holder',
    time: 'Time', command: 'Command', cause: 'Cause', source: 'Source', originalRef: 'Original reference',
    conversation: 'Conversation', relations: 'Explicit relations', entry: 'Open an original by record number', kinds: {
      message: 'Message', reply: 'Reply', assignment: 'Assignment', delivery: 'Delivery', action: 'Action', result: 'Result',
      correction: 'Correction', approval: 'Approval', rejection: 'Rejection',
    } satisfies Record<OriginalRecordKind, string>,
    incoming: {
      reply: 'Reply to this', dispatchDelivery: 'Delivery for this', approvalAction: 'Approval of this',
      corrects: 'Correction of this', supplements: 'Supplement to this',
    } satisfies Record<RelationKind, string>,
    outgoing: {
      reply: 'Replies to', dispatchDelivery: 'Delivers for', approvalAction: 'Approves', corrects: 'Corrects', supplements: 'Supplements',
    } satisfies Record<RelationKind, string>,
  },
};

// For a chat action row, a delivery row or the supervisor entry. The record number is the only key.
export function OpenOriginal({ company, recordId, locale, onOpen }: {
  company: WorldAddress; recordId: string; locale: Locale; onOpen(link: OriginalLink): void;
}) {
  const text = words[locale];
  return (
    <button type="button" onClick={() => onOpen({ kind: 'original', company, recordId })}>
      {text.open} · {text.record} {recordId}
    </button>
  );
}

// Reads every page of the graph around one record.
export async function loadOriginal(api: OriginalApi, company: WorldAddress, recordId: string): Promise<Outcome<GraphResult>> {
  let merged: GraphResult | undefined;
  let cursor: string | undefined;
  do {
    const page = await api.graph({ target: company, params: { recordId, direction: 'both', ...(cursor === undefined ? {} : { cursor }) } });
    if (!page.ok) return page;
    merged = merged
      ? { ...page.value, items: [...merged.items, ...page.value.items], edges: [...merged.edges, ...page.value.edges] }
      : page.value;
    if (page.value.status === 'error') break;
    cursor = page.value.position.nextCursor;
  } while (cursor !== undefined);
  return { ok: true, value: merged! };
}

const authorName = (record: OriginalRecord, roles: readonly RoleSummary[], locale: Locale) =>
  record.author.kind === 'owner' ? words[locale].owner
    : roleName(roles, { roleId: record.author.subjectId });

function RecordBody({ record, roles, locale }: { record: OriginalRecord; roles: readonly RoleSummary[]; locale: Locale }) {
  const text = words[locale];
  return (
    <div>
      <p>
        {text.kinds[record.kind]} · {text.record} {record.recordId}
        <br />
        {text.author} {authorName(record, roles, locale)}{record.role && <> · {text.role} {roleName(roles, record.role)}</>}
        {record.round && <> · {text.round} {roundLabel(record.round, locale)}</>}
        {record.settingsVersion && <> · {text.settings} {record.settingsVersion}</>}
        <br />
        {text.holder} {record.holder.deviceId}/{record.holder.instanceId} · {text.source} {record.sourceId}
        {' · '}{text.command} {record.commandId}
        {record.causeId && <> · {text.cause} {record.causeId}</>}
        {record.originalRef && <> · {text.originalRef} {record.originalRef}</>}
        {record.conversationId && <> · {text.conversation} {record.conversationId}</>}
        {' · '}{text.time} {new Date(record.occurredAtMs).toISOString()}
      </p>
      <pre style={{ whiteSpace: 'pre-wrap' }}>{record.body}</pre>
    </div>
  );
}

// One relation as seen from the record on screen, with a link to the other end by record number.
function RelationRow({ edge, at, company, items, locale, onOpen }: {
  edge: OriginalRelation; at: string; company: WorldAddress; items: readonly OriginalRecord[]; locale: Locale;
  onOpen(link: OriginalLink): void;
}) {
  const text = words[locale];
  const incoming = edge.toRecordId === at;
  const other = incoming ? edge.fromRecordId : edge.toRecordId;
  const record = items.find(item => item.recordId === other);
  return (
    <li>
      {(incoming ? text.incoming : text.outgoing)[edge.kind]}{record && ` · ${text.kinds[record.kind]}`}{' '}
      <OpenOriginal company={company} recordId={other} locale={locale} onOpen={onOpen} />
    </li>
  );
}

// The original on screen first, then every explicit relation touching it. Other records stay one click away.
export function OriginalsBody({ result, recordId, company, roles, locale, onOpen }: {
  result: GraphResult; recordId: string; company: WorldAddress; roles: readonly RoleSummary[]; locale: Locale;
  onOpen(link: OriginalLink): void;
}) {
  const text = words[locale];
  if (result.status === 'error' && result.error) return <p role="alert">{errorMessage(result.error, locale)}</p>;
  const record = result.items.find(item => item.recordId === recordId);
  if (!record) return <p>{text.empty} · {text.watermark} {result.position.watermark}</p>;
  const edges = result.edges.filter(edge => edge.fromRecordId === recordId || edge.toRecordId === recordId);
  return (
    <article>
      <RecordBody record={record} roles={roles} locale={locale} />
      {edges.length > 0 && (
        <>
          <h4>{text.relations}</h4>
          <ul>
            {edges.map(edge => (
              <RelationRow key={edge.edgeId} edge={edge} at={recordId} company={company} items={result.items} locale={locale} onOpen={onOpen} />
            ))}
          </ul>
        </>
      )}
    </article>
  );
}

// The supervisor's own entry: open any original by record number taken from a dispatch, a delivery row or a chat.
export function OriginalsEntry({ company, locale, onOpen }: {
  company: WorldAddress; locale: Locale; onOpen(link: OriginalLink): void;
}) {
  const text = words[locale];
  const [recordId, setRecordId] = useState('');
  return (
    <form onSubmit={event => {
      event.preventDefault();
      if (recordId.trim()) onOpen({ kind: 'original', company, recordId: recordId.trim() });
    }}>
      <label>{text.entry} <input value={recordId} onChange={event => setRecordId(event.target.value)} /></label>
      <button type="submit" disabled={!recordId.trim()}>{text.open}</button>
    </form>
  );
}

// Reads the graph for the current record. Following a relation pushes it; Back returns along the trail.
export function Originals({ api, start, roles, locale }: {
  api: OriginalApi; start: OriginalLink; roles: readonly RoleSummary[]; locale: Locale;
}) {
  const text = words[locale];
  const [trail, setTrail] = useState<OriginalLink[]>([start]);
  const [result, setResult] = useState<GraphResult>();
  const [error, setError] = useState<CommandError>();
  const [reads, setReads] = useState(0);
  const link = trail[trail.length - 1]!;

  useEffect(() => setTrail([start]), [start.company.deviceId, start.company.instanceId, start.company.worldId, start.recordId]);

  useEffect(() => {
    let current = true;
    setResult(undefined);
    setError(undefined);
    void loadOriginal(api, link.company, link.recordId).then(outcome => {
      if (!current) return;
      if (outcome.ok) setResult(outcome.value);
      else setError(outcome.error);
    });
    return () => { current = false; };
  }, [api, link, reads]);

  return (
    <section aria-label={`${text.record} ${link.recordId}`}>
      {trail.length > 1 && <button type="button" onClick={() => setTrail(trail.slice(0, -1))}>{text.back}</button>}
      {error && <p role="alert">{errorMessage(error, locale)}</p>}
      {result ? (
        <OriginalsBody
          result={result} recordId={link.recordId} company={link.company} roles={roles} locale={locale}
          onOpen={next => setTrail([...trail, next])}
        />
      ) : !error && <p>{text.loading}</p>}
      <button type="button" onClick={() => setReads(reads + 1)}>{text.reload}</button>
    </section>
  );
}
